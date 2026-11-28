/**
 * Delegation without a script.
 *
 * A delegation is a workflow whose script nobody wrote. `synthesizeDelegateScript` writes that
 * script as TypeScript: one phase per task, one `agent(…)` call per task, and one interface per
 * `output_schema` behind a typed `ask`. The caller hands the text to `compileScript` like any other
 * script, so a delegated run can be amended from its own script. A task that fails is a value of the
 * script and not its end: the answers of the other tasks are reported before the script throws the
 * error that names the tasks that failed, so nothing that came is lost with them.
 *
 * Every text that comes in with the call enters the script as a JSON string literal, so whatever a
 * task says (quotes, backticks, `${`, backslashes, line breaks) is carried as data: it can never end
 * a literal or start an expression.
 *
 * A subagent of a delegation has one name and one role. Its name is the `name` of its task, or the
 * `agent` definition it reads, or `agent-<n>`: the run knows it by that name, so no two tasks share
 * one. Its role comes from one place, the definition that `agent` names or the `persona` of the
 * task, because a script cannot read a definition and override its system prompt at once. The
 * validation refuses what would break either rule before a run exists.
 *
 * Nothing here starts or writes anything: the validation and the preflight only read.
 */

import { statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { JsonSchema } from "./compiler/schema.ts";
import {
	type AgentDefinition,
	discoverAgentDefinition,
	isInvalidAgentDefinition,
	loadAgentDefinitions,
} from "./subagent/agents.ts";
import type { AgentRecord, RunRecord } from "./types.ts";

/**
 * The schema module a typed answer is written from pulls in the TypeScript package, which would
 * cost every session start a good slice of its load time, so it is imported the first time an
 * `output_schema` has to become a type, and every schema after that shares the one load.
 */
let schemaModule: Promise<typeof import("./compiler/schema.ts")> | undefined;

/** Loads the schema module once per process: the first typed task pays for the load, the rest reuse it. */
function loadSchema(): Promise<typeof import("./compiler/schema.ts")> {
	schemaModule ??= import("./compiler/schema.ts");
	return schemaModule;
}

/** How the tasks of a delegation run: all at once, or one after the other. */
export type DelegateMode = "parallel" | "serial";

/** A task of a delegation, with the fields it declares. */
export interface DelegateTask {
	/** Names a definition file the subagent reads. */
	agent?: string;
	/** What the run knows the subagent by: the name of `agent`, or `agent-<n>`, when omitted. */
	name?: string;
	/** What the subagent does. Quotes and line breaks are fine. */
	task: string;
	/** The system prompt of a subagent that reads no definition. */
	persona?: string;
	// No `model` field, on purpose: the model that calls `workflow_delegate` could name any model
	// per task and spend the user's balance on one they did not choose, and a delegation asks
	// nothing by default. A subagent runs on the model of the session, or the one its definition names.
	/** Lets the subagent use the MCP servers that are configured for the session. */
	mcp?: boolean;
	/** Gives the subagent a git worktree of its own. */
	worktree?: boolean;
	/** The directory the subagent works in, relative to the working directory of the session or absolute. */
	cwd?: string;
	/** Where the subagent starts: `"fork"` reads a copy of this conversation, `"fresh"` an empty session. The definition, or the settings, say so when this does not. */
	context?: "fresh" | "fork";
	/** A short display name for the subagent, at most 40 characters, shown where the run lists what it is doing. */
	label?: string;
	/** Wall-clock time the task may take, in milliseconds. The limit of the run when omitted. */
	timeout_ms?: number;
	/** A file the subagent writes its full report to, answering with a short summary. */
	output?: string;
	/** The JSON Schema a structured answer has to match. It has to describe an object. */
	output_schema?: JsonSchema;
}

/** What `synthesizeDelegateScript` writes a script from. */
export interface DelegateInput {
	tasks: readonly DelegateTask[];
	/** `"parallel"` when omitted. A single task runs the same either way. */
	mode?: DelegateMode;
}

/** A name an agent can have, which is also the name of its file. */
const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The fields a task has, in the order they are declared. */
const TASK_FIELDS: readonly string[] = [
	"agent",
	"name",
	"task",
	"persona",
	"mcp",
	"worktree",
	"cwd",
	"context",
	"label",
	"timeout_ms",
	"output",
	"output_schema",
];

/** What each text field of a task holds, for a message that says what was expected. */
const TEXT_FIELDS: Readonly<Record<string, string>> = {
	agent: "the name of an agent definition",
	name: "the name of the subagent",
	task: "what the subagent does",
	persona: "the system prompt of the subagent",
	cwd: "the directory the subagent works in",
	label: "the short display name of the subagent",
	output: "the file the subagent writes its full report to",
};

/** The longest a label of a task may be, in characters. */
const MAX_LABEL_LENGTH = 40;

/** The longest text of a value in a problem message. */
const DESCRIBED_LENGTH = 80;

/** What separates a serial task from the answer of the task before it, whose name is quoted after the head. */
const HANDOFF_HEAD = '\n\nThe answer of the previous task, "';
const HANDOFF_TAIL = '":\n\n';

/**
 * The system prompt of a task that names no definition and gives no persona. A name written out in
 * a script refers to a definition, so a subagent that reads none brings a role of its
 * own, and its call is not mistaken for a reference.
 */
export const DEFAULT_PERSONA =
	"You do the task you were given with the tools you have, as well as you can, and you report what you did and what you found.";

/**
 * Writes the script of a delegation.
 *
 * One phase per task, named `Task <n>: <first line of the task>`, so two tasks with the same first
 * line stay two phases. Parallel tasks each ask in a block of their own and are awaited together;
 * serial tasks ask one after the other, and every task after the first is handed the answer before
 * it with its instructions. The answers come back as one object, `{ task1, task2, … }`.
 *
 * A delegation of several tasks reports every task. Each task runs inside `attempt`,
 * so one that fails is a value and not an exception: the other tasks of a parallel delegation end as
 * they would have, and a serial one stops where a task failed, having no answer to hand on. When at
 * least one task failed the run errors, as it always did, and the error names each task that failed.
 * An errored run keeps no return value, so every answer that came is reported as `{ task<n>: answer }`
 * before the script throws. A delegation of one task has nothing to keep and is written as it was.
 *
 * The tasks are taken as validated by `validateDelegateCall`.
 *
 * @throws When there is no task, or when the `output_schema` of a task cannot become a type.
 */
export async function synthesizeDelegateScript(input: DelegateInput): Promise<string> {
	const tasks = [...input.tasks];
	if (tasks.length === 0) throw new Error("A delegation needs at least one task.");
	const lines: string[] = [];

	// A delegation is synthesized before its script compiles, so this load is paid once either way.
	const { schemaToType } = await loadSchema();
	for (const [index, task] of tasks.entries()) {
		if (task.output_schema === undefined) continue;
		const type = schemaToType(task.output_schema, outputTypeName(index));
		if (!type.ok) {
			throw new Error(`tasks[${index}]: "output_schema" cannot become the type of an answer: ${type.message}`);
		}
		lines.push(type.declaration, "");
	}

	const serial = input.mode === "serial";
	if (tasks.length > 1) lines.push(...outcomeFunctions(), "");
	if (serial && tasks.length > 1) lines.push(...handoffFunction(), "");
	if (tasks.length === 1) {
		const [only] = tasks;
		lines.push(...singleTask(only));
	} else if (serial) {
		lines.push(...serialTasks(tasks));
	} else {
		lines.push(...parallelTasks(tasks));
	}

	if (tasks.length > 1) {
		const answers = tasks.map((_task, index) => `task${index + 1}: answer${index + 1}.answer`);
		lines.push(`return { ${answers.join(", ")} };`);
	}
	return `${lines.join("\n")}\n`;
}

/** The name of the interface the `output_schema` of a task becomes. */
function outputTypeName(index: number): string {
	return `Task${index + 1}Output`;
}

/** The name the run knows the subagent of a task by: the `name` of the task, the definition it reads, or `agent-<n>`. */
export function taskName(task: DelegateTask, index: number): string {
	return task.name ?? task.agent ?? `agent-${index + 1}`;
}

/** The phase marker of a task and its subagent: two statements, at the top level of the script or in the block of the task. */
function declarations(task: DelegateTask, index: number, indent = ""): string[] {
	const number = index + 1;
	const persona = personaLiteral(task);
	return [
		`${indent}phase(${stringLiteral(`Task ${number}: ${firstLine(task.task)}`)});`,
		`${indent}const task${number} = agent(${[stringLiteral(taskName(task, index)), persona].filter((part) => part !== "").join(", ")});`,
	];
}

/** The ask of a task: its instructions, or the handoff of the answer of the task a serial task follows. */
function askExpression(task: DelegateTask, index: number, handed?: string): string {
	const number = index + 1;
	const type = task.output_schema === undefined ? "" : `<${outputTypeName(index)}>`;
	const instructions =
		handed === undefined
			? stringLiteral(task.task)
			: `handoff(${stringLiteral(task.task)}, ${stringLiteral(handed)}, answer${number - 1}.answer)`;
	return `task${number}.ask${type}(${instructions})`;
}

/** The lines that hand `fail` the tasks up to `count`, each with its key and the name of its subagent, and how many tasks never ran. */
function failLines(tasks: readonly DelegateTask[], count: number, notRun: number): string[] {
	return [
		...tasks
			.slice(0, count)
			.map((task, index) => `\t\t["task${index + 1}", ${stringLiteral(taskName(task, index))}, answer${index + 1}],`),
		`\t], ${notRun});`,
	];
}

/** The script of a delegation of one task, which has no other task to keep an answer for. */
function singleTask(task: DelegateTask): string[] {
	return [...declarations(task, 0), `const answer1 = await ${askExpression(task, 0)};`, "return { task1: answer1 };"];
}

/**
 * The script of a parallel delegation: every task starts before one is waited for, each in a block
 * of its own so that its phase owns its ask alone, and each inside `attempt`. When one failed, `fail`
 * reports the answers that came and throws.
 *
 * Each task awaits its ask inside its block. The compiler writes the phase the plan gives a call
 * site into the call itself, so where the script stands when a task ends decides nothing: every
 * ask carries the phase of its own task, and `fail` is called after the last block ended, from no
 * task's phase, whichever task ended last.
 */
function parallelTasks(tasks: readonly DelegateTask[]): string[] {
	const answers = tasks.map((_task, index) => `answer${index + 1}`).join(", ");
	const lines = [`const [${answers}] = await Promise.all([`];
	for (const [index, task] of tasks.entries()) {
		lines.push(
			"\tattempt(async () => {",
			...declarations(task, index, "\t\t"),
			`\t\treturn await ${askExpression(task, index)};`,
			"\t}),",
		);
	}
	const failed = tasks.map((_task, index) => `!answer${index + 1}.ok`).join(" || ");
	lines.push("]);", `if (${failed}) {`, "\tfail([", ...failLines(tasks, tasks.length, 0), "}");
	return lines;
}

/**
 * The script of a serial delegation: one task after the other, each after the first handed the answer
 * of the one before it. The phase markers stay at the top level, so the plan of the script leads from
 * each task into the next. A failure ends the script there, through `fail`.
 */
function serialTasks(tasks: readonly DelegateTask[]): string[] {
	const lines: string[] = [];
	for (const [index, task] of tasks.entries()) {
		const number = index + 1;
		if (index > 0) lines.push("");
		const handed = index > 0 ? `Task ${index}: ${firstLine(tasks[index - 1]?.task ?? "")}` : undefined;
		lines.push(
			...declarations(task, index),
			`const answer${number} = await attempt(() => ${askExpression(task, index, handed)});`,
		);
		lines.push(`if (!answer${number}.ok) {`, "\tfail([", ...failLines(tasks, number, tasks.length - number), "}");
	}
	return lines;
}

/**
 * The functions a delegation of several tasks stands in its script. They are ordinary TypeScript, so
 * the user who amends the run can read them and change them. `attempt` turns the failure of a task
 * into a value; `fail` ends a delegation of which a task failed.
 */
function outcomeFunctions(): string[] {
	return [
		"/** What became of one task: its answer, or the error it failed with. */",
		"type Attempt<T> = { ok: true; answer: T } | { ok: false; error: unknown };",
		"",
		"/** Runs one task so that failing is a value and not an exception: the other tasks then end as they would have. */",
		"async function attempt<T>(task: () => PromiseLike<T>): Promise<Attempt<T>> {",
		"\ttry {",
		"\t\treturn { ok: true, answer: await task() };",
		"\t} catch (error) {",
		"\t\treturn { ok: false, error };",
		"\t}",
		"}",
		"",
		"/** An error as the model reads it: the code or the name it was given, when it has one, then its message. */",
		"function failure(error: unknown): string {",
		"\tconst { code, name, message } = error as { code?: unknown; name?: unknown; message?: unknown };",
		'\tconst named = [code, name].find((part) => typeof part === "string" && part !== "");',
		`\treturn (typeof named === "string" ? \`\${named}: \` : "") + (typeof message === "string" ? message : String(error));`,
		"}",
		"",
		"/**",
		" * Ends a delegation of which a task failed. Every answer that came is reported as `{ task<n>: answer }`, because",
		" * an errored run keeps no return value, and the error names each task that failed. `notRun` is how many tasks",
		" * after the one that failed never ran.",
		" */",
		"function fail(tasks: ReadonlyArray<readonly [string, string, Attempt<unknown>]>, notRun: number): never {",
		"\tconst failed: [string, string][] = [];",
		"\tconst kept: string[] = [];",
		"\tfor (const [key, name, outcome] of tasks) {",
		"\t\tif (outcome.ok) {",
		"\t\t\treport({ [key]: outcome.answer });",
		"\t\t\tkept.push(key);",
		"\t\t} else {",
		`\t\t\tfailed.push([\`\${key} (\${JSON.stringify(name)})\`, failure(outcome.error)]);`,
		"\t\t}",
		"\t}",
		"\tconst [first] = failed;",
		"\tconst what =",
		`\t\tfailed.length === 1 ? \`Task \${first[0]} failed with \${first[1]}.\` : \`\${failed.length} of \${tasks.length} tasks failed:\`;`,
		`\tconst why = failed.length === 1 ? "" : \` \${failed.map(([task, reason]) => \`\${task} with \${reason}\`).join("; ")}.\`;`,
		`\tconst after = notRun === 0 ? "" : \` \${notRun} task\${notRun === 1 ? "" : "s"} after it did not run.\`;`,
		`\tconst answers = kept.length === 0 ? "" : \` The \${kept.length === 1 ? "answer" : "answers"} of \${kept.join(", ")} \${kept.length === 1 ? "is" : "are"} reported.\`;`,
		"\tconst error = new Error(what + why + after + answers);",
		'\terror.name = "TaskFailed";',
		"\tthrow error;",
		"}",
	];
}

/**
 * The function a serial delegation stands in its script. It is ordinary TypeScript, so the user who
 * amends the run can read it and change it; its two texts are written as JSON string literals like
 * every other text of the script.
 */
function handoffFunction(): string[] {
	return [
		"/** The task of a serial step, followed by the answer of the step before it. */",
		"function handoff<T>(task: string, previous: string, answer: T): string {",
		'\tconst text = typeof answer === "string" ? answer : JSON.stringify(answer, null, 2);',
		`\treturn task + ${stringLiteral(HANDOFF_HEAD)} + previous + ${stringLiteral(HANDOFF_TAIL)} + text;`,
		"}",
	];
}

/**
 * The persona of a task as an object literal. A task that names no definition always carries a
 * `system`, its own or `DEFAULT_PERSONA`: a name written out in a script refers to a definition,
 * so a subagent that reads none has to bring a role of its own. `false` for `mcp`
 * and `worktree` changes nothing against leaving the field out, so only `true` is written.
 */
function personaLiteral(task: DelegateTask): string {
	const fields: string[] = [];
	if (task.persona !== undefined) fields.push(`system: ${stringLiteral(task.persona)}`);
	else if (task.agent === undefined) fields.push(`system: ${stringLiteral(DEFAULT_PERSONA)}`);
	if (task.mcp === true) fields.push("mcp: true");
	if (task.worktree === true) fields.push("worktree: true");
	if (task.cwd !== undefined) fields.push(`cwd: ${stringLiteral(task.cwd)}`);
	if (task.context !== undefined) fields.push(`context: ${stringLiteral(task.context)}`);
	if (task.label !== undefined) fields.push(`label: ${stringLiteral(task.label)}`);
	if (task.timeout_ms !== undefined) fields.push(`timeoutMs: ${task.timeout_ms}`);
	if (task.output !== undefined) fields.push(`outputPath: ${stringLiteral(task.output)}`);
	return fields.length === 0 ? "" : `{ ${fields.join(", ")} }`;
}

/**
 * A text as the source text of a string literal: what JSON writes it as, with the two line
 * separators of Unicode escaped as well, so nothing in it can end the literal.
 */
function stringLiteral(text: string): string {
	return JSON.stringify(text).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

/** The first line of a text that says something, trimmed: what a task is named by. */
function firstLine(text: string): string {
	for (const line of text.split(/\r\n|[\n\r\u2028\u2029]/)) {
		const trimmed = line.trim();
		if (trimmed !== "") return trimmed;
	}
	return "";
}

/** What `validateDelegateCall` returns: the tasks as the script uses them, or every problem of the call. */
export type DelegateValidation = { ok: true; tasks: DelegateTask[]; mode: DelegateMode } | { ok: false; problems: string[] };

/**
 * Validates the `tasks` and the `mode` of a `workflow_delegate` call and never throws.
 *
 * `input` is the arguments of the call as the model wrote them. A call needs at least one task. A
 * task needs a `task`; it may give `agent` or `name`, and `agent` or `persona`, but never both. No
 * two tasks share a name, an `output_schema` has to be inside the subset a typed answer supports,
 * and a `cwd` has to be a directory that exists, inside the workspace when the task works in a
 * worktree. A field that is not a field of a task is refused rather than ignored.
 *
 * Every problem is one line that names the task it is about. The tasks of the result share nothing
 * with `input`. `deps.cwd` is the working directory of the session.
 */
export async function validateDelegateCall(input: unknown, deps: { cwd: string }): Promise<DelegateValidation> {
	if (!isRecord(input)) {
		return { ok: false, problems: [`The call must be an object with "tasks", not ${describe(input)}.`] };
	}
	const problems: string[] = [];
	const mode = readMode(input.mode, problems);
	const rawTasks = input.tasks;
	if (!Array.isArray(rawTasks)) {
		problems.push(`"tasks" must be a list with at least one task, not ${describe(rawTasks)}.`);
		return { ok: false, problems };
	}
	if (rawTasks.length === 0) {
		problems.push('"tasks" must hold at least one task.');
		return { ok: false, problems };
	}
	const names = new Map<string, { index: number; given: boolean }>();
	const tasks: DelegateTask[] = [];
	for (const [index, raw] of rawTasks.entries()) {
		const task = await readTask(raw, index, deps, names, problems);
		if (task !== undefined) tasks.push(task);
	}
	return problems.length === 0 ? { ok: true, tasks, mode } : { ok: false, problems };
}

/** `"parallel"` when omitted, and a problem for anything but the two words the mode may be. */
function readMode(value: unknown, problems: string[]): DelegateMode {
	if (value === undefined) return "parallel";
	if (value === "parallel" || value === "serial") return value;
	problems.push(`"mode" must be "parallel" or "serial", not ${describe(value)}.`);
	return "parallel";
}

/**
 * Reads one task, adds every problem of it to `problems`, and returns the task when it can be
 * written into a script. `names` holds, by name, the task before it that the run knows a subagent
 * by that name, and whether that task gave the name itself.
 */
async function readTask(
	raw: unknown,
	index: number,
	deps: { cwd: string },
	names: Map<string, { index: number; given: boolean }>,
	problems: string[],
): Promise<DelegateTask | undefined> {
	const at = `tasks[${index}]`;
	if (!isRecord(raw)) {
		problems.push(`${at} must be an object with a "task", not ${describe(raw)}.`);
		return undefined;
	}
	const before = problems.length;
	for (const field of Object.keys(raw)) {
		if (!TASK_FIELDS.includes(field)) {
			problems.push(`${at}: "${field}" is not a field of a task; a task has ${TASK_FIELDS.join(", ")}.`);
		}
	}

	const text = (field: string): string | undefined => readText(raw[field], field, at, problems);
	const agent = text("agent");
	const name = text("name");
	const task = text("task");
	const persona = text("persona");
	const cwd = text("cwd");
	const output = text("output");

	const flag = (field: string): boolean | undefined => {
		const value = raw[field];
		if (typeof value === "boolean") return value;
		problems.push(`${at}: "${field}" must be true or false, not ${describe(value)}.`);
		return undefined;
	};
	const mcp = raw.mcp === undefined ? undefined : flag("mcp");
	const worktree = raw.worktree === undefined ? undefined : flag("worktree");

	const context = raw.context;
	let contextOf: DelegateTask["context"] | undefined;
	if (context === undefined) {
		// The definition of the agent, or the defaultContext setting, say where the subagent starts.
	} else if (context === "fresh" || context === "fork") {
		contextOf = context;
	} else {
		problems.push(`${at}: "context" must be "fresh" or "fork", not ${describe(context)}.`);
	}

	const label = raw.label;
	let labelOf: string | undefined;
	if (label === undefined) {
		// The run shows what the subagent does instead.
	} else if (typeof label === "string" && label.trim() !== "" && label.length <= MAX_LABEL_LENGTH) {
		labelOf = label;
	} else {
		problems.push(`${at}: "label" must be a text of at most ${MAX_LABEL_LENGTH} characters, not ${describe(label)}.`);
	}

	const timeout = raw.timeout_ms;
	const timeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
	if (timeout !== undefined && timeoutMs === undefined) {
		problems.push(`${at}: "timeout_ms" must be a number of milliseconds above 0, not ${describe(timeout)}.`);
	}

	const schema = raw.output_schema;
	let outputSchema: JsonSchema | undefined;
	if (isRecord(schema)) {
		// Only a typed task pays for the schema module; a plain task of a delegation loads nothing.
		const { schemaToType } = await loadSchema();
		const type = schemaToType(schema, outputTypeName(index));
		if (type.ok) outputSchema = schema;
		else problems.push(`${at}: "output_schema" is outside what a typed answer supports: ${type.message}`);
	} else if (schema !== undefined) {
		problems.push(`${at}: "output_schema" must be a JSON Schema object, not ${describe(schema)}.`);
	}

	if (agent !== undefined && name !== undefined) {
		problems.push(`${at}: give either "agent" or "name", not both; a subagent that reads a definition is called by its name.`);
	}
	if (agent !== undefined && persona !== undefined) {
		problems.push(
			`${at}: give either "agent" or "persona", not both; a subagent takes its role from its definition or from its persona.`,
		);
	}
	if (cwd !== undefined) checkCwd(cwd, worktree === true, at, deps, problems);
	// A task that is missing is one more problem of the call, reported with the rest.
	if (task === undefined && raw.task === undefined) {
		problems.push(`${at}: "task" is missing; it must say what the subagent does.`);
	}
	if (problems.length > before || task === undefined) return undefined;

	const resolved = name ?? agent ?? `agent-${index + 1}`;
	const earlier = names.get(resolved);
	if (earlier !== undefined) {
		problems.push(
			earlier.given
				? `${at}: tasks[${earlier.index}] is already named "${resolved}"; a subagent is known by its name for the whole run, so give each task a name of its own.`
				: `${at}: "${resolved}" is the name tasks[${earlier.index}] keeps because it gives none; give that task a name of its own, or this one another.`,
		);
		return undefined;
	}
	names.set(resolved, { index, given: name !== undefined || agent !== undefined });

	return {
		...(agent !== undefined ? { agent } : {}),
		...(name !== undefined ? { name } : {}),
		task,
		...(persona !== undefined ? { persona } : {}),
		...(mcp !== undefined ? { mcp } : {}),
		...(worktree !== undefined ? { worktree } : {}),
		...(cwd !== undefined ? { cwd } : {}),
		...(contextOf !== undefined ? { context: contextOf } : {}),
		...(labelOf !== undefined ? { label: labelOf } : {}),
		...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
		...(output !== undefined ? { output } : {}),
		...(outputSchema !== undefined ? { output_schema: outputSchema } : {}),
	};
}

/** The value of a text field: `undefined` when it is left out, and a problem when it is not a non-empty string. */
function readText(value: unknown, field: string, at: string, problems: string[]): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && value.trim() !== "") return value;
	problems.push(`${at}: "${field}" must be a non-empty string (${TEXT_FIELDS[field] ?? "a text"}), not ${describe(value)}.`);
	return undefined;
}

/** Refuses a `cwd` that is not a directory, or that leaves the workspace for a subagent with a worktree. */
function checkCwd(cwd: string, worktree: boolean, at: string, deps: { cwd: string }, problems: string[]): void {
	const workspace = resolve(deps.cwd);
	const target = resolve(workspace, cwd);
	if (!isDirectory(target)) {
		problems.push(
			`${at}: "cwd" names ${JSON.stringify(cwd)}, which is not a directory; the subagent works in a directory that exists.`,
		);
		return;
	}
	if (worktree && !isInside(workspace, target)) {
		problems.push(
			`${at}: "cwd" must lie inside the workspace for a subagent that works in a worktree, and ${JSON.stringify(cwd)} leads out of it.`,
		);
	}
}

/** What the preflight of a delegation needs. */
export interface DelegatePreflightInput {
	tasks: readonly DelegateTask[];
	/** The working directory of the run, which the definitions of the project are read from. */
	cwd: string;
	/** Whether the project is trusted, which alone lets its definitions be read. */
	trusted: boolean;
	/** pi's agent directory, which the message of a failure names. The files are read from where `discoverAgentDefinition` looks. */
	agentDir: string;
}

/** The error a call fails with when it names a definition that is not defined. */
export const AGENT_DEFINITION_NOT_FOUND = "AgentDefinitionNotFound";

/** What `preflightDelegate` returns: the definition each task reads, or the error the call fails with. */
export type DelegatePreflight =
	| { ok: true; definitions: AgentDefinition[] }
	| { ok: false; error: { name: typeof AGENT_DEFINITION_NOT_FOUND; message: string } };

/**
 * Resolves the `agent` of every task against the definition files before anything starts.
 *
 * The first name that has no definition it can use fails the call with `AgentDefinitionNotFound`,
 * whose message is the one the definition rules specify. A task with no `agent` reads no file and
 * is not looked at. Never throws.
 */
export function preflightDelegate(input: DelegatePreflightInput): DelegatePreflight {
	const definitions: AgentDefinition[] = [];
	for (const task of input.tasks) {
		if (task.agent === undefined) continue;
		const found = discoverAgentDefinition(task.agent, input.cwd, input.trusted);
		if (found === undefined) {
			const message = agentDefinitionNotFoundMessage({ ...input, name: task.agent });
			return { ok: false, error: { name: AGENT_DEFINITION_NOT_FOUND, message } };
		}
		definitions.push(found);
	}
	return { ok: true, definitions };
}

/** What `agentDefinitionNotFoundMessage` needs. */
export interface AgentDefinitionNotFoundInput {
	/** The name that has no definition it can use. */
	name: string;
	/** The working directory of the session. */
	cwd: string;
	/** Whether the project is trusted. */
	trusted: boolean;
	/** pi's agent directory. */
	agentDir: string;
}

/**
 * The message of `AgentDefinitionNotFound`: what was looked for, where, what
 * is defined instead, and the two ways out. `/agent show`, a script, and a delegation all print it.
 * A file of the name that cannot be used is named with its reason, because a broken definition is
 * not a missing one.
 */
export function agentDefinitionNotFoundMessage(input: AgentDefinitionNotFoundInput): string {
	const entries = loadAgentDefinitions(input.cwd, input.trusted);
	const defined: string[] = [];
	for (const entry of entries) {
		if (!isInvalidAgentDefinition(entry) && !defined.includes(entry.name)) defined.push(entry.name);
	}
	const lines = [`No agent named "${input.name}" is defined.`];
	for (const entry of entries) {
		if (isInvalidAgentDefinition(entry) && entry.name === input.name) {
			lines.push(`${entry.path} cannot be used: ${entry.reason}`);
		}
	}
	lines.push(
		`Looked in ${join(input.cwd, ".pi", "agents")} (read only when the project is trusted) and ${join(input.agentDir, "agents")}.`,
	);
	lines.push(defined.length > 0 ? `Defined here: ${defined.join(", ")}.` : "Defined here: none.");
	if (AGENT_NAME.test(input.name)) {
		const fields = defined.length > 0 ? " (fields: /agent show <an existing name>)" : "";
		lines.push(`Run /agent create ${input.name} to author it in the terminal, or write`);
		lines.push(`${join(input.agentDir, "agents", `${input.name}.md`)} by hand${fields}, or give`);
		lines.push(`agent("${input.name}") a persona with a system prompt.`);
	} else {
		lines.push(
			'An agent is named by its file name: a lower-case letter or a digit first, then lower-case letters, digits, ".", "_", and "-", at most 64 characters.',
		);
		lines.push(`Give agent("${input.name}") a persona with a system prompt instead.`);
	}
	return lines.join("\n");
}

/** What a `resume` call says, besides the run it continues. */
export interface DelegateResumeCall {
	/** The subagent to continue, by its name. May be left out when the run had exactly one. */
	agent?: string;
	/** What the subagent does next. */
	task: string;
	/** Gives the subagent another name, which makes it another subagent with an empty conversation. */
	name?: string;
	/** Replaces the persona of the subagent. For one that reads a definition, the persona takes the place of the definition. */
	persona?: string;
	/** Lets the subagent use the MCP servers that are configured for the session. */
	mcp?: boolean;
	/** Gives the subagent a git worktree of its own. It has one when the predecessor had one, unless this is `false`. */
	worktree?: boolean;
	/** The directory the subagent works in, relative to the working directory of the session or absolute. */
	cwd?: string;
	/** Wall-clock time the task may take, in milliseconds. The limit of the run when omitted. */
	timeout_ms?: number;
	/** A file the subagent writes its full report to, answering with a short summary. */
	output?: string;
	/** The JSON Schema a structured answer has to match. It has to describe an object. */
	output_schema?: JsonSchema;
}

/** What `mapResume` returns: the one task of the new run with the subagent it continues, or why the call cannot be mapped. */
export type ResumeMapping = { ok: true; task: DelegateTask; agent: AgentRecord } | { ok: false; problems: string[] };

/**
 * Maps a `resume` call onto the one task of the new run.
 *
 * The subagent keeps the name, the definition, and the persona of its record in the predecessor
 * run unless the call overrides them, and it works in a worktree when the predecessor
 * did. The model is never carried: a subagent that reads a definition takes it from the
 * definition again, and one that reads none runs on the model of the session. It keeps the
 * directory and the MCP servers of its record in the same way, where the record
 * has them (`KeptAgentSettings`). The result holds that record too, so the caller can copy its
 * session and re-create its worktree from its patch. The task is validated like any other afterwards.
 *
 * A subagent that read a definition keeps it, and is called by the name of the definition, so its
 * `name` cannot be overridden. A `persona` then takes the place of the definition, since a script
 * cannot read a definition and carry a system prompt at once.
 *
 * Never throws.
 */
export function mapResume(run: RunRecord, call: DelegateResumeCall): ResumeMapping {
	const problems: string[] = [];
	if (typeof call.task !== "string" || call.task.trim() === "") {
		problems.push('"task" must be a non-empty string: what the subagent does next.');
	}
	if (call.agent !== undefined && (typeof call.agent !== "string" || call.agent.trim() === "")) {
		problems.push('"agent" must be the name of a subagent of the run, or left out when the run had exactly one.');
	}
	if (problems.length > 0) return { ok: false, problems };
	const agent = findAgent(run, call.agent, problems);
	if (agent === undefined) return { ok: false, problems };
	const task = resumeTask(agent, call, run, problems);
	return problems.length === 0 ? { ok: true, task, agent } : { ok: false, problems };
}

/** The record of the subagent the call names, of the only one when it names none, or the problem of the call. */
function findAgent(run: RunRecord, wanted: string | undefined, problems: string[]): AgentRecord | undefined {
	if (wanted !== undefined) {
		const found = run.agents.find((candidate) => candidate.name === wanted);
		if (found === undefined) {
			const others = listNames(run.agents);
			problems.push(
				`No subagent named "${wanted}" is in run ${run.id}${others === "" ? ", which has none" : `; its subagents are ${others}`}.`,
			);
		}
		return found;
	}
	const [only] = run.agents;
	if (run.agents.length === 1 && only !== undefined) return only;
	problems.push(
		run.agents.length === 0
			? `Run ${run.id} has no subagent to continue.`
			: `Run ${run.id} has ${run.agents.length} subagents (${listNames(run.agents)}); name one with "agent".`,
	);
	return undefined;
}

/**
 * The settings of a subagent that the record of an agent may keep besides its name and its role:
 * the directory it worked in, whether it may use the MCP servers, where its conversation started,
 * and the name it is shown by. A resume keeps them where the record has them, and nothing keeps
 * them where it does not: the subagent then works where the run does, with the servers of the
 * run, unless the call says otherwise. The context stays what it was, so a resume continues the
 * session the subagent already has instead of starting another.
 */
export type KeptAgentSettings = Partial<Pick<DelegateTask, "cwd" | "mcp" | "context" | "label">>;

/** The one task of the new run: what the predecessor agent is, with what the call overrides. */
function resumeTask(agent: AgentRecord, call: DelegateResumeCall, run: RunRecord, problems: string[]): DelegateTask {
	const task: DelegateTask = { task: call.task };
	const { definition } = agent;
	if (definition === undefined) {
		task.name = call.name ?? agent.name;
		const persona = call.persona ?? agent.persona;
		if (persona !== undefined) task.persona = persona;
	} else if (call.persona !== undefined) {
		task.name = agent.name;
		task.persona = call.persona;
	} else {
		task.agent = definition;
		if (call.name !== undefined && call.name !== agent.name) {
			problems.push(
				`The subagent "${agent.name}" of run ${run.id} reads the definition "${definition}" and is called by that name, so "name" cannot be changed; delegate a new task instead.`,
			);
		}
	}
	// The model is not carried and not one the call can name: a subagent that reads a definition
	// takes its model from the definition again, and one that reads none runs on the model of the
	// session, as a subagent of any new run does.
	if (call.worktree === true) task.worktree = true;
	else if (call.worktree === undefined && hadWorktree(run, agent)) task.worktree = true;
	// The directory and the servers are read where the record keeps them, as the model is; the call overrides both.
	const kept: AgentRecord & KeptAgentSettings = agent;
	const mcp = call.mcp ?? kept.mcp;
	if (mcp !== undefined) task.mcp = mcp;
	const cwd = call.cwd ?? kept.cwd;
	if (cwd !== undefined) task.cwd = cwd;
	// Where the conversation started is kept, so a resumed ask continues the session it already has.
	const context = kept.context;
	if (context !== undefined) task.context = context;
	const label = kept.label;
	if (label !== undefined) task.label = label;
	if (call.timeout_ms !== undefined) task.timeout_ms = call.timeout_ms;
	if (call.output !== undefined) task.output = call.output;
	if (call.output_schema !== undefined) task.output_schema = call.output_schema;
	return task;
}

/** Whether the agent worked in a worktree of its own: it has the record of one, or the run lists it among those that do. */
function hadWorktree(run: RunRecord, agent: AgentRecord): boolean {
	return agent.worktree !== undefined || run.worktreeAgents.includes(agent.key) || run.worktreeAgents.includes(agent.name);
}

/** The names of agents, each in quotes: `"writer", "reviewer"`; an empty string when there are none. */
function listNames(agents: readonly AgentRecord[]): string {
	return agents.map((agent) => `"${agent.name}"`).join(", ");
}

/** Whether a path is a directory that is there. */
function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** Whether `path` is `workspace` itself or lies below it. Both are absolute. */
function isInside(workspace: string, path: string): boolean {
	const back = relative(workspace, path);
	return back !== ".." && !back.startsWith(`..${sep}`) && !isAbsolute(back);
}

/** A value as the short text of a problem message: its JSON, cut when it is long. Never throws. */
function describe(value: unknown): string {
	let text: string;
	try {
		text = value === undefined ? "undefined" : (JSON.stringify(value) ?? String(value));
	} catch {
		text = String(value);
	}
	return text.length > DESCRIBED_LENGTH ? `${text.slice(0, DESCRIBED_LENGTH)}…` : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
