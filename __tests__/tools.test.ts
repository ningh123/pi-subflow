import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import type { Diagnostic } from "../compiler/types.ts";
import {
	AGENT_DEFINITION_NOT_FOUND,
	agentDefinitionNotFoundMessage,
	preflightDelegate,
	validateDelegateCall,
} from "../delegate.ts";
import { CAPABILITIES } from "../integration/events.ts";
import { DEFAULT_SETTINGS } from "../settings.ts";
import { findSavedWorkflow, isDamagedSavedWorkflow, type NewSavedWorkflow, saveWorkflow } from "../store/saved.ts";
import type { AgentDefinitionEntry } from "../subagent/agents.ts";
import { type Engine, registerTools, type WorkflowToolDetails } from "../tools.ts";
import { type PlanView, type RunSnapshot, runSnapshot } from "../tui/view.ts";
import type { QuestionRecord, RunRecord, RunStatus, StepRecord, StepState } from "../types.ts";

/** The environment variable pi reads its agent directory from. */
const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

/** A run id of the shape the storage gives: `wf-` and twelve hex characters. */
const RUN_ID = "wf-4c1a9b7e2d30";

/** The id a run the engine starts gets in the fixtures. */
const NEW_ID = "wf-0123456789ab";

/** How long a blocking delegation waits when nothing else ends the wait: the longest a timer of Node takes. */
const BLOCKING_WAIT_MS = 2_147_483_647;

/** The frontmatter of a definition that can be used. */
const IMPLEMENTER = "version: 1\nname: implementer\ndescription: Writes the change\nmodel: provider/model\ntools: read, edit";

/** The text of a definition file. */
const DEFINITION = `---\n${IMPLEMENTER}\n---\n\nYou write code and run the tests.\n`;

/** The start of the fixture, and the moment every snapshot is made for. */
const T0 = Date.UTC(2026, 10, 24, 3, 0, 0);
const NOW = T0 + 193_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const SCRIPT_PATH = "/runs/wf-4c1a9b7e2d30/drafts/fix-checkout-7f3a.workflow.ts";

/** A tool as the tests call it: whatever its parameters, with the details of this package. */
type AnyTool = ToolDefinition<TSchema, WorkflowToolDetails>;

/** The result of one call of a tool. */
type ToolResult = Awaited<ReturnType<AnyTool["execute"]>>;

/** One call the stand-in for the engine received. */
interface Call {
	method: string;
	args: unknown[];
}

/** What the stand-in for the engine answers a method with: a value, or a function of its arguments. */
type Answers = Record<string, unknown>;

const directories: string[] = [];
const savedAgentDir = process.env[AGENT_DIR_VARIABLE];

// Every test runs with an agent directory of its own, so no definition of the user who runs the tests is read.
// It holds one definition, `implementer`, which a task can name.
before(async () => {
	const agentDir = await temporary("agent");
	process.env[AGENT_DIR_VARIABLE] = agentDir;
	await write(join(agentDir, "agents", "implementer.md"), DEFINITION);
});

after(async () => {
	restoreAgentDir();
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(name: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `pi-subflow-tools-${name}-`));
	directories.push(dir);
	return dir;
}

function restoreAgentDir(): void {
	if (savedAgentDir === undefined) delete process.env[AGENT_DIR_VARIABLE];
	else process.env[AGENT_DIR_VARIABLE] = savedAgentDir;
}

/** The agent directory the tests run with, which pi reads from the environment. */
function agentDir(): string {
	const dir = process.env[AGENT_DIR_VARIABLE];
	if (dir === undefined) throw new Error("The tests set no agent directory.");
	return dir;
}

/** Writes a text to a path, creating the directories on the way. */
async function write(path: string, text: string): Promise<string> {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, text, "utf8");
	return path;
}

function ask(id: number, phase: string, agent: string, state: StepState, extra: Partial<StepRecord> = {}): StepRecord {
	return { id, kind: "ask", phase, site: `L${id}C3`, agent, label: `Ask ${id} of ${agent}`, state, ...extra };
}

/** A question nobody has answered, which makes the run wait on the main agent. */
const QUESTION: QuestionRecord = {
	id: "q-8f2c1a4b5c6",
	askId: "ask-10",
	agent: "fixer",
	question: "Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
	evidence: "config/retry.yaml sets attempts: 5",
	askedAt: NOW - 30_000,
};

/** A run in flight: two phases, the first done, the second with one ask running and one question waiting. */
function record(extra: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id: RUN_ID,
		name: "修复 checkout 失败的测试",
		status: "running",
		createdAt: iso(T0),
		startedAt: iso(T0 + 1_000),
		cwd: "/workspace",
		sessionId: "session-1",
		ownerPid: 4242,
		scriptPath: SCRIPT_PATH,
		originalPath: "/runs/wf-4c1a9b7e2d30/original.ts",
		effectivePath: "/runs/wf-4c1a9b7e2d30/effective.ts",
		scriptHash: "ab".repeat(32),
		source: { kind: "script" },
		options: { maxConcurrency: 8, mcp: false },
		limits: { timeoutMs: 1_800_000, maxToolCalls: 40, maxCost: 2 },
		worktreeAgents: [],
		spawns: 15,
		pausedMs: 0,
		phases: [
			{ index: 0, name: "调研每个改动文件", successors: [1], asks: 6, commands: 1, loop: false },
			{ index: 1, name: "修复剩余失败", successors: [], asks: 8, commands: 0, loop: false },
		],
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "active", entered: 1 },
		],
		steps: [
			...[1, 2, 3, 4, 5, 6].map((id) => ask(id, "调研每个改动文件", "scout", "done")),
			ask(7, "调研每个改动文件", "run", "done", { kind: "run", label: "npm test" }),
			...[8, 9, 10].map((id) => ask(id, "修复剩余失败", "fixer", "done")),
			ask(11, "修复剩余失败", "fixer", "running", { startedAt: NOW - 64_000, activity: "bash npm test -- coupon" }),
			...[12, 13, 14, 15].map((id) => ask(id, "修复剩余失败", "fixer", "queued")),
		],
		agents: [{ key: "n-fixer-5e6f7a8b", name: "fixer", asks: 4, state: "running", activity: "bash npm test -- coupon" }],
		logs: [{ at: NOW - 96_000, phase: "修复剩余失败", message: "scout found 6 files" }],
		reports: [{ at: NOW - 150_000, phase: "调研每个改动文件", tag: "risk", item: { file: "src/checkout.ts", line: 88 } }],
		artifacts: [{ id: "final-report", kind: "markdown", title: "最终报告.md", version: 1, primary: true, items: [] }],
		holes: [],
		questions: [QUESTION],
		usage: { input: 1_200_000, output: 86_000, cacheRead: 0, cacheWrite: 0, cost: 0.42, turns: 30 },
		notified: [`question:${QUESTION.id}`],
		...extra,
	};
}

/** A snapshot of the run in flight, made by the view of the terminal. */
function snapshotOf(extra: Partial<RunRecord> = {}): RunSnapshot {
	return runSnapshot(record(extra), NOW);
}

/** A snapshot of the run the fixtures start: the one in flight, under its own id. */
function snapshotOfNew(extra: Partial<RunRecord> = {}): RunSnapshot {
	return snapshotOf({ ...extra, id: NEW_ID, scriptPath: `/runs/${NEW_ID}/effective.ts` });
}

/** A snapshot of a run that completed, with every ask answered and the answers of two tasks returned. */
function completed(extra: Partial<RunRecord> = {}): RunSnapshot {
	return snapshotOf({
		status: "completed",
		endedAt: iso(T0 + 242_000),
		questions: [],
		notified: ["completed"],
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "done", entered: 1 },
		],
		steps: record().steps.map((step) =>
			step.state === "running" || step.state === "queued" ? { ...step, state: "done" } : step,
		),
		agents: [{ key: "n-fixer-5e6f7a8b", name: "fixer", asks: 9, state: "idle" }],
		result: { value: { task1: "looks good", task2: { ok: true } } },
		...extra,
	});
}

/** The same, of the run the fixtures start. */
const SETTLED: RunSnapshot = completed({ id: NEW_ID, scriptPath: `/runs/${NEW_ID}/effective.ts` });

/** What the engine answers when it starts a run. */
const STARTED = { runId: NEW_ID, status: "running" as RunStatus };

/** What a new run will do, as the plan of the confirmation and of the tool row. */
const PLAN: PlanView = {
	name: "修复 checkout 失败的测试",
	source: { kind: "script", label: SCRIPT_PATH },
	script: { text: 'phase("调研每个改动文件");\n', path: SCRIPT_PATH },
	phases: [
		{
			index: 0,
			name: "调研每个改动文件",
			state: "pending",
			asks: { done: 0, total: 6 },
			commands: { done: 0, total: 1 },
			failed: 0,
			rounds: 0,
			successors: [1],
		},
		{
			index: 1,
			name: "修复剩余失败",
			state: "pending",
			asks: { done: 0, total: 8 },
			commands: { done: 0, total: 0 },
			failed: 0,
			rounds: 0,
			successors: [1],
		},
	],
	agents: 4,
	asks: 14,
	commands: 3,
	commandSet: ["npm test", "npx tsc --noEmit", "git status --porcelain"],
	model: "zai-coding-cn/glm-5.3",
	models: [],
	thinking: "high",
	maxConcurrency: 8,
	tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
	mcp: false,
	budgets: { timeout: { used: 0, limit: 1_800_000 }, toolCalls: { used: 0 }, cost: { used: 0, limit: 2 } },
	definitions: [],
	warnings: ["the loop 修复剩余失败 → 修复剩余失败 has no fixed bound; only the budgets stop it"],
};

/** A hand-written stand-in for the `pi` object an extension receives, which records what it is given. */
function fakePi() {
	const tools: AnyTool[] = [];
	return {
		tools,
		registerTool(tool: AnyTool): void {
			tools.push(tool);
		},
	};
}

/**
 * A hand-written stand-in for the engine of a session, which records every call. A method answers
 * what `answers` holds for its name, or throws when it holds nothing, so a call nobody expected
 * shows in the result.
 */
function fakeEngine(answers: Answers = {}, overrides: Partial<Engine> = {}) {
	const calls: Call[] = [];
	/** Records a call and answers it with what `answers` holds for the method, cast to what the engine answers. */
	const recorder =
		<T>(method: string) =>
		(...args: unknown[]): T => {
			calls.push({ method, args });
			const programmed = answers[method];
			if (programmed === undefined) throw new Error(`The stand-in for the engine was not told what to answer ${method}.`);
			return (typeof programmed === "function" ? (programmed as (...values: unknown[]) => unknown)(...args) : programmed) as T;
		};
	const engine = {
		sessionId: "session-1",
		capabilities: CAPABILITIES,
		settings: { ...DEFAULT_SETTINGS },
		cwd: "/workspace",
		trusted: false,
		status: recorder("status"),
		cost: recorder("cost"),
		run: recorder("run"),
		runs: recorder("runs"),
		fleet: recorder("fleet"),
		limits: recorder("limits"),
		spawn: recorder("spawn"),
		update: recorder("update"),
		steer: recorder("steer"),
		stop: recorder("stop"),
		discard: recorder("discard"),
		pause: recorder("pause"),
		resume: recorder("resume"),
		confirm: recorder("confirm"),
		onChange: recorder("onChange"),
		onChild: recorder("onChild"),
		onUsage: recorder("onUsage"),
		transcript: recorder("transcript"),
		createWorkflow: recorder("createWorkflow"),
		createDelegation: recorder("createDelegation"),
		amendRun: recorder("amendRun"),
		resumeDelegation: recorder("resumeDelegation"),
		snapshot: recorder("snapshot"),
		waitFor: recorder("waitFor"),
		answer: recorder("answer"),
		fillHole: recorder("fillHole"),
		listSaved: recorder("listSaved"),
		save: recorder("save"),
		evalSnippet: recorder("evalSnippet"),
		agentDefinitions: recorder("agentDefinitions"),
		doctor: recorder("doctor"),
		setPanel: recorder("setPanel"),
		setPanelExpanded: recorder("setPanelExpanded"),
		openMonitor: recorder("openMonitor"),
	} satisfies Engine;
	return { engine: Object.assign(engine, overrides) as Engine, calls };
}

/** The stand-in for `pi`, as the tests read what it was given. */
type FakePi = ReturnType<typeof fakePi>;

/** Registers the tools on a stand-in for `pi` over a stand-in for the engine. */
function setup(answers: Answers = {}, overrides: Partial<Engine> = {}) {
	const fake: FakePi = fakePi();
	const { engine, calls } = fakeEngine(answers, overrides);
	const pi = fake as unknown as ExtensionAPI;
	registerTools(pi, engine);
	const tool = (name: string): AnyTool => {
		const found = fake.tools.find((candidate) => candidate.name === name);
		assert.ok(found !== undefined, `no tool ${name} was registered`);
		return found;
	};
	/** Calls a tool as pi does once its validation passed. Nothing is thrown to the caller. */
	const call = (name: string, params: unknown, signal?: AbortSignal): Promise<ToolResult> =>
		tool(name).execute("call-1", params as never, signal, undefined, undefined as unknown as ExtensionToolContext);
	return { fake, pi, engine, calls, tool, call };
}

/** The text of a result, which is all the model reads. */
function textOf(result: ToolResult): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/** What pi makes of arguments for a tool: the arguments after its validation, or the lines it refuses them with. */
function throughPi(tool: AnyTool, args: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; lines: string[] } {
	try {
		const value = validateToolArguments(
			{ name: tool.name, description: tool.description, parameters: tool.parameters },
			{ type: "toolCall", id: "call-1", name: tool.name, arguments: args as JsonObject },
		);
		return { ok: true, value: value as Record<string, unknown> };
	} catch (error) {
		return {
			ok: false,
			lines: (error as Error).message
				.split("\n")
				.filter((line) => line.startsWith("  - "))
				.map((line) => line.slice(4)),
		};
	}
}

/** The JSON Schema of a tool, loosely typed for the assertions. */
function schemaOf(tool: AnyTool): Record<string, unknown> {
	return tool.parameters as unknown as Record<string, unknown>;
}

/** The properties of the JSON Schema of a tool. */
function propertiesOf(tool: AnyTool): Record<string, Record<string, unknown>> {
	return schemaOf(tool).properties as Record<string, Record<string, unknown>>;
}

/** Asserts that pi refuses arguments for a tool, and returns what it says about them. */
function refusedByPi(tool: AnyTool, args: unknown): string {
	const checked = throughPi(tool, args);
	assert.equal(checked.ok, false, `pi accepted ${JSON.stringify(args)}`);
	assert.ok(checked.ok === false);
	return checked.lines.join("\n");
}

/** Asserts that pi accepts arguments for a tool as they are, and returns them as the tool receives them. */
function acceptedByPi(tool: AnyTool, args: unknown): Record<string, unknown> {
	const checked = throughPi(tool, args);
	assert.equal(checked.ok, true, `pi refused ${JSON.stringify(args)}: ${checked.ok ? "" : checked.lines.join("; ")}`);
	assert.ok(checked.ok === true);
	return checked.value;
}

/** Asserts that a result is the refusal of a call the engine never saw, and that its text says what was wrong. */
function assertInvalid(result: ToolResult, calls: Call[], ...mentions: string[]): void {
	assert.equal(result.isError, true);
	assert.ok(result.details.kind === "error", "the result is not an error");
	assert.equal(result.details.code, "invalid_params");
	assert.match(
		result.details.message,
		/^The call of workflow(_run|_steer|_reply|_delegate)? cannot be made as it is; nothing ran\.$/,
	);
	assert.deepEqual(Object.keys(result.details), ["kind", "code", "message"]);
	assert.match(textOf(result), /^invalid_params: /);
	for (const mention of mentions) assert.ok(textOf(result).includes(mention), `${textOf(result)} does not mention ${mention}`);
	assert.deepEqual(calls, []);
}

describe("registerTools", () => {
	it("registers the five tools, each active and declared to the model directly, and the inactive authoring tool", () => {
		const { fake } = setup();
		assert.deepEqual(
			fake.tools.map((tool) => tool.name),
			["workflow", "workflow_run", "workflow_steer", "workflow_reply", "workflow_delegate", "workflow_agent"],
		);
		for (const tool of fake.tools.slice(0, -1)) {
			// `undefined` is the default of pi: `exposure: "direct"`, which is activated when it is registered.
			assert.equal(tool.exposure, undefined, `${tool.name} is not declared directly`);
			assert.equal(tool.renderShell, undefined, `${tool.name} does not draw its own shell`);
			assert.ok(tool.label !== undefined && tool.label !== "", `${tool.name} has no label`);
		}
		// The authoring tool exists for the sessions that open one alone: registered inactive, declared direct.
		const authoring = fake.tools.at(-1);
		assert.equal(authoring?.name, "workflow_agent");
		assert.equal(authoring?.exposure, "direct", "workflow_agent is not declared directly");
		assert.equal(authoring?.defaultActive, false, "workflow_agent is not inactive by default");
	});

	it("keeps every description under about 120 words", () => {
		const { fake } = setup();
		for (const tool of fake.tools) {
			const words = tool.description.split(/\s+/).filter((word) => word !== "").length;
			assert.ok(words <= 120, `${tool.name} describes itself in ${words} words`);
		}
	});

	it("says of a delegation that the user may be asked, and what a failed task leaves", () => {
		const { tool } = setup();
		const description = tool("workflow_delegate").description;
		// With confirmDelegate on, the dialog of a create is shown before a delegation starts: "Nothing asks the user" was false.
		assert.doesNotMatch(description, /Nothing asks the user(?!.+unless)/);
		assert.match(
			description,
			/Nothing asks the user unless the confirmDelegate setting is on; then the user approves it first\.$/,
		);
		// One failed task used to take the answers of the others with it.
		assert.match(description, /A failed task errors the run, naming it; the other answers still come\./);
	});

	it("closes each tool over the engine it was registered with", async () => {
		const first = setup({ snapshot: { ok: true, data: snapshotOf() } });
		const second = setup({ snapshot: { ok: true, data: snapshotOf() } });
		await first.call("workflow_run", { action: "get", run_id: RUN_ID });
		await second.call("workflow_run", { action: "get", run_id: "wf-aaaaaaaaaaaa" });
		assert.deepEqual(first.calls, [{ method: "snapshot", args: [RUN_ID] }]);
		assert.deepEqual(second.calls, [{ method: "snapshot", args: ["wf-aaaaaaaaaaaa"] }]);
	});
});

describe("the schemas", () => {
	it("name exactly the fields of the schema", () => {
		const { tool } = setup();
		assert.deepEqual(Object.keys(propertiesOf(tool("workflow"))).sort(), [
			"action",
			"arg_declarations",
			"args",
			"description",
			"eval_timeout_ms",
			"max_concurrency",
			"max_cost",
			"max_tool_calls",
			"mcp",
			"name",
			"overwrite",
			"path",
			"run_id",
			"saved",
			"scope",
			"script",
			"script_path",
			"timeout_ms",
			"when_to_use",
		]);
		assert.deepEqual(Object.keys(propertiesOf(tool("workflow_run"))).sort(), [
			"action",
			"agent",
			"lines",
			"run_id",
			"timeout_ms",
		]);
		assert.deepEqual(Object.keys(propertiesOf(tool("workflow_steer"))).sort(), ["agent", "message", "mode", "run_id"]);
		assert.deepEqual(Object.keys(propertiesOf(tool("workflow_reply"))).sort(), [
			"action",
			"hole_id",
			"message",
			"path",
			"question_id",
			"run_id",
			"script",
		]);
		assert.deepEqual(Object.keys(propertiesOf(tool("workflow_delegate"))).sort(), [
			"action",
			"agent",
			"async",
			"cwd",
			"max_cost",
			"max_tool_calls",
			"mcp",
			"mode",
			"name",
			"output",
			"output_schema",
			"persona",
			"run_id",
			"task",
			"tasks",
			"timeout_ms",
			"worktree",
		]);
		assert.deepEqual(
			Object.keys((propertiesOf(tool("workflow_delegate")).tasks.items as Record<string, unknown>).properties as string[]).sort(),
			["agent", "context", "cwd", "label", "mcp", "name", "output", "output_schema", "persona", "task", "timeout_ms", "worktree"],
		);
	});

	it("refuse a field the schema does not name, in the call and in a task", () => {
		const { tool } = setup();
		const calls: readonly (readonly [string, unknown])[] = [
			["workflow", { action: "create", name: "Fix", script: 'phase("a");', verbose: true }],
			["workflow_run", { action: "get", run_id: RUN_ID, wait: true }],
			["workflow_steer", { run_id: RUN_ID, agent: "fixer", message: "Stop there", urgent: true }],
			["workflow_reply", { action: "answer", run_id: RUN_ID, question_id: "q-1", message: "Yes", hole_id: "h-1", again: true }],
			["workflow_delegate", { tasks: [{ task: "Review." }], confirm: true }],
			["workflow_delegate", { tasks: [{ task: "Review.", priority: 1 }] }],
		];
		for (const [name, args] of calls) {
			assert.match(refusedByPi(tool(name), args), /unknown field/);
		}
	});

	it("refuse a value of the wrong type", () => {
		const { tool } = setup();
		const calls: readonly (readonly [string, unknown, RegExp])[] = [
			["workflow", { action: "create", name: "Fix", script: 'phase("a");', mcp: "yes" }, /mcp: expected boolean, got string/],
			["workflow", { action: "create", name: [], script: 'phase("a");' }, /name: expected string, got array/],
			[
				"workflow",
				{ action: "create", name: "Fix", script: 'phase("a");', max_cost: "two" },
				/max_cost: expected number, got string/,
			],
			["workflow", { action: "save", name: "pr", scope: "team", script: 'phase("a");' }, /scope: expected one of/],
			["workflow_run", { action: "get", run_id: [RUN_ID] }, /run_id: expected string, got array/],
			["workflow_run", { action: "transcript", run_id: RUN_ID, lines: 0 }, /lines: expected >= 1/],
			["workflow_steer", { run_id: RUN_ID, agent: "fixer", message: {} }, /message: expected string, got object/],
			[
				"workflow_reply",
				{ action: "answer", run_id: RUN_ID, question_id: {}, message: "Yes" },
				/question_id: expected string, got object/,
			],
			["workflow_delegate", { tasks: [{ task: "Review.", mcp: "yes" }] }, /tasks\.0\.mcp: expected boolean, got string/],
			[
				"workflow_delegate",
				{ tasks: [{ task: "Review.", output_schema: ["object"] }] },
				/tasks\.0\.output_schema: expected object, got array/,
			],
		];
		for (const [name, args, expected] of calls) {
			assert.match(refusedByPi(tool(name), args), expected);
		}
	});

	it("refuse an action that is not one of its words", () => {
		const { tool } = setup();
		assert.match(
			refusedByPi(tool("workflow"), { action: "run", script: 'phase("a");' }),
			/action: expected one of \["create","amend","save","list_saved","eval"\]/,
		);
		assert.match(refusedByPi(tool("workflow_run"), { action: "cancel", run_id: RUN_ID }), /action: expected one of/);
		assert.match(refusedByPi(tool("workflow"), { name: "Fix", script: 'phase("a");' }), /action: missing/);
	});

	it("takes max_concurrency as a whole number of at least 1, even when the model writes it as text", () => {
		const { tool } = setup();
		const create = { action: "create", name: "Fix", script: 'phase("a");' };
		for (const accepted of [1, 10, 32]) {
			assert.equal(acceptedByPi(tool("workflow"), { ...create, max_concurrency: accepted }).max_concurrency, accepted);
		}
		assert.match(refusedByPi(tool("workflow"), { ...create, max_concurrency: 0 }), /max_concurrency: expected >= 1/);
		assert.match(refusedByPi(tool("workflow"), { ...create, max_concurrency: -1 }), /max_concurrency: expected >= 1/);
		// pi coerces a number written as text before it validates.
		assert.equal(acceptedByPi(tool("workflow"), { ...create, max_concurrency: "32" }).max_concurrency, 32);
		assert.deepEqual(propertiesOf(tool("workflow")).max_concurrency, {
			type: "integer",
			minimum: 1,
			description: propertiesOf(tool("workflow")).max_concurrency.description,
		});
	});

	it("take tasks only as a list with at least one task", () => {
		const { tool } = setup();
		assert.match(refusedByPi(tool("workflow_delegate"), { tasks: [] }), /tasks: expected at least 1 items/);
		assert.match(refusedByPi(tool("workflow_delegate"), { tasks: "Review." }), /tasks\.0: expected object, got string/);
		assert.equal((propertiesOf(tool("workflow_delegate")).tasks as { minItems: number }).minItems, 1);
	});

	it("keep the call and every object in it closed", () => {
		const { tool } = setup();
		for (const name of ["workflow", "workflow_run", "workflow_steer", "workflow_reply", "workflow_delegate"]) {
			assert.equal(schemaOf(tool(name)).additionalProperties, false, `${name} takes any field`);
			assert.equal(schemaOf(tool(name)).type, "object");
		}
		const task = propertiesOf(tool("workflow_delegate")).tasks;
		assert.equal((task.items as Record<string, unknown>).additionalProperties, false);
	});

	it("refuse subagent_model, so the model cannot name a subagent model at call time", () => {
		const { tool } = setup();
		const amend = { action: "amend", run_id: RUN_ID };
		assert.match(refusedByPi(tool("workflow"), { ...amend, subagent_model: "anthropic/claude-sonnet-5" }), /subagent_model/);
		assert.match(refusedByPi(tool("workflow"), { ...amend, subagent_model: null }), /subagent_model/);
	});

	it("take every action the schema names, and no other", () => {
		const { tool } = setup();
		const actions: readonly (readonly [string, string[], Record<string, unknown>])[] = [
			["workflow", ["create", "amend", "save", "list_saved", "eval"], {}],
			["workflow_run", ["get", "list", "wait", "stop", "pause", "resume", "discard", "transcript"], { run_id: RUN_ID }],
			["workflow_reply", ["answer", "fill_hole"], { run_id: RUN_ID }],
			["workflow_delegate", ["run", "list", "resume"], {}],
		];
		for (const [name, words, rest] of actions) {
			assert.deepEqual(propertiesOf(tool(name)).action?.enum, words, `${name} names other actions`);
			for (const action of words) {
				assert.equal(acceptedByPi(tool(name), { ...rest, action }).action, action, `${name} refuses its own action ${action}`);
			}
		}
		assert.deepEqual(propertiesOf(tool("workflow")).scope?.enum, ["project", "global"]);
		assert.deepEqual(propertiesOf(tool("workflow_steer")).mode?.enum, ["steer", "follow_up"]);
	});

	it("take run as the action of a delegation when it is left out", () => {
		const { tool } = setup();
		assert.deepEqual(acceptedByPi(tool("workflow_delegate"), { tasks: [{ task: "Review." }] }), { tasks: [{ task: "Review." }] });
	});
});

describe("workflow", () => {
	const create = { action: "create", name: "修复 checkout 失败的测试", script: 'phase("调研每个改动文件");' };

	it("accepts what each action may be given", () => {
		const { tool } = setup();
		acceptedByPi(tool("workflow"), create);
		acceptedByPi(tool("workflow"), { ...create, path: "flows/fix.ts", args: { pr: 12 } });
		acceptedByPi(tool("workflow"), { action: "create", name: "Fix", saved: "fix-checkout", args: { pr: "12" } });
		acceptedByPi(tool("workflow"), { action: "amend", run_id: RUN_ID });
		acceptedByPi(tool("workflow"), { action: "save", name: "fix-checkout", scope: "global", script_path: "flows/fix.ts" });
		acceptedByPi(tool("workflow"), { action: "list_saved" });
		acceptedByPi(tool("workflow"), { action: "eval", path: "flows/probe.ts", eval_timeout_ms: 600_000 });
	});

	it("maps create with an inline script to one call, with only the settings and limits the call gives", async () => {
		const { call, calls } = setup({ createWorkflow: { ok: true, data: { ...STARTED, draftPath: SCRIPT_PATH, plan: PLAN } } });
		const result = await call("workflow", {
			...create,
			max_concurrency: 6,
			timeout_ms: 900_000,
			max_cost: 2,
		});
		assert.deepEqual(calls, [
			{
				method: "createWorkflow",
				args: [
					{
						name: "修复 checkout 失败的测试",
						origin: { kind: "script", text: 'phase("调研每个改动文件");' },
						options: { maxConcurrency: 6 },
						limits: { timeoutMs: 900_000, maxCost: 2 },
					},
					{ signal: undefined },
				],
			},
		]);
		assert.equal(result.isError, undefined);
	});

	it("hands pi's abort signal to create and to eval, so that Esc ends the confirmation and the snippet", async () => {
		const controller = new AbortController();
		const seen: Array<AbortSignal | undefined> = [];
		const { call, calls } = setup({
			createWorkflow: (_input: unknown, options: { signal?: AbortSignal }) => {
				seen.push(options.signal);
				return { ok: true, data: STARTED };
			},
			evalSnippet: (_source: unknown, _timeoutMs: number, options: { signal?: AbortSignal }) => {
				seen.push(options.signal);
				return { ok: true, data: { value: 2 } };
			},
		});
		await call("workflow", create, controller.signal);
		await call("workflow", { action: "eval", script: "1 + 1" }, controller.signal);
		assert.deepEqual(seen, [controller.signal, controller.signal]);
		assert.deepEqual(
			calls.map(({ method, args }) => `${method}(${args.length})`),
			["createWorkflow(2)", "evalSnippet(3)"],
			"the signal is the last argument of each",
		);
	});

	it("maps create from a file and from a saved workflow, with their arguments", async () => {
		const { call, calls } = setup({ createWorkflow: { ok: true, data: STARTED } });
		await call("workflow", { action: "create", name: "Fix", path: "@flows/fix.ts", args: { pr: 12 }, mcp: true });
		await call("workflow", { action: "create", name: "Fix", saved: "fix-checkout", args: { pr: 13 } });
		assert.deepEqual(
			calls.map((sent) => sent.args),
			[
				[
					{
						name: "Fix",
						origin: { kind: "path", path: "flows/fix.ts", args: { pr: 12 } },
						options: { mcp: true },
						limits: undefined,
					},
					{ signal: undefined },
				],
				[
					{ name: "Fix", origin: { kind: "saved", name: "fix-checkout", args: { pr: 13 } }, options: {}, limits: undefined },
					{ signal: undefined },
				],
			],
		);
	});

	it("refuses a create that names no script, two sources, or arguments for an inline script", async () => {
		const { call, calls } = setup();
		assertInvalid(await call("workflow", { action: "create", name: "Fix" }), calls, "needs one of script, path, saved");
		assertInvalid(await call("workflow", { ...create, path: "flows/fix.ts" }), calls, "takes only one of script, path, saved");
		assertInvalid(
			await call("workflow", { action: "create", name: "Fix", script: "x", args: { pr: 1 } }),
			calls,
			'"args" goes with "path" or "saved"',
		);
	});

	it("refuses a field an action does not take, rather than ignoring it", async () => {
		const { call, calls } = setup();
		assertInvalid(
			await call("workflow", { action: "create", name: "Fix", script: "x", run_id: RUN_ID }),
			calls,
			'"run_id" is not a field of action "create"',
		);
		assertInvalid(
			await call("workflow", { action: "amend", run_id: RUN_ID, name: "Another" }),
			calls,
			'"name" is not a field of action "amend"',
		);
		assertInvalid(await call("workflow", { action: "list_saved", run_id: RUN_ID }), calls, "it takes no other field");
		assertInvalid(await call("workflow", { action: "eval", eval_timeout_ms: 5 }), calls, "needs one of script, path");
		assertInvalid(
			await call("workflow", { action: "save", name: "pr", script: "x", path: "flows/pr.ts" }),
			calls,
			'"path" is not a field of action "save"',
		);
	});

	it("tells the model what a started run will do, and gives its row the plan", async () => {
		const { call } = setup({ createWorkflow: { ok: true, data: { ...STARTED, draftPath: SCRIPT_PATH, plan: PLAN } } });
		const result = await call("workflow", create);
		assert.equal(result.isError, undefined);
		assert.equal(
			textOf(result),
			[
				`Started run ${NEW_ID}: 修复 checkout 失败的测试; the user approved it.`,
				"Plan: 2 phases · 14 asks · 3 commands · 4 subagents · 8 asks at a time · model zai-coding-cn/glm-5.3 · thinking high · MCP off",
				"Limits: timeout 30m · tool calls unlimited · cost $2.00 at most",
				"Warning: the loop 修复剩余失败 → 修复剩余失败 has no fixed bound; only the budgets stop it",
				`Script: ${SCRIPT_PATH}`,
				`Run ${NEW_ID} is running in the background: a notice wakes you when it settles or needs you. To look at it meanwhile, call workflow_run with action "get" and this run_id.`,
			].join("\n"),
		);
		assert.deepEqual(result.details, { kind: "started", runId: NEW_ID, status: "running", draftPath: SCRIPT_PATH, plan: PLAN });
	});

	it("counts one phase, ask, command, and subagent in the singular", async () => {
		const plan: PlanView = { ...PLAN, phases: [PLAN.phases[0]], asks: 1, commands: 1, agents: 1, maxConcurrency: 1 };
		const { call } = setup({ createWorkflow: { ok: true, data: { ...STARTED, plan } } });
		const answer = await call("workflow", create);
		assert.equal(answer.isError, undefined);
		assert.match(textOf(answer), /^Plan: 1 phase · 1 ask · 1 command · 1 subagent · 1 ask at a time · model /m);
	});

	it("tells the model of a model the user picked for every subagent, over the ones the script named", async () => {
		const plan: PlanView = {
			...PLAN,
			modelOverride: "openai/gpt-5",
			models: [
				{ source: "script", model: "acme/fast" },
				{ source: "script", model: "acme/fast" },
				{ source: "definition", name: "reviewer", model: "anthropic/claude" },
			],
		};
		const { call } = setup({ createWorkflow: { ok: true, data: { ...STARTED, plan } } });
		const answer = await call("workflow", create);
		assert.equal(answer.isError, undefined);
		assert.match(
			textOf(answer),
			/· model openai\/gpt-5 for every subagent, as the user chose over acme\/fast, anthropic\/claude · thinking high · MCP off/,
		);
		// Without the pick, the line names the model of the run alone, as before, even where the script names others.
		const other = setup({ createWorkflow: { ok: true, data: { ...STARTED, plan: { ...PLAN, models: plan.models } } } });
		const plain = await other.call("workflow", create);
		assert.match(textOf(plain), /· model zai-coding-cn\/glm-5.3 · thinking high · MCP off/);
		// A thinking level the user picked is said as the level every subagent runs at, as they chose it; the plan
		// carries the level in effect, which the engine clamped to the model.
		const level = setup({
			createWorkflow: {
				ok: true,
				data: { ...STARTED, plan: { ...PLAN, modelOverride: "openai/gpt-5", thinking: "high", thinkingOverride: "max" } },
			},
		});
		const picked = await level.call("workflow", create);
		assert.match(
			textOf(picked),
			/· model openai\/gpt-5 for every subagent, as the user chose · thinking high for every subagent, as the user chose · MCP off/,
		);
	});

	it("tells an amend that replaced its run from one that retuned it in place", async () => {
		const { call, calls } = setup({
			amendRun: (input: { runId: string; origin?: unknown }) => ({
				ok: true,
				data: input.origin === undefined ? { runId: input.runId, status: "running" } : { ...STARTED, status: "running" },
			}),
		});
		const retuned = await call("workflow", { action: "amend", run_id: RUN_ID, max_concurrency: 3 });
		assert.match(
			textOf(retuned),
			new RegExp(`^Run ${RUN_ID} keeps its script and was retuned in place: nothing was stopped and nothing runs again\\.`),
		);
		const replaced = await call("workflow", { action: "amend", run_id: RUN_ID, path: "flows/fix.ts" });
		assert.match(
			textOf(replaced),
			new RegExp(`^Run ${NEW_ID} replaces ${RUN_ID} and is running; the finished work of the old run is imported into it\\.`),
		);
		assert.deepEqual(
			calls.map((sent) => sent.args),
			[
				[{ runId: RUN_ID, options: { maxConcurrency: 3 }, limits: undefined }, { signal: undefined }],
				[
					{ runId: RUN_ID, origin: { kind: "path", path: "flows/fix.ts" }, options: {}, limits: undefined },
					{ signal: undefined },
				],
			],
		);
	});

	it("hands pi's abort signal to amend, and an amend the user cancelled starts nothing and says so", async () => {
		// Esc ended the call: the signal pi gives is aborted by the time the tool runs.
		const controller = new AbortController();
		controller.abort();
		// The stand-in answers as the engine answers a create that was cancelled.
		const message = 'The user cancelled the call, so the run "修复 checkout 失败的测试" was not started; nothing ran.';
		const { call, calls } = setup({
			amendRun: (_input: { runId: string }, options: { signal?: AbortSignal }) =>
				options.signal?.aborted === true ? { ok: false, code: "rejected", message } : { ok: true, data: STARTED },
		});
		const result = await call("workflow", { action: "amend", run_id: RUN_ID, max_concurrency: 3 }, controller.signal);
		assert.deepEqual(calls, [
			{
				method: "amendRun",
				args: [{ runId: RUN_ID, options: { maxConcurrency: 3 }, limits: undefined }, { signal: controller.signal }],
			},
		]);
		assert.equal(result.isError, true);
		assert.equal(
			textOf(result),
			`rejected: ${message}\nThe user did not approve this run, so nothing ran. Start it again only when the user asks for it.`,
		);
		assert.deepEqual(result.details, { kind: "error", code: "rejected", message });
	});

	it("refuses to save without a name, a scope, or exactly one script", async () => {
		const { call, calls } = setup();
		assertInvalid(await call("workflow", { action: "save", script: "x" }), calls, 'needs "name"', 'needs "scope"');
		assertInvalid(
			await call("workflow", { action: "save", name: "pr", scope: "project" }),
			calls,
			"needs one of script, script_path",
		);
		assertInvalid(
			await call("workflow", { action: "save", name: "pr", scope: "project", script: "x", script_path: "flows/pr.ts" }),
			calls,
			"takes only one of script, script_path",
		);
	});

	it("saves the text of a file the call names, read from the working directory of the session", async () => {
		const workspace = await temporary("workspace");
		await write(
			join(workspace, "flows", "pr.workflow.ts"),
			'/* pi-subflow\n{ "name": "pr", "description": "old" }\n*/\nphase("Review");\n',
		);
		const saved = {
			name: "pr",
			path: join(workspace, ".pi", "subflows", "pr.workflow.ts"),
			scope: "project" as const,
			description: "Review a pull request",
		};
		const { call, calls } = setup({ save: { ok: true, data: saved } }, { cwd: workspace });
		const result = await call("workflow", {
			action: "save",
			name: "pr",
			scope: "project",
			script_path: "flows/pr.workflow.ts",
			description: "Review a pull request",
			when_to_use: "When a pull request opens",
			arg_declarations: { pr: { type: "number", required: true } },
		});
		assert.deepEqual(calls, [
			{
				method: "save",
				args: [
					{
						name: "pr",
						scope: "project",
						description: "Review a pull request",
						whenToUse: "When a pull request opens",
						args: { pr: { type: "number", required: true } },
						script: '/* pi-subflow\n{ "name": "pr", "description": "old" }\n*/\nphase("Review");\n',
					},
				],
			},
		]);
		assert.equal(
			textOf(result),
			`Saved workflow pr (project) at ${saved.path}. Start it with workflow, action "create", and saved: "pr".`,
		);
		assert.deepEqual(result.details, { kind: "saved", workflow: saved });
	});

	it("lets save replace a workflow only when the call says overwrite, and hands the engine only what the call gives", async () => {
		const saved = { name: "pr", path: "/workspace/.pi/subflows/pr.workflow.ts", scope: "project" as const };
		const { tool, call, calls } = setup({ save: { ok: true, data: saved } });
		const asking = { action: "save", name: "pr", scope: "project", script: 'phase("Review");' };
		// pi refused `overwrite` as a field the schema does not name, so no call could ever replace a workflow.
		assert.equal(acceptedByPi(tool("workflow"), { ...asking, overwrite: true }).overwrite, true);
		await call("workflow", asking);
		await call("workflow", { ...asking, overwrite: true });
		await call("workflow", { ...asking, overwrite: false });
		assert.deepEqual(
			calls.map((sent) => sent.args),
			[
				[{ name: "pr", scope: "project", script: 'phase("Review");' }],
				[{ name: "pr", scope: "project", overwrite: true, script: 'phase("Review");' }],
				[{ name: "pr", scope: "project", overwrite: false, script: 'phase("Review");' }],
			],
		);
	});

	it("updates a saved workflow when the call asks to overwrite it, where one that is stored is otherwise kept", async () => {
		const workspace = await temporary("workspace");
		const path = join(workspace, ".pi", "subflows", "check.workflow.ts");
		// The stand-in for the engine stores through the store of the package, as the engine does.
		const { tool, call } = setup(
			{
				save: async (input: NewSavedWorkflow) => {
					try {
						await saveWorkflow(workspace, agentDir(), input);
						const entry = await findSavedWorkflow(workspace, agentDir(), input.name);
						return entry === undefined || isDamagedSavedWorkflow(entry)
							? { ok: false, code: "invalid_params", message: "The saved workflow cannot be read back." }
							: { ok: true, data: entry };
					} catch (error) {
						return { ok: false, code: "invalid_params", message: error instanceof Error ? error.message : String(error) };
					}
				},
			},
			{ cwd: workspace },
		);
		/** Saves `script` under the same name as pi passes the call, with `overwrite` when it is given. */
		const save = (script: string, overwrite?: boolean): Promise<ToolResult> =>
			call("workflow", acceptedByPi(tool("workflow"), { action: "save", name: "check", scope: "project", script, overwrite }));

		assert.equal((await save('phase("A");\nreturn 1;')).isError, undefined);
		assert.match(await readFile(path, "utf8"), /phase\("A"\)/);

		// A name that is stored is kept: the store refuses, and the file is as it was.
		const again = await save('phase("B");\nreturn 2;');
		assert.equal(again.isError, true);
		assert.match(textOf(again), /^invalid_params: A saved workflow is already at .*; it is not overwritten unless asked\.$/);
		assert.match(await readFile(path, "utf8"), /phase\("A"\)/);

		const replaced = await save('phase("B");\nreturn 2;', true);
		assert.equal(replaced.isError, undefined);
		assert.match(
			textOf(replaced),
			/^Saved workflow check \(project\) at .*\. Start it with workflow, action "create", and saved: "check"\.$/,
		);
		const stored = await readFile(path, "utf8");
		assert.match(stored, /phase\("B"\)/);
		assert.doesNotMatch(stored, /phase\("A"\)/);
	});

	it("refuses a path that is not a file, before the engine is called", async () => {
		const { call, calls } = setup({}, { cwd: await temporary("empty") });
		assertInvalid(
			await call("workflow", { action: "eval", path: "flows/none.ts" }),
			calls,
			'"path" names flows/none.ts, and there is no file there',
		);
	});

	it("lists the saved workflows and the files that cannot be used", async () => {
		const listing = {
			workflows: [
				{
					name: "pr-review",
					path: "/flows/pr-review.workflow.ts",
					scope: "project" as const,
					description: "Review the changes of one pull request",
					whenToUse: "When the user asks to review a pull request",
					args: {
						pr: { type: "string" as const, required: true, description: "PR number" },
						tries: { type: "number" as const, default: 3 },
					},
				},
			],
			damaged: [
				{
					name: "broken",
					path: "/flows/broken.workflow.ts",
					scope: "global" as const,
					reason: 'its metadata names the workflow "other"',
				},
			],
		};
		const { call, calls } = setup({ listSaved: listing });
		const result = await call("workflow", { action: "list_saved" });
		assert.deepEqual(calls, [{ method: "listSaved", args: [] }]);
		assert.equal(
			textOf(result),
			[
				"1 saved workflows:",
				"pr-review (project) · Review the changes of one pull request · /flows/pr-review.workflow.ts · args pr (string, required), tries (number, default 3)",
				'broken (global) cannot be used: its metadata names the workflow "other" · /flows/broken.workflow.ts',
			].join("\n"),
		);
		assert.deepEqual(result.details, { kind: "savedList", ...listing });
	});

	it("says so when no workflow is saved", async () => {
		const { call } = setup({ listSaved: { workflows: [], damaged: [] } });
		const result = await call("workflow", { action: "list_saved" });
		assert.equal(textOf(result), 'No saved workflow is stored.\nStore one with workflow, action "save".');
	});

	it("runs a snippet, inline or from a file, with its timeout", async () => {
		const workspace = await temporary("workspace");
		await write(join(workspace, "flows", "probe.ts"), 'files.glob("src/*.ts")');
		const { call, calls } = setup({ evalSnippet: { ok: true, data: { value: ["src/a.ts"] } } }, { cwd: workspace });
		const inline = await call("workflow", { action: "eval", script: "1 + 1" });
		const file = await call("workflow", { action: "eval", path: "flows/probe.ts", eval_timeout_ms: 5_000 });
		assert.deepEqual(
			calls.map((sent) => sent.args),
			[
				[{ text: "1 + 1", path: "snippet.ts" }, 60_000, { signal: undefined }],
				[{ text: 'files.glob("src/*.ts")', path: join(workspace, "flows", "probe.ts") }, 5_000, { signal: undefined }],
			],
		);
		assert.deepEqual(inline.details, { kind: "eval", value: ["src/a.ts"] });
		assert.equal(textOf(file), '["src/a.ts"]');
	});

	it("says that the user cancelled an eval, before it ran and while it ran, and adds nothing to it", async () => {
		// Esc ended the call: the signal pi gives is aborted by the time the engine answers.
		const controller = new AbortController();
		controller.abort();
		// The two answers of the engine, for a call aborted before the snippet ran and for one aborted while it ran.
		const notRun = "The user cancelled the call, so the snippet did not run.";
		const cancelled =
			"The user cancelled the call, so the snippet ended without a value; a command it had started is ended with it.";
		const { call } = setup({ evalSnippet: { ok: false, code: "aborted", message: notRun } });
		const before = await call("workflow", { action: "eval", script: "1 + 1" }, controller.signal);
		assert.equal(textOf(before), `aborted: ${notRun}`);
		assert.deepEqual(before.details, { kind: "error", code: "aborted", message: notRun });

		const { call: again } = setup({ evalSnippet: { ok: false, code: "aborted", message: cancelled } });
		const during = await again("workflow", { action: "eval", script: "1 + 1" }, controller.signal);
		assert.equal(textOf(during), `aborted: ${cancelled}`);
		assert.deepEqual(during.details, { kind: "error", code: "aborted", message: cancelled });
	});

	it("turns an answer that is not ok into an error that carries the code", async () => {
		const { call } = setup({
			createWorkflow: { ok: false, code: "script_unchanged", message: "The script is the one of the run already." },
		});
		const result = await call("workflow", create);
		assert.equal(result.isError, true);
		assert.equal(
			textOf(result),
			'script_unchanged: The script is the one of the run already.\nChange the script, or leave out "script" and "path" to amend only the settings.',
		);
		assert.deepEqual(result.details, {
			kind: "error",
			code: "script_unchanged",
			message: "The script is the one of the run already.",
		});
	});

	it("tells the model when the user did not approve the run", async () => {
		const { call } = setup({ createWorkflow: { ok: false, code: "rejected", message: "The user did not approve the run." } });
		const result = await call("workflow", create);
		assert.equal(result.isError, true);
		assert.match(
			textOf(result),
			/^rejected: The user did not approve the run\.\nThe user did not approve this run, so nothing ran\./,
		);
		assert.deepEqual(result.details, { kind: "error", code: "rejected", message: "The user did not approve the run." });
	});

	it("prints one line per diagnostic of a script that does not compile, and nothing ran", async () => {
		const diagnostics: Diagnostic[] = [
			{ line: 3, column: 10, code: "TS2304", message: "Cannot find name 'fooo'." },
			{ line: 7, column: 1, code: "TS1109", message: "Expression expected." },
		];
		const { call } = setup({
			createWorkflow: { ok: false, code: "diagnostics", message: "The script has 2 problems.", data: diagnostics },
		});
		const result = await call("workflow", create);
		assert.equal(result.isError, true);
		assert.equal(
			textOf(result),
			[
				"diagnostics: The script has 2 problems.",
				"3:10  Cannot find name 'fooo'.",
				"7:1  Expression expected.",
				"Correct the script and call again; nothing ran.",
			].join("\n"),
		);
		assert.deepEqual(result.details, { kind: "error", code: "diagnostics", message: "The script has 2 problems.", diagnostics });
	});

	it("says which file a diagnostic is in, and that one in a fill counts from the start of the fill", async () => {
		const path = "/runs/wf-4c1a9b7e2d30/effective.ts";
		const script: Diagnostic[] = [
			{ line: 3, column: 10, code: "TS2304", message: "Cannot find name 'fooo'.", text: "script", path },
			{ line: 7, column: 1, code: "TS1109", message: "Expression expected.", text: "script", path },
		];
		const create = setup({
			createWorkflow: { ok: false, code: "diagnostics", message: "The script has 2 problems.", data: script },
		});
		assert.equal(
			textOf(await create.call("workflow", { action: "create", name: "Fix", script: "x" })),
			[
				"diagnostics: The script has 2 problems.",
				`${path}:3:10  Cannot find name 'fooo'.`,
				`${path}:7:1  Expression expected.`,
				"Correct the script and call again; nothing ran.",
			].join("\n"),
		);

		// A fill is compiled where its hole stands, so its lines are not lines of the script: the line says so.
		const fill: Diagnostic[] = [
			{ line: 1, column: 8, code: "TS2304", message: "Cannot find name 'fixes'.", text: "fill", path: "hole#3d9a1b7c.ts" },
		];
		const filled = setup({
			fillHole: { ok: false, code: "diagnostics", message: "The fill does not typecheck: 1 problem(s).", data: fill },
		});
		assert.equal(
			textOf(
				await filled.call("workflow_reply", {
					action: "fill_hole",
					run_id: RUN_ID,
					hole_id: "hole#3d9a1b7c",
					script: "return fixes[0];",
				}),
			),
			[
				"diagnostics: The fill does not typecheck: 1 problem(s).",
				"hole#3d9a1b7c.ts:1:8 (in the fill)  Cannot find name 'fixes'.",
				"Correct the script and call again; nothing ran.",
			].join("\n"),
		);
	});
});

describe("workflow_run", () => {
	it("maps each action to one call of the engine, with the fields of the call", async () => {
		const running = { ok: true, data: snapshotOf() };
		const { call, calls } = setup({
			snapshot: running,
			waitFor: running,
			stop: { ok: true, data: { runId: RUN_ID, status: "stopped" } },
			pause: { ok: true, data: { runId: RUN_ID, status: "paused" } },
			resume: { ok: true, data: { runId: RUN_ID, status: "running" } },
			transcript: [
				{ role: "user", text: "Make the coupon test pass" },
				{ role: "assistant", text: "Running the test now." },
			],
		});
		await call("workflow_run", { action: "get", run_id: RUN_ID });
		await call("workflow_run", { action: "wait", run_id: RUN_ID, timeout_ms: 5_000 });
		await call("workflow_run", { action: "stop", run_id: RUN_ID });
		await call("workflow_run", { action: "pause", run_id: RUN_ID, agent: "fixer" });
		await call("workflow_run", { action: "resume", run_id: RUN_ID });
		await call("workflow_run", { action: "transcript", run_id: RUN_ID, agent: "fixer", lines: 2 });
		assert.deepEqual(
			calls.map(({ method, args }) => `${method}(${JSON.stringify(args)})`),
			[
				`snapshot(["${RUN_ID}"])`,
				`waitFor(["${RUN_ID}",5000,null])`,
				`stop([{"runId":"${RUN_ID}"}])`,
				`pause([{"runId":"${RUN_ID}","agent":"fixer"}])`,
				// The tool row of the call is the record of the start, so it asks for no `started` card.
				`resume([{"runId":"${RUN_ID}"},{"card":false}])`,
				// A transcript is read from the record of the run, which the tool asks for first so an unknown run is refused by its code.
				`snapshot(["${RUN_ID}"])`,
				`transcript(["${RUN_ID}","fixer",2])`,
			],
		);
	});

	it("refuses a field an action does not take, and a run an action needs", async () => {
		const { call, calls } = setup();
		assertInvalid(
			await call("workflow_run", { action: "list", run_id: RUN_ID }),
			calls,
			'"run_id" is not a field of action "list"',
		);
		assertInvalid(
			await call("workflow_run", { action: "get", run_id: RUN_ID, agent: "fixer" }),
			calls,
			'"agent" is not a field of action "get"',
		);
		assertInvalid(await call("workflow_run", { action: "wait", timeout_ms: 5 }), calls, 'needs "run_id"');
		assertInvalid(
			await call("workflow_run", { action: "stop", run_id: RUN_ID, lines: 5 }),
			calls,
			'"lines" is not a field of action "stop"',
		);
		assertInvalid(
			await call("workflow_run", { action: "discard", run_id: RUN_ID, agent: "fixer" }),
			calls,
			'"agent" is not a field of action "discard"',
		);
	});

	it("tells the model what a run is, how far it is, and what waits for it, then everything as JSON", async () => {
		const snapshot = snapshotOf();
		const { call } = setup({ snapshot: { ok: true, data: snapshot } });
		const result = await call("workflow_run", { action: "get", run_id: RUN_ID });
		assert.equal(result.isError, undefined);
		assert.deepEqual(result.details, { kind: "snapshot", snapshot });
		const [head, ...rest] = textOf(result).split("\n");
		assert.equal(head, `Run ${RUN_ID} is running: 修复 checkout 失败的测试`);
		const text = rest.join("\n");
		assert.match(text, /^1\/2 phases · 9\/14 asks · 3m 12s · tokens 1\.2M in, 86k out · \$0\.42 of \$2\.00$/m);
		assert.match(text, /^Subagents: fixer \(running: bash npm test -- coupon\)$/m);
		assert.match(text, /^It waits on you \(status "waiting"\): 1 question, 0 holes\.$/m);
		// The question is model-authored text with a question mark, so it is compared as a line and not as a pattern.
		assert.ok(
			text.split("\n").includes(`  question ${QUESTION.id} from fixer: ${QUESTION.question}`),
			`${text} does not hold the question`,
		);
		assert.match(text, /^ {4}evidence: config\/retry\.yaml sets attempts: 5$/m);
		assert.match(text, /Answer a question with workflow_reply, action "answer", this run_id, and its question_id/);
		assert.match(text, /^Artifacts: 最终报告\.md \(markdown, primary\)$/m);
		// The JSON holds everything the snapshot holds, with what the model acts on first. A run that
		// returned nothing has no `returnValue` to write.
		const json = JSON.parse(text.slice(text.indexOf("\n{") + 1)) as Record<string, unknown>;
		assert.deepEqual(Object.keys(json), [
			"run",
			"questions",
			"holes",
			"agents",
			"artifacts",
			"phases",
			"steps",
			"logs",
			"reports",
		]);
		// JSON writes a field that holds `undefined` not at all, so the snapshot is read back the same way.
		assert.deepEqual(
			json,
			JSON.parse(
				JSON.stringify({
					run: snapshot.run,
					questions: snapshot.questions,
					holes: snapshot.holes,
					agents: snapshot.agents,
					artifacts: snapshot.artifacts,
					phases: snapshot.phases,
					steps: snapshot.steps,
					logs: snapshot.logs,
					reports: snapshot.reports,
				}),
			),
		);
	});

	it("cuts a snapshot that is larger than the model should read, and says so", async () => {
		const snapshot = snapshotOf({
			reports: [{ at: NOW, phase: "调研每个改动文件", item: { text: "x".repeat(60_000) } }],
		});
		const { call } = setup({ snapshot: { ok: true, data: snapshot } });
		const result = await call("workflow_run", { action: "get", run_id: RUN_ID });
		const text = textOf(result);
		assert.ok(text.length < 40_200, `the text is ${text.length} characters`);
		assert.match(text, /\n… Cut after 40000 characters to protect the context; the rest is left out\.$/);
		// The row still has the whole snapshot.
		assert.deepEqual(result.details, { kind: "snapshot", snapshot });
	});

	it("says why a wait ended, for each way it can end", async () => {
		const waiting = snapshotOf();
		const settled = completed();
		const running = snapshotOf({ questions: [] });
		const { call } = setup({
			waitFor: (_runId: string, timeoutMs: number) =>
				Promise.resolve({ ok: true, data: timeoutMs === 1 ? waiting : timeoutMs === 2 ? settled : running }),
		});
		const needsYou = await call("workflow_run", { action: "wait", run_id: RUN_ID, timeout_ms: 1 });
		const done = await call("workflow_run", { action: "wait", run_id: RUN_ID, timeout_ms: 2 });
		const late = await call("workflow_run", { action: "wait", run_id: RUN_ID, timeout_ms: 120_000 });
		assert.match(textOf(needsYou), new RegExp(`^The wait ended because run ${RUN_ID} needs you\\.`));
		assert.deepEqual(needsYou.details, { kind: "wait", snapshot: waiting, reason: "waiting" });
		assert.match(textOf(done), new RegExp(`^The wait is over: run ${RUN_ID} settled\\.`));
		assert.match(textOf(done), /Returned: \{"task1":"looks good","task2":\{"ok":true\}\}/);
		assert.deepEqual(done.details, { kind: "wait", snapshot: settled, reason: "settled" });
		assert.match(
			textOf(late),
			new RegExp(
				`^The wait timed out after 2m\\. Run ${RUN_ID} was not stopped: it goes on in the background, and a notice wakes you when it settles or needs you\\. Call wait again to keep waiting\\.`,
			),
		);
		assert.deepEqual(late.details, { kind: "wait", snapshot: running, reason: "timeout" });
	});

	it("hands pi's abort signal to waitFor, and returns the run as it is when pi aborts", async () => {
		const controller = new AbortController();
		const running = snapshotOf({ questions: [] });
		const { call, calls } = setup({
			waitFor: (_runId: string, _timeoutMs: number, signal: AbortSignal | undefined) => {
				if (signal === undefined) return { ok: false, code: "no-signal", message: "The tool did not pass the signal." };
				// The engine resolves when the signal aborts, as it does when pi ends the call.
				queueMicrotask(() => controller.abort());
				return new Promise((resolve) =>
					signal.addEventListener("abort", () => resolve({ ok: true, data: running }), { once: true }),
				);
			},
		});
		const result = await call("workflow_run", { action: "wait", run_id: RUN_ID, timeout_ms: 1_000 }, controller.signal);
		assert.deepEqual(calls, [{ method: "waitFor", args: [RUN_ID, 1_000, controller.signal] }]);
		assert.equal(result.isError, undefined);
		assert.deepEqual(result.details, { kind: "wait", snapshot: running, reason: "aborted" });
		assert.match(
			textOf(result),
			new RegExp(
				`^The wait was aborted\\. Run ${RUN_ID} was not stopped: it goes on in the background, and a notice wakes you when it settles or needs you\\.`,
			),
		);
	});

	it("waits with the timeout the schema gives when the call gives none", async () => {
		const { call, calls } = setup({ waitFor: { ok: true, data: SETTLED } });
		await call("workflow_run", { action: "wait", run_id: RUN_ID });
		assert.deepEqual(calls, [{ method: "waitFor", args: [RUN_ID, 300_000, undefined] }]);
	});

	it("brings back a wait the engine refused with its code and message: a run whose record could not be written, and one nothing drives", async () => {
		// The messages are the ones the engine answers. The first comes with the snapshot as its data, which
		// is no success: nothing on the disk says the run ended.
		const unkept = `Run ${RUN_ID} completed and returned "looks good", but its record could not be written to /data/runs/${RUN_ID}/run.json: EACCES. Nothing on the disk says the run ended: after a restart it is offered as interrupted, or as it last stood there. For the whole run as this session holds it call workflow_run {"action":"get","run_id":"${RUN_ID}"}.`;
		const undriven = `Run ${RUN_ID} reads as running, but nothing drives it: no process runs it, or another one does. Resume it to replay it from its journal, or stop it to discard it.`;
		const cases: Array<[string, string]> = [
			["record_not_kept", unkept],
			["invalid_params", undriven],
		];
		for (const [code, message] of cases) {
			const { call, calls } = setup({ waitFor: { ok: false, code, message, data: SETTLED } });
			const result = await call("workflow_run", { action: "wait", run_id: RUN_ID });
			assert.deepEqual(calls, [{ method: "waitFor", args: [RUN_ID, 300_000, undefined] }], code);
			assert.equal(result.isError, true, code);
			assert.equal(textOf(result), `${code}: ${message}`, code);
			assert.deepEqual(result.details, { kind: "error", code, message }, code);
		}
	});

	it("counts a single run of the list in the singular", async () => {
		const { call } = setup({ runs: [record()] });
		assert.equal(textOf(await call("workflow_run", { action: "list" })).split("\n")[0], "1 run, newest first:");
	});

	it("lists the runs of the workspace, newest first, and names one another session started", async () => {
		const older = record({
			id: "wf-aaaaaaaaaaaa",
			createdAt: iso(T0 - 3_600_000),
			status: "completed",
			endedAt: iso(T0 - 3_000_000),
		});
		const newer = record({ id: "wf-bbbbbbbbbbbb", createdAt: iso(T0 + 60_000), sessionId: "session-2" });
		const { call, calls } = setup({ runs: [older, record(), newer] });
		const result = await call("workflow_run", { action: "list" });
		assert.deepEqual(calls, [{ method: "runs", args: [] }]);
		const [head, ...rows] = textOf(result).split("\n");
		assert.equal(head, "3 runs, newest first:");
		assert.equal(rows.length, 3);
		// How long a run in flight has been going is read from the clock, so that field is not compared.
		assert.match(
			rows[0] ?? "",
			/^wf-bbbbbbbbbbbb running · 修复 checkout 失败的测试 · 1\/2 phases · 9\/14 asks · [^·]+ · \$0\.42 · waits for your answer · started by another session$/,
		);
		assert.match(
			rows[1] ?? "",
			new RegExp(
				`^${RUN_ID} running · 修复 checkout 失败的测试 · 1/2 phases · 9/14 asks · [^·]+ · \\$0\\.42 · waits for your answer$`,
			),
		);
		assert.match(
			rows[2] ?? "",
			/^wf-aaaaaaaaaaaa completed · 修复 checkout 失败的测试 · 1\/2 phases · 9\/14 asks · 0s · \$0\.42$/,
		);
		assert.equal(result.details?.kind, "runs");
		if (result.details.kind === "runs")
			assert.deepEqual(
				result.details.runs.map((summary) => summary.run.id),
				["wf-bbbbbbbbbbbb", RUN_ID, "wf-aaaaaaaaaaaa"],
			);
	});

	it("says when there is no run", async () => {
		const { call } = setup({ runs: [] });
		const result = await call("workflow_run", { action: "list" });
		assert.equal(textOf(result), "No run of this workspace is known.");
	});

	it("tells the model what stop, pause, and resume came to", async () => {
		const { call } = setup({
			stop: { ok: true, data: { runId: RUN_ID, status: "stopped" } },
			resume: { ok: true, data: { runId: RUN_ID, status: "running" } },
		});
		const stopped = await call("workflow_run", { action: "stop", run_id: RUN_ID });
		const resumed = await call("workflow_run", { action: "resume", run_id: RUN_ID });
		assert.equal(textOf(stopped), `Run ${RUN_ID} is stopped. It stays so until someone resumes it.`);
		assert.deepEqual(stopped.details, { kind: "controlled", runId: RUN_ID, status: "stopped" });
		assert.equal(
			textOf(resumed),
			`Run ${RUN_ID} is running. A paused run continues where it was held; a stopped one replays its journal from where it was interrupted.`,
		);
	});

	it("discards a run with one call of the engine, and says what a discarded run is", async () => {
		const { call, calls } = setup({
			discard: { ok: true, data: { runId: RUN_ID, status: "stopped", stopReason: "discard" } },
		});
		const result = await call("workflow_run", { action: "discard", run_id: RUN_ID });
		assert.deepEqual(calls, [{ method: "discard", args: [{ runId: RUN_ID }] }]);
		assert.equal(result.isError, undefined);
		assert.equal(
			textOf(result),
			`Run ${RUN_ID} is stopped with the stop reason "discard". It is not resumed when a session starts, and its artifacts stay until retention deletes the run.`,
		);
		assert.deepEqual(result.details, { kind: "controlled", runId: RUN_ID, status: "stopped" });
	});

	it("brings back why the engine discarded nothing, with its code", async () => {
		const message = `Run ${RUN_ID} goes on in this session; stop it: a run that is driven is stopped, not discarded.`;
		const { call } = setup({ discard: { ok: false, code: "invalid_params", message } });
		const result = await call("workflow_run", { action: "discard", run_id: RUN_ID });
		assert.equal(result.isError, true);
		assert.equal(textOf(result), `invalid_params: ${message}`);
		assert.deepEqual(result.details, { kind: "error", code: "invalid_params", message });
	});

	it("refuses a run the engine does not know, and does nothing else", async () => {
		const { call, calls } = setup({ stop: { ok: false, code: "unknown_run", message: `This session knows no run ${RUN_ID}.` } });
		const result = await call("workflow_run", { action: "stop", run_id: RUN_ID });
		assert.deepEqual(calls, [{ method: "stop", args: [{ runId: RUN_ID }] }]);
		assert.equal(result.isError, true);
		assert.match(textOf(result), new RegExp(`^unknown_run: This session knows no run ${RUN_ID}\\.`));
		assert.match(textOf(result), /Call workflow_run with action "list" to see which runs there are\./);
		assert.deepEqual(result.details, { kind: "error", code: "unknown_run", message: `This session knows no run ${RUN_ID}.` });
	});

	it("reads the transcript of one subagent, twenty lines by default", async () => {
		const lines = [
			{ role: "user", text: "Make the coupon test pass" },
			{ role: "assistant", text: "Running the test now." },
		];
		const { call, calls } = setup({ snapshot: { ok: true, data: snapshotOf() }, transcript: lines });
		const result = await call("workflow_run", { action: "transcript", run_id: RUN_ID });
		assert.deepEqual(calls.at(-1), { method: "transcript", args: [RUN_ID, undefined, 20] });
		assert.equal(
			textOf(result),
			`Last 2 messages of its subagent in run ${RUN_ID}, oldest first.\nuser: Make the coupon test pass\nassistant: Running the test now.`,
		);
		assert.deepEqual(result.details, { kind: "transcript", runId: RUN_ID, lines });
	});

	it("refuses a transcript that names no subagent of the run, or names none of several, before anything is read", async () => {
		const scout = { key: "n-scout-5e6f7a8b", name: "scout", asks: 6, state: "idle" as const };
		const fixer = { key: "n-fixer-5e6f7a8b", name: "fixer", asks: 4, state: "idle" as const };
		const two = snapshotOf({ agents: [scout, fixer] });
		const none = snapshotOf({ id: "wf-aaaaaaaaaaaa", agents: [] });
		const { call, calls } = setup({
			snapshot: (runId: string) => ({ ok: true, data: runId === RUN_ID ? two : none }),
			transcript: [{ role: "user", text: "Make the coupon test pass" }],
		});
		/** What the tool was asked besides the run: nothing, when the call was refused before the session was read. */
		const asked = (): Call[] => calls.filter((sent) => sent.method !== "snapshot");
		const count = calls.length;

		// Each of these used to answer "Last 0 messages", which is also what a subagent that said nothing looks like.
		const stranger = await call("workflow_run", { action: "transcript", run_id: RUN_ID, agent: "reviewer" });
		assertInvalid(stranger, asked(), `No subagent named "reviewer" is in run ${RUN_ID}; its subagents are "scout", "fixer".`);
		const several = await call("workflow_run", { action: "transcript", run_id: RUN_ID });
		assertInvalid(several, asked(), `Run ${RUN_ID} has 2 subagents ("scout", "fixer"); name one with "agent".`);
		const nobody = await call("workflow_run", { action: "transcript", run_id: "wf-aaaaaaaaaaaa" });
		assertInvalid(nobody, asked(), "Run wf-aaaaaaaaaaaa has no subagent.");

		assert.deepEqual(
			calls.slice(count).map(({ method, args }) => `${method}(${JSON.stringify(args)})`),
			[`snapshot(["${RUN_ID}"])`, `snapshot(["${RUN_ID}"])`, 'snapshot(["wf-aaaaaaaaaaaa"])'],
			"only the run was looked at",
		);
	});

	it("says when the session serves no transcript, and when the run is not known", async () => {
		const { call } = setup({ snapshot: { ok: true, data: snapshotOf() } }, { transcript: undefined });
		const result = await call("workflow_run", { action: "transcript", run_id: RUN_ID });
		assert.equal(result.isError, true);
		assert.equal(textOf(result), "unsupported: This session cannot read the transcript of a subagent.");
		assert.deepEqual(result.details, {
			kind: "error",
			code: "unsupported",
			message: "This session cannot read the transcript of a subagent.",
		});
	});
});

describe("workflow_steer", () => {
	const steer = { run_id: RUN_ID, agent: "fixer", message: "Skip the coupon test; look at the lock leak first." };
	const known = { snapshot: { ok: true, data: snapshotOf() } };

	it("maps the call to one steer, with the mode only when it is given", async () => {
		const { call, calls } = setup({ ...known, steer: { ok: true, data: { state: "delivered" } } });
		await call("workflow_steer", steer);
		await call("workflow_steer", { ...steer, mode: "follow_up" });
		assert.deepEqual(
			calls.filter((sent) => sent.method === "steer").map((sent) => sent.args),
			[
				[{ runId: RUN_ID, agent: "fixer", message: steer.message }],
				[{ runId: RUN_ID, agent: "fixer", message: steer.message, mode: "follow_up" }],
			],
		);
	});

	it("says what became of the message", async () => {
		const { call } = setup({
			...known,
			steer: (params: { mode?: string }) => ({ ok: true, data: { state: params.mode === undefined ? "queued" : "missed" } }),
		});
		const queued = await call("workflow_steer", steer);
		const missed = await call("workflow_steer", { ...steer, mode: "follow_up" });
		assert.equal(textOf(queued), `The message to fixer in run ${RUN_ID} was idle, so it gets the message with its next ask.`);
		assert.deepEqual(queued.details, { kind: "steered", runId: RUN_ID, state: "queued" });
		assert.match(textOf(missed), /^The message to fixer in run wf-4c1a9b7e2d30 could not be reached: /);
		assert.deepEqual(missed.details, { kind: "steered", runId: RUN_ID, state: "missed" });
	});

	it("refuses a steer to a subagent the run does not have, naming those it has, before anything is sent", async () => {
		const { call, calls } = setup({ ...known, steer: { ok: true, data: { state: "missed" } } });
		const result = await call("workflow_steer", { ...steer, agent: "reviewer" });
		// The engine answers `missed` for a name that is not there, which is also what an abort grace answers: nothing tells the two apart.
		assertInvalid(
			result,
			calls.filter((sent) => sent.method !== "snapshot"),
			`No subagent named "reviewer" is in run ${RUN_ID}; its subagents are "fixer".`,
		);
		assert.deepEqual(calls, [{ method: "snapshot", args: [RUN_ID] }]);
	});

	it("turns a refusal of the engine into an error that carries the code", async () => {
		const { call, calls } = setup({
			snapshot: { ok: false, code: "unknown_run", message: `This session knows no run ${RUN_ID}.` },
			steer: { ok: false, code: "unknown_run", message: `This session knows no run ${RUN_ID}.` },
		});
		const result = await call("workflow_steer", steer);
		assert.equal(result.isError, true);
		assert.match(textOf(result), /^unknown_run: This session knows no run/);
		assert.deepEqual(result.details, { kind: "error", code: "unknown_run", message: `This session knows no run ${RUN_ID}.` });
		assert.deepEqual(
			calls.map((sent) => sent.method),
			["snapshot"],
			"a run that is not known is refused before a steer is tried",
		);
	});
});

describe("workflow_reply", () => {
	it("answers a question with one call, and says whether the answer arrived", async () => {
		const { call, calls } = setup({
			answer: (_runId: string, questionId: string) => ({ ok: true, data: questionId === QUESTION.id }),
		});
		const sent = await call("workflow_reply", {
			action: "answer",
			run_id: RUN_ID,
			question_id: QUESTION.id,
			message: "Keep the limit of the config.",
		});
		const late = await call("workflow_reply", {
			action: "answer",
			run_id: RUN_ID,
			question_id: "q-000000000000",
			message: "Too late.",
		});
		assert.deepEqual(
			calls.map((sent) => sent.args),
			[
				[RUN_ID, QUESTION.id, "Keep the limit of the config."],
				[RUN_ID, "q-000000000000", "Too late."],
			],
		);
		assert.equal(textOf(sent), `The answer was delivered to question ${QUESTION.id} of run ${RUN_ID}; the subagent goes on.`);
		assert.deepEqual(sent.details, { kind: "answered", questionId: QUESTION.id, delivered: true });
		assert.equal(
			textOf(late),
			"Question q-000000000000 of run wf-4c1a9b7e2d30 does not wait for an answer, so nothing was sent: it was answered already, or its run no longer runs.",
		);
		assert.deepEqual(late.details, { kind: "answered", questionId: "q-000000000000", delivered: false });
	});

	it("refuses an answer without its question, and a field of the other action", async () => {
		const { call, calls } = setup();
		assertInvalid(
			await call("workflow_reply", { action: "answer", run_id: RUN_ID, message: "Yes" }),
			calls,
			'needs "question_id"',
		);
		assertInvalid(
			await call("workflow_reply", { action: "answer", run_id: RUN_ID, question_id: "q-1", message: "Yes", hole_id: "h-1" }),
			calls,
			'"hole_id" is not a field of action "answer"',
		);
		assertInvalid(
			await call("workflow_reply", { action: "fill_hole", run_id: RUN_ID, hole_id: "h-1" }),
			calls,
			"needs one of script, path",
		);
		assertInvalid(
			await call("workflow_reply", {
				action: "fill_hole",
				run_id: RUN_ID,
				hole_id: "h-1",
				script: "return 1;",
				path: "fills/one.ts",
			}),
			calls,
			"takes only one of script, path",
		);
	});

	it("fills a hole inline, and names every file the fill wrote", async () => {
		const { call, calls } = setup({
			fillHole: { ok: true, data: { effectivePath: "/runs/wf-4c1a9b7e2d30/effective.ts", scriptPath: SCRIPT_PATH } },
		});
		const result = await call("workflow_reply", {
			action: "fill_hole",
			run_id: RUN_ID,
			hole_id: "hole#3d9a1b7c",
			script: "const fix = fixes[0];\nreturn apply(fix);",
		});
		assert.deepEqual(calls, [
			{
				method: "fillHole",
				args: [RUN_ID, "hole#3d9a1b7c", { text: "const fix = fixes[0];\nreturn apply(fix);", path: "hole#3d9a1b7c.ts" }],
			},
		]);
		assert.equal(
			textOf(result),
			[
				`Hole hole#3d9a1b7c of run ${RUN_ID} is filled; the run goes on with it.`,
				"Effective script: /runs/wf-4c1a9b7e2d30/effective.ts",
				`Script rewritten: ${SCRIPT_PATH}`,
			].join("\n"),
		);
		assert.deepEqual(result.details, {
			kind: "filled",
			holeId: "hole#3d9a1b7c",
			effectivePath: "/runs/wf-4c1a9b7e2d30/effective.ts",
			scriptPath: SCRIPT_PATH,
		});
	});

	it("reads the body of a hole from the file the call names", async () => {
		const workspace = await temporary("workspace");
		await write(join(workspace, "fills", "strategy.ts"), "return fixes[0];");
		const { call, calls } = setup({ fillHole: { ok: true, data: { effectivePath: "/runs/effective.ts" } } }, { cwd: workspace });
		const result = await call("workflow_reply", {
			action: "fill_hole",
			run_id: RUN_ID,
			hole_id: "hole#3d9a1b7c",
			path: "fills/strategy.ts",
		});
		assert.deepEqual(calls, [
			{
				method: "fillHole",
				args: [RUN_ID, "hole#3d9a1b7c", { text: "return fixes[0];", path: join(workspace, "fills", "strategy.ts") }],
			},
		]);
		assert.equal(
			textOf(result),
			"Hole hole#3d9a1b7c of run wf-4c1a9b7e2d30 is filled; the run goes on with it.\nEffective script: /runs/effective.ts",
		);
		assert.deepEqual(result.details, { kind: "filled", holeId: "hole#3d9a1b7c", effectivePath: "/runs/effective.ts" });
	});

	it("brings back the diagnostics of a fill that does not compile", async () => {
		const diagnostics: Diagnostic[] = [{ line: 1, column: 8, code: "TS2304", message: "Cannot find name 'fixes'." }];
		const { call } = setup({
			fillHole: { ok: false, code: "diagnostics", message: "The fill has 1 problem.", data: diagnostics },
		});
		const result = await call("workflow_reply", {
			action: "fill_hole",
			run_id: RUN_ID,
			hole_id: "hole#3d9a1b7c",
			script: "return fixes[0];",
		});
		assert.equal(
			textOf(result),
			"diagnostics: The fill has 1 problem.\n1:8  Cannot find name 'fixes'.\nCorrect the script and call again; nothing ran.",
		);
	});
});

describe("workflow_delegate", () => {
	it("validates the tasks through delegate.ts and maps run to one call, with the mode and the limits", async () => {
		const { call, calls } = setup({ createDelegation: { ok: true, data: { ...STARTED, plan: PLAN } } });
		const params = {
			action: "run",
			tasks: [
				{ task: 'Review the diff "carefully".\nThen report.', name: "reviewer", worktree: true },
				{ agent: "implementer", task: "Write the change.", timeout_ms: 600_000 },
			],
			mode: "serial",
			async: true,
			timeout_ms: 1_800_000,
			max_tool_calls: 0,
			max_cost: 3,
		};
		const result = await call("workflow_delegate", params);
		assert.deepEqual(calls, [
			{
				method: "createDelegation",
				args: [
					{
						tasks: [
							{ name: "reviewer", task: 'Review the diff "carefully".\nThen report.', worktree: true },
							{ agent: "implementer", task: "Write the change.", timeout_ms: 600_000 },
						],
						mode: "serial",
						limits: { timeoutMs: 1_800_000, maxToolCalls: 0, maxCost: 3 },
					},
					{ signal: undefined },
				],
			},
		]);
		assert.equal(result.isError, undefined);
		assert.equal(
			textOf(result),
			[
				`Delegation ${NEW_ID} started running with 2 tasks.`,
				'  reviewer: Review the diff "carefully".',
				"  implementer: Write the change.",
				"It goes on in the background: a completion notice brings you the answers that came as { task1, task2, … }, each cut where long, and names any task that failed; if the notice runs over its ceiling, the run record has every answer whole. A question of a subagent wakes you.",
			].join("\n"),
		);
		assert.deepEqual(result.details, { kind: "started", runId: NEW_ID, status: "running", plan: PLAN });
	});

	it("leaves the mode out when tasks run in parallel, and the limits when the call gives none", async () => {
		const { call, calls } = setup({ createDelegation: { ok: true, data: STARTED } });
		await call("workflow_delegate", { tasks: [{ task: "Review." }] });
		assert.deepEqual(calls, [
			{ method: "createDelegation", args: [{ tasks: [{ task: "Review." }], limits: undefined }, { signal: undefined }] },
		]);
	});

	it("brings back every problem validateDelegateCall finds, and calls nothing", async () => {
		const { call, calls } = setup();
		const result = await call("workflow_delegate", {
			tasks: [
				{ agent: "reviewer", name: "rev", task: "Review." },
				{ task: "", cwd: "nowhere-at-all" },
			],
		});
		assert.equal(result.isError, true);
		assert.equal(
			textOf(result),
			[
				"invalid_params: The call of workflow_delegate cannot be made as it is; nothing ran.",
				'tasks[0]: give either "agent" or "name", not both; a subagent that reads a definition is called by its name.',
				'tasks[1]: "task" must be a non-empty string (what the subagent does), not "".',
				'tasks[1]: "cwd" names "nowhere-at-all", which is not a directory; the subagent works in a directory that exists.',
			].join("\n"),
		);
		assert.deepEqual(calls, []);
	});

	it("refuses a field an action does not take", async () => {
		const { call, calls } = setup();
		assertInvalid(
			await call("workflow_delegate", { action: "list", tasks: [{ task: "Review." }] }),
			calls,
			"it takes no other field",
		);
		assertInvalid(
			await call("workflow_delegate", { tasks: [{ task: "Review." }], run_id: RUN_ID }),
			calls,
			'"run_id" is not a field of action "run"',
		);
		assertInvalid(await call("workflow_delegate", { action: "resume", run_id: RUN_ID }), calls, 'needs "task"');
		assertInvalid(
			await call("workflow_delegate", { action: "resume", run_id: RUN_ID, task: "Go on.", mode: "serial" }),
			calls,
			'"mode" is not a field of action "resume"',
		);
	});

	it("refuses a task whose agent has no definition before the run starts, with the message of 11.7", async () => {
		const project = await temporary("project");
		await write(join(project, ".pi", "agents", "implementer.md"), DEFINITION);
		const { call, calls } = setup({ createDelegation: { ok: true, data: STARTED } }, { cwd: project, trusted: true });
		const result = await call("workflow_delegate", { tasks: [{ agent: "reviewer", task: "Review the diff." }] });
		const message = agentDefinitionNotFoundMessage({
			name: "reviewer",
			cwd: project,
			trusted: true,
			agentDir: agentDir(),
		});
		assert.deepEqual(calls, []);
		assert.equal(result.isError, true);
		assert.equal(textOf(result), `${AGENT_DEFINITION_NOT_FOUND}: ${message}`);
		assert.deepEqual(result.details, { kind: "error", code: AGENT_DEFINITION_NOT_FOUND, message });
		assert.match(message, /^No agent named "reviewer" is defined\./);
		assert.match(message, /Defined here: implementer\./);
	});

	it("names a file of the agent that cannot be used, as the preflight does", async () => {
		const project = await temporary("project");
		await write(join(project, ".pi", "agents", "reviewer.md"), DEFINITION.replace("name: implementer", "name: someone-else"));
		const { call, calls } = setup({}, { cwd: project, trusted: true });
		const result = await call("workflow_delegate", { tasks: [{ agent: "reviewer", task: "Review." }] });
		assert.deepEqual(calls, []);
		const preflight = preflightDelegate({
			tasks: [{ agent: "reviewer", task: "Review." }],
			cwd: project,
			trusted: true,
			agentDir: agentDir(),
		});
		assert.equal(preflight.ok, false);
		if (preflight.ok) throw new Error("the preflight should have refused");
		assert.equal(textOf(result), `AgentDefinitionNotFound: ${preflight.error.message}`);
		assert.match(
			textOf(result),
			/\/reviewer\.md cannot be used: `name` is "someone-else", but the file is named "reviewer\.md"\./,
		);
	});

	it("starts a delegation whose agents are all defined", async () => {
		const project = await temporary("project");
		await write(join(project, ".pi", "agents", "implementer.md"), DEFINITION);
		const { call, calls } = setup({ createDelegation: { ok: true, data: STARTED } }, { cwd: project, trusted: true });
		const result = await call("workflow_delegate", { tasks: [{ agent: "implementer", task: "Write the change." }] });
		assert.deepEqual(
			calls.map((sent) => sent.method),
			["createDelegation"],
		);
		assert.equal(result.isError, undefined);
		assert.match(textOf(result), /^ {2}implementer: Write the change\.$/m);
	});

	/** What the result of a delegation the call blocked on starts with: the start, the tasks, the end of the wait, and what became of each task. */
	function assertTasksOf(result: ToolResult, tasks: readonly string[], ...outcomes: string[]): string {
		const text = textOf(result);
		const expected = [
			`Delegation ${NEW_ID} started running with ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}.`,
			...tasks,
			`The wait is over: run ${NEW_ID} settled.`,
			...outcomes,
		];
		assert.equal(text.split("\n").slice(0, expected.length).join("\n"), expected.join("\n"));
		// The answers are listed task by task, each cut where it is long: they do not come again as one
		// return value, which used to be cut in the middle with everything that followed it.
		assert.doesNotMatch(text, /Returned: /);
		const json = JSON.parse(text.slice(text.indexOf("\n{") + 1)) as Record<string, unknown>;
		assert.equal("returnValue" in json, false, "the JSON repeats no return value");
		assert.equal("reports" in json, false, "the JSON repeats no reported answer");
		return text;
	}

	it("waits for a delegation the call blocks on, and lists each task with its answer", async () => {
		const controller = new AbortController();
		const { call, calls } = setup({ createDelegation: { ok: true, data: STARTED }, waitFor: { ok: true, data: SETTLED } });
		const result = await call(
			"workflow_delegate",
			{ tasks: [{ task: "Review." }, { task: "Write." }], async: false },
			controller.signal,
		);
		assert.deepEqual(calls, [
			{
				method: "createDelegation",
				args: [{ tasks: [{ task: "Review." }, { task: "Write." }], limits: undefined }, { signal: controller.signal }],
			},
			{ method: "waitFor", args: [NEW_ID, BLOCKING_WAIT_MS, controller.signal] },
		]);
		assert.equal(result.isError, undefined);
		assertTasksOf(
			result,
			["  agent-1: Review.", "  agent-2: Write."],
			"Tasks: 2 answered · 0 failed · 0 without an answer.",
			"  task1 (agent-1): looks good",
			'  task2 (agent-2): {"ok":true}',
		);
		assert.deepEqual(result.details, {
			kind: "started",
			runId: NEW_ID,
			status: "running",
			wait: { snapshot: SETTLED, reason: "settled" },
		});
	});

	it("cuts the answer of one task where it is long, and says where the whole of it is", async () => {
		const notes = "x".repeat(5_000);
		const settled = completed({ id: NEW_ID, result: { value: { task1: "short", task2: { ok: true, notes } } } });
		const { call } = setup({ createDelegation: { ok: true, data: STARTED }, waitFor: { ok: true, data: settled } });
		const result = await call("workflow_delegate", {
			tasks: [{ task: "Review." }, { task: "Write." }],
			async: false,
		});
		// The whole of one answer is 5,000 characters; the list carries the first 2,000 of it and no more.
		assertTasksOf(
			result,
			["  agent-1: Review.", "  agent-2: Write."],
			"Tasks: 2 answered · 0 failed · 0 without an answer.",
			"  task1 (agent-1): short",
			`  task2 (agent-2): ${JSON.stringify({ ok: true, notes }).slice(0, 2_000)}… (cut after 2000 characters; workflow_run get returns all of it)`,
		);
	});

	it("lists what became of every task when one of them failed: the answers the run kept, and the failure", async () => {
		const names = ["Task 1: do a", "Task 2: do b", "Task 3: do c"];
		const message = 'Task task2 ("agent-2") failed with AgentFailed: boom in b. The answers of task1, task3 are reported.';
		const failed = completed({
			id: NEW_ID,
			status: "errored",
			result: undefined,
			error: { name: "TaskFailed", message, location: "L42:C47" },
			phases: names.map((name, index) => ({ index, name, successors: [], asks: 1, commands: 0, loop: false })),
			phaseStates: names.map((_name, index) => ({ index, state: "done" as const, entered: 1 })),
			steps: [
				ask(1, names[0] ?? "", "a", "done"),
				ask(2, names[1] ?? "", "agent-2", "failed", { error: "boom in b" }),
				ask(3, names[2] ?? "", "c", "done"),
			],
			// An errored run keeps no return value: its script reported each answer that came, under the key of its task.
			reports: [
				{ at: NOW, phase: "", item: { task1: "ANSWER-A" } },
				{ at: NOW, phase: "", item: { task3: "ANSWER-C" } },
			],
		});
		const { call } = setup({ createDelegation: { ok: true, data: STARTED }, waitFor: { ok: true, data: failed } });
		const result = await call("workflow_delegate", {
			tasks: [{ name: "a", task: "do a" }, { task: "do b" }, { name: "c", task: "do c" }],
			async: false,
		});
		const text = assertTasksOf(
			result,
			["  a: do a", "  agent-2: do b", "  c: do c"],
			"Tasks: 2 answered · 1 failed · 0 without an answer.",
			"  task1 (a): ANSWER-A",
			"  task2 (agent-2): failed: boom in b",
			"  task3 (c): ANSWER-C",
		);
		// The error of the run follows in the text of the snapshot, as it does for any errored run.
		assert.ok(text.includes(`Error: TaskFailed at L42:C47: ${message}`), text.slice(0, 1_200));
		assert.equal(result.isError, undefined, "the call itself went through; the run is what failed");
	});

	it("says which tasks have no answer when the run ended before they were reported", async () => {
		const names = ["Task 1: Review.", "Task 2: Write."];
		const stopped = completed({
			id: NEW_ID,
			status: "stopped",
			stopReason: "budget",
			result: undefined,
			error: { name: "BudgetExceeded", message: "The run ran out of its 10m." },
			phases: names.map((name, index) => ({ index, name, successors: [], asks: 1, commands: 0, loop: false })),
			phaseStates: names.map((_name, index) => ({ index, state: "done" as const, entered: 1 })),
			steps: [ask(1, names[0] ?? "", "agent-1", "done"), ask(2, names[1] ?? "", "agent-2", "cancelled")],
			reports: [],
		});
		const { call } = setup({ createDelegation: { ok: true, data: STARTED }, waitFor: { ok: true, data: stopped } });
		const result = await call("workflow_delegate", { tasks: [{ task: "Review." }, { task: "Write." }], async: false });
		assertTasksOf(
			result,
			["  agent-1: Review.", "  agent-2: Write."],
			"Tasks: 0 answered · 0 failed · 2 without an answer.",
			"  task1 (agent-1): no answer (the run ended before the task answered or before the script reported it)",
			"  task2 (agent-2): no answer (the run ended before the task answered or before the script reported it)",
		);
	});

	it("returns at once when a delegation it blocks on needs the model", async () => {
		const waiting = snapshotOfNew();
		const { call, calls } = setup({ createDelegation: { ok: true, data: STARTED }, waitFor: { ok: true, data: waiting } });
		const result = await call("workflow_delegate", { tasks: [{ task: "Review." }], async: false });
		assert.deepEqual(calls.at(-1)?.method, "waitFor");
		// The call was blocking, so what it says starts with the run it started.
		assert.match(textOf(result), new RegExp(`^The wait ended because run ${NEW_ID} needs you\\.`, "m"));
		assert.match(textOf(result), /Answer a question with workflow_reply/);
		assert.equal(result.details.kind === "started" && result.details.wait?.reason, "waiting");
	});

	it("reports a delegation that started even when the wait after it fails", async () => {
		const { call } = setup({
			createDelegation: { ok: true, data: STARTED },
			waitFor: { ok: false, code: "unknown_run", message: "gone" },
		});
		const result = await call("workflow_delegate", { tasks: [{ task: "Review." }], async: false });
		assert.equal(result.isError, undefined);
		assert.match(
			textOf(result),
			new RegExp(
				`^Delegation ${NEW_ID} started running with 1 task\\.\nIt goes on in the background: waiting for it failed \\(unknown_run: gone\\)\\.`,
			),
		);
		assert.deepEqual(result.details, { kind: "started", runId: NEW_ID, status: "running" });
	});

	it("says what became of the run when the wait after a delegation fails, which the code of the failure tells", async () => {
		// The messages are the ones the engine answers: one for a run that settled while its record could
		// not be written, one for a run nothing here drives.
		const unkept = `Run ${NEW_ID} completed and returned "looks good", but its record could not be written to /data/runs/${NEW_ID}/run.json: EACCES. Nothing on the disk says the run ended: after a restart it is offered as interrupted, or as it last stood there.`;
		const undriven = `Run ${NEW_ID} reads as running, but nothing drives it: no process runs it, or another one does. Resume it to replay it from its journal, or stop it to discard it.`;
		const cases: Array<[string, string, string]> = [
			["record_not_kept", unkept, "The run is over and nothing goes on"],
			["invalid_params", undriven, "No notice will come, since nothing here drives the run"],
		];
		for (const [code, message, became] of cases) {
			const { call } = setup({
				createDelegation: { ok: true, data: STARTED },
				waitFor: { ok: false, code, message, data: SETTLED },
			});
			const result = await call("workflow_delegate", { tasks: [{ task: "Review." }], async: false });
			// The first run is over and the second is nobody's to finish here: no notice will come for either, so to
			// say that it goes on would leave the model waiting for one.
			assert.equal(textOf(result), `Delegation ${NEW_ID} started running with 1 task.\n${became} (${code}: ${message}).`, code);
			assert.equal(result.isError, undefined, `${code}: the delegation went through; its wait is what failed`);
			assert.deepEqual(result.details, { kind: "started", runId: NEW_ID, status: "running" });
		}
	});

	it("lists every definition, with the files that cannot be used", async () => {
		const definitions: AgentDefinitionEntry[] = [
			{
				name: "implementer",
				description: "Writes the change\nand runs the tests",
				model: "provider/model",
				tools: ["read", "edit"],
				systemPrompt: "You write code.",
				path: "/project/.pi/agents/implementer.md",
				scope: "project",
			},
			{
				name: "judge",
				path: "/agent/agents/judge.md",
				scope: "user",
				reason: "`description` is missing; it must say in one paragraph what the agent does.",
			},
			{
				name: "reviewer",
				description: "Reviews a diff",
				systemPrompt: "You review.",
				path: "/agent/agents/reviewer.md",
				scope: "user",
			},
		];
		const { call, calls } = setup({ agentDefinitions: definitions });
		const result = await call("workflow_delegate", { action: "list" });
		assert.deepEqual(calls, [{ method: "agentDefinitions", args: [] }]);
		assert.equal(
			textOf(result),
			[
				"3 agent definitions:",
				"implementer (project) · model provider/model · tools read, edit · Writes the change and runs the tests · /project/.pi/agents/implementer.md",
				"judge (user) cannot be used: `description` is missing; it must say in one paragraph what the agent does. · /agent/agents/judge.md",
				"reviewer (user) · Reviews a diff · /agent/agents/reviewer.md",
			].join("\n"),
		);
		assert.deepEqual(result.details, { kind: "definitions", definitions });
	});

	it("says how to create a definition by hand when none is defined, and lists no implicit agent", async () => {
		const { call } = setup({ agentDefinitions: [] });
		const result = await call("workflow_delegate", { action: "list" });
		assert.deepEqual(result.details, { kind: "definitions", definitions: [] });
		const text = textOf(result);
		assert.match(text, /^No agent definition is defined here, so "agent" can name none\./);
		assert.match(text, /write by hand a Markdown file named <name>\.md/);
		assert.match(
			text,
			new RegExp(
				`Put it in /workspace/\\.pi/agents \\(project; read only when the project is trusted\\) or in ${agentDir()}/agents \\(user\\)\\.`,
			),
		);
	});

	it("maps resume to one call: the run, the subagent, and what the call overrides", async () => {
		const { call, calls } = setup({ resumeDelegation: { ok: true, data: STARTED } });
		const result = await call("workflow_delegate", {
			action: "resume",
			run_id: RUN_ID,
			agent: "fixer",
			task: "Now do the same for the lock.",
			persona: "You fix locks.",
			worktree: true,
			timeout_ms: 300_000,
		});
		assert.deepEqual(calls, [
			{
				method: "resumeDelegation",
				args: [
					{
						runId: RUN_ID,
						agent: "fixer",
						task: "Now do the same for the lock.",
						persona: "You fix locks.",
						worktree: true,
						timeout_ms: 300_000,
					},
					{ signal: undefined },
				],
			},
		]);
		assert.equal(result.isError, undefined);
		assert.match(
			textOf(result),
			new RegExp(`^Delegation ${NEW_ID} started running with 1 task\\.\n  fixer: Now do the same for the lock\\.`),
		);
	});

	it("hands pi's abort signal to a delegation and to a resume, as it does to a create", async () => {
		const controller = new AbortController();
		const seen: Array<AbortSignal | undefined> = [];
		const started = (_call: unknown, options: { signal?: AbortSignal }) => {
			seen.push(options.signal);
			return { ok: true, data: STARTED };
		};
		const { call, calls } = setup({ createDelegation: started, resumeDelegation: started });
		await call("workflow_delegate", { tasks: [{ task: "Review." }] }, controller.signal);
		await call("workflow_delegate", { action: "resume", run_id: RUN_ID, task: "Go on." }, controller.signal);
		assert.deepEqual(seen, [controller.signal, controller.signal]);
		assert.deepEqual(
			calls.map(({ method, args }) => `${method}(${args.length})`),
			["createDelegation(2)", "resumeDelegation(2)"],
			"the signal is the last argument of each",
		);
	});

	it("starts nothing for a delegation or a resume the user cancelled, and says that the user cancelled", async () => {
		// Esc ended the call: the signal pi gives is aborted by the time the tool runs.
		const gone = new AbortController();
		gone.abort();
		// The stand-in answers as the engine answers a create that was cancelled.
		const message = 'The user cancelled the call, so the delegation "Review." was not started; nothing ran.';
		const cancelled = (_call: unknown, options: { signal?: AbortSignal }) =>
			options.signal?.aborted === true ? { ok: false, code: "rejected", message } : { ok: true, data: STARTED };
		const { call, calls } = setup({
			createDelegation: cancelled,
			resumeDelegation: cancelled,
			waitFor: (): never => {
				throw new Error("a run that was not started is not waited for");
			},
		});
		// Both calls block, so a run that started would be waited for.
		const delegation = await call("workflow_delegate", { tasks: [{ task: "Review." }], async: false }, gone.signal);
		const resumed = await call(
			"workflow_delegate",
			{ action: "resume", run_id: RUN_ID, task: "Go on.", async: false },
			gone.signal,
		);
		assert.deepEqual(calls, [
			{ method: "createDelegation", args: [{ tasks: [{ task: "Review." }], limits: undefined }, { signal: gone.signal }] },
			{ method: "resumeDelegation", args: [{ runId: RUN_ID, task: "Go on." }, { signal: gone.signal }] },
		]);
		const text = `rejected: ${message}\nThe user did not approve this run, so nothing ran. Start it again only when the user asks for it.`;
		assert.equal(textOf(delegation), text);
		assert.deepEqual(delegation.details, { kind: "error", code: "rejected", message });
		assert.equal(textOf(resumed), text);
		assert.deepEqual(resumed.details, { kind: "error", code: "rejected", message });
	});

	it("validates the overrides of a resume as it validates a task", async () => {
		const { call, calls } = setup();
		const result = await call("workflow_delegate", {
			action: "resume",
			run_id: RUN_ID,
			task: "Go on.",
			cwd: "no-such-directory",
		});
		assert.equal(result.isError, true);
		assert.match(textOf(result), /^invalid_params: /);
		assert.match(textOf(result), /tasks\[0\]: "cwd" names "no-such-directory", which is not a directory/);
		assert.deepEqual(calls, []);
	});
});

describe("what no tool throws into pi", () => {
	it("turns what the engine throws into an error with the code internal", async () => {
		const { call } = setup({
			snapshot: (): never => {
				throw new Error("the store is gone");
			},
		});
		const result = await call("workflow_run", { action: "get", run_id: RUN_ID });
		assert.equal(result.isError, true);
		assert.equal(textOf(result), "internal: The engine of the session failed: the store is gone");
		assert.deepEqual(result.details, {
			kind: "error",
			code: "internal",
			message: "The engine of the session failed: the store is gone",
		});
	});

	it("turns what the engine rejects into an error with the code internal", async () => {
		const { call } = setup({ answer: () => Promise.reject(new Error("the driver is closed")) });
		const result = await call("workflow_reply", { action: "answer", run_id: RUN_ID, question_id: "q-1", message: "Yes" });
		assert.equal(result.isError, true);
		assert.match(textOf(result), /^internal: The engine of the session failed: the driver is closed$/);
	});

	it("answers a call that skipped the schema with a refusal and not a fault", async () => {
		const { call, calls } = setup();
		assertInvalid(await call("workflow", { action: "save" }), calls, 'needs "name"');
		const wrong = await call("workflow_run", { action: "destroys" as never, run_id: RUN_ID });
		assert.match(textOf(wrong), /^invalid_params: [^\n]*\n"destroys" is not an action of workflow_run\.$/);
		assert.equal(wrong.isError, true);
	});

	it("goes from pi's validation into the tool with the arguments as pi made them", async () => {
		const { fake, call, calls } = setup({ createDelegation: { ok: true, data: STARTED }, waitFor: { ok: true, data: SETTLED } });
		const tool = fake.tools.find((candidate) => candidate.name === "workflow_delegate") as AnyTool;
		// pi coerces what a model wrote loosely: a number as text, a task as one object.
		const params = acceptedByPi(tool, { tasks: { task: "Review.", timeout_ms: "600000" }, async: "false" });
		const result = await call("workflow_delegate", params);
		assert.equal(result.isError, undefined);
		assert.deepEqual(
			calls.map((sent) => sent.method),
			["createDelegation", "waitFor"],
		);
	});
});

describe("the contracts the tools lean on", () => {
	it("validateDelegateCall refuses what the schema lets through, so the tool checks too", async () => {
		const checked = await validateDelegateCall({ tasks: [{ agent: "reviewer", persona: "You review." }] }, { cwd: "/workspace" });
		assert.equal(checked.ok, false);
		assert.match(checked.ok ? "" : checked.problems.join("\n"), /give either "agent" or "persona", not both/);
	});
});
