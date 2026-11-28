import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { compileScript } from "../compiler/index.ts";
import type { CompiledScript, Diagnostic } from "../compiler/types.ts";
import {
	AGENT_DEFINITION_NOT_FOUND,
	agentDefinitionNotFoundMessage,
	DEFAULT_PERSONA,
	type DelegateResumeCall,
	type DelegateTask,
	type KeptAgentSettings,
	mapResume,
	preflightDelegate,
	type ResumeMapping,
	synthesizeDelegateScript,
	validateDelegateCall,
} from "../delegate.ts";
import { runSnapshot } from "../tui/view.ts";
import type { AgentRecord, RunRecord, UsageTotals } from "../types.ts";
import { startRun, stopEverything } from "./fixtures/driver-harness.ts";
import { engineOf, makeWorld, type World } from "./index-fixture.ts";

/** The environment variable pi reads its agent directory from. */
const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

/** The frontmatter of a definition that can be used. */
const DEFINITION = "version: 1\nname: reviewer\ndescription: Reviews a diff for defects";

/** A task that holds everything that could end a literal or start an expression in a script. */
const HOSTILE = [
	"Fix the \"double\" and the 'single' quotes, then the `backtick`.",
	`A placeholder \${braces} and a lone brace { and } and a backslash \\ and a tab \t.`,
	"A line that ends with a backslash \\",
	"\u2028 and \u2029 inside a line",
	"and a comment end */ and </script> and a slash /",
].join("\n");

/** The first line of `HOSTILE`, which is what its task is named by. */
const HOSTILE_FIRST_LINE = "Fix the \"double\" and the 'single' quotes, then the `backtick`.";

/** The schema of a structured answer, inside the subset a typed answer supports. */
const OUTPUT_SCHEMA = {
	type: "object",
	properties: {
		ok: { type: "boolean", description: "Whether the change is safe to merge." },
		blocker: { type: ["string", "null"], description: "What must change first." },
	},
	required: ["ok"],
	additionalProperties: false,
};

const NO_USAGE: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

/** Builds an async function from the body it is given, which is how the sandbox runs a script. */
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const directories: string[] = [];
const worlds: World[] = [];
const savedAgentDir = process.env[AGENT_DIR_VARIABLE];

after(async () => {
	restoreAgentDir();
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
	for (const made of worlds.splice(0)) await made.cleanup();
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-delegate-"));
	directories.push(dir);
	return dir;
}

/** Points pi's agent directory at an empty temporary directory, so no definition of the user is read. */
async function withAgentDir(): Promise<string> {
	const agentDir = join(await temporary(), "agent");
	process.env[AGENT_DIR_VARIABLE] = agentDir;
	return agentDir;
}

function restoreAgentDir(): void {
	if (savedAgentDir === undefined) delete process.env[AGENT_DIR_VARIABLE];
	else process.env[AGENT_DIR_VARIABLE] = savedAgentDir;
}

/** The text of a definition file. */
function definition(frontmatter: string): string {
	return `---\n${frontmatter}\n---\n\nYou review diffs and report only defects.\n`;
}

/** Writes a text to a path, creating the directories on the way. */
async function write(path: string, text: string): Promise<string> {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, text, "utf8");
	return path;
}

/** Compiles a script that must pass; otherwise the assertion names the diagnostics. */
async function compiled(text: string): Promise<CompiledScript> {
	const result = await compileScript({ text, path: "/virtual/delegate.ts" }, "run");
	assert.ok(result.ok, `the script did not compile: ${JSON.stringify(result.ok ? undefined : result.diagnostics)}`);
	return result.script;
}

/** One ask the stand-in for `agent` received: what the compiled ask passes, but its site. */
interface Ask {
	name: string;
	persona: unknown;
	instructions: string;
	/** The phase the compiler wrote into the ask: that of the marker that owns its call site. */
	phase: string;
}

/** What the stand-in for `agent` gives back: an `ask` that takes what the compiled ask passes. */
interface StandInAgent {
	ask: (instructions: string, schemaRef: string, phase: string, site: string) => Promise<unknown>;
}

/**
 * Starts the body the compiler emitted behind a stand-in for the facade. Each stand-in takes what the
 * compiler writes into a call: a marker its name and its site, an `agent` its name, its persona, and
 * its site, an ask its instructions, its schema reference, its phase, and its site, and a report its
 * item, its tag, its phase, and its site. A marker is recorded, every ask goes to `answer`, which
 * decides what the subagent answers and when, and a report is kept with the phase it was made in.
 * The arrays are live, so a test can see what started before `done` settles.
 *
 * The stand-in holds no variable for the phase, as the prelude holds none: the compiler writes the
 * phase of a call site into the call itself, and a function of the script that makes a request takes
 * the phase of its caller as a parameter. A body that read the phase from anywhere else would not
 * run here.
 */
function start(
	script: CompiledScript,
	answer: (ask: Ask) => Promise<unknown>,
): { done: Promise<unknown>; phases: string[]; asks: Ask[]; reports: unknown[]; reportPhases: string[] } {
	const phases: string[] = [];
	const asks: Ask[] = [];
	const reports: unknown[] = [];
	const reportPhases: string[] = [];
	const agent = (name: string, persona: unknown, _site: string): StandInAgent => ({
		ask: (instructions: string, _schemaRef: string, phase: string, _site: string): Promise<unknown> => {
			const received: Ask = { name, persona, instructions, phase };
			asks.push(received);
			return answer(received);
		},
	});
	const body = new AsyncFunction("agent", "phase", "report", script.js);
	return {
		done: body(
			agent,
			(name: string, _site: string) => phases.push(name),
			(item: unknown, _tag: unknown, phase: string, _site: string) => {
				reports.push(item);
				reportPhases.push(phase);
			},
		),
		phases,
		asks,
		reports,
		reportPhases,
	};
}

/** Lets what started run until it has nothing to do. */
function tick(): Promise<void> {
	return new Promise<void>((resolve) => setImmediate(resolve));
}

/** An error as the sandbox hands the script the failure of an ask: an `Error` whose `code` is the code of the failure. */
function askFailure(code: string, message: string): Error {
	return Object.assign(new Error(message), { name: code, code });
}

/** A run record with the agents given; every other field is what a settled delegation has. */
function runOf(agents: AgentRecord[], extra: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id: "wf-0123456789ab",
		name: "Fix checkout",
		status: "completed",
		createdAt: "2026-11-24T00:00:00.000Z",
		cwd: "/workspace",
		sessionId: "session-1",
		ownerPid: 1,
		scriptPath: "/runs/wf-0123456789ab/effective.ts",
		originalPath: "/runs/wf-0123456789ab/original.ts",
		effectivePath: "/runs/wf-0123456789ab/effective.ts",
		scriptHash: "hash",
		source: { kind: "delegate" },
		options: { maxConcurrency: 8, mcp: false },
		limits: {},
		worktreeAgents: [],
		spawns: agents.length,
		pausedMs: 0,
		phases: [],
		phaseStates: [],
		steps: [],
		agents,
		logs: [],
		reports: [],
		artifacts: [],
		holes: [],
		questions: [],
		usage: NO_USAGE,
		notified: [],
		...extra,
	};
}

/** A subagent of a run that asks nothing more. */
function agentOf(fields: Pick<AgentRecord, "name"> & Partial<AgentRecord>): AgentRecord {
	return { key: `n-${fields.name}-00000000`, asks: 1, state: "idle", ...fields };
}

describe("synthesizeDelegateScript", () => {
	it("writes one phase and one agent call for a single task, and the script compiles", async () => {
		const text = await synthesizeDelegateScript({
			tasks: [{ agent: "reviewer", task: "Review the diff of src/checkout.ts and report defects." }],
		});

		assert.equal(
			text,
			[
				'phase("Task 1: Review the diff of src/checkout.ts and report defects.");',
				'const task1 = agent("reviewer");',
				'const answer1 = await task1.ask("Review the diff of src/checkout.ts and report defects.");',
				"return { task1: answer1 };",
				"",
			].join("\n"),
		);

		const script = await compiled(text);
		assert.deepEqual(script.phases, [
			{
				name: "Task 1: Review the diff of src/checkout.ts and report defects.",
				index: 0,
				successors: [],
				asks: 1,
				commands: 0,
				loop: false,
			},
		]);
		assert.equal(script.askCount, 1);
		assert.deepEqual(script.agentNames, ["reviewer"]);
		assert.deepEqual(
			script.agentRefs.map((reference) => reference.name),
			["reviewer"],
		);
	});

	it("carries what a task says into the persona of its agent", async () => {
		const text = await synthesizeDelegateScript({
			tasks: [
				{
					name: "writer",
					task: "Update the changelog.",
					persona: "You write changelogs.",
					mcp: true,
					worktree: true,
					cwd: "packages/app",
					timeout_ms: 600000,
					output: "reports/summary.md",
				},
			],
		});

		assert.equal(
			text,
			[
				'phase("Task 1: Update the changelog.");',
				'const task1 = agent("writer", { system: "You write changelogs.", mcp: true, worktree: true, cwd: "packages/app", timeoutMs: 600000, outputPath: "reports/summary.md" });',
				'const answer1 = await task1.ask("Update the changelog.");',
				"return { task1: answer1 };",
				"",
			].join("\n"),
		);

		const script = await compiled(text);
		assert.deepEqual(script.agentRefs, []);
	});

	it("carries where a task starts and the name it is shown by into the persona of its agent", async () => {
		const text = await synthesizeDelegateScript({
			tasks: [{ name: "reader", task: "Review the diff.", context: "fork", label: "Diff reader" }],
		});

		assert.ok(
			text.includes(`agent("reader", { system: ${JSON.stringify(DEFAULT_PERSONA)}, context: "fork", label: "Diff reader" })`),
			text,
		);
		// A task that says where it starts says so even when it starts fresh: it overrides its definition.
		const fresh = await synthesizeDelegateScript({ tasks: [{ name: "reader", task: "Review.", context: "fresh" }] });
		assert.ok(fresh.includes(`context: "fresh"`), fresh);
	});

	it("gives a task that names no definition a role of its own, and writes nothing for what a task leaves out", async () => {
		const text = await synthesizeDelegateScript({ tasks: [{ task: "Look around.", mcp: false, worktree: false }] });

		assert.ok(text.includes(`const task1 = agent("agent-1", { system: ${JSON.stringify(DEFAULT_PERSONA)} });`), text);
		assert.ok(!text.includes("mcp"), text);
	});

	it("calls a subagent by its name, else by the agent it reads, else agent-<n>", async () => {
		const script = await compiled(
			await synthesizeDelegateScript({
				tasks: [{ task: "First." }, { name: "second", task: "Second." }, { agent: "third", task: "Third." }],
			}),
		);

		assert.deepEqual(script.agentNames, ["agent-1", "second", "third"]);
		assert.deepEqual(
			script.agentRefs,
			[{ name: "third", line: script.agentRefs[0]?.line, column: script.agentRefs[0]?.column }],
			"only the task that names a definition reads one; the other two carry a system prompt",
		);
	});

	it("writes a typed ask behind an interface for each output_schema", async () => {
		const text = await synthesizeDelegateScript({
			tasks: [
				{ task: "Review.", output_schema: OUTPUT_SCHEMA },
				{ task: "Again.", output_schema: OUTPUT_SCHEMA },
			],
		});

		assert.ok(
			text.includes(
				[
					"interface Task1Output {",
					"\t/** Whether the change is safe to merge. */",
					"\tok: boolean;",
					"\t/** What must change first. */",
					"\tblocker?: string | null;",
					"}",
				].join("\n"),
			),
			text,
		);
		assert.ok(text.includes("task1.ask<Task1Output>("), text);
		assert.ok(text.includes("task2.ask<Task2Output>("), text);

		const script = await compiled(text);
		assert.deepEqual(Object.keys(script.schemas), ["0", "1"]);
		const first = script.schemas["0"] as { properties: Record<string, { type?: string; description?: string }> };
		assert.equal(first.properties.ok?.description, "Whether the change is safe to merge.");
		assert.equal(first.properties.ok?.type, "boolean");
	});

	it("throws when the output_schema of a task cannot become a type", async () => {
		const schema = { type: "object", properties: { note: { type: "string", pattern: "^[a-z]+$" } }, required: ["note"] };

		await assert.rejects(
			() => synthesizeDelegateScript({ tasks: [{ task: "Review.", output_schema: schema }] }),
			/tasks\[0\]: "output_schema" cannot become the type of an answer: .*"pattern".*is not supported/,
		);
		await assert.rejects(() => synthesizeDelegateScript({ tasks: [] }), /at least one task/);
	});

	it("keeps quotes, backticks, placeholders, backslashes, and line breaks of a task as data", async () => {
		const text = await synthesizeDelegateScript({ tasks: [{ task: HOSTILE }] });

		// The task never breaks a line of the script: it is its four statements and the final line break.
		const lines = text.split("\n");
		assert.equal(lines.length, 5, text);
		assert.equal(lines[0], `phase(${JSON.stringify(`Task 1: ${HOSTILE_FIRST_LINE}`)});`);

		const script = await compiled(text);
		const running = start(script, async (ask) => ask.instructions);

		assert.deepEqual(await running.done, { task1: HOSTILE });
		assert.deepEqual(running.phases, [`Task 1: ${HOSTILE_FIRST_LINE}`]);
		assert.deepEqual(
			running.asks.map((ask) => ask.instructions),
			[HOSTILE],
		);
	});

	it("starts every task of a parallel delegation before it waits for one, and returns the answers as one object", async () => {
		const text = await synthesizeDelegateScript({ tasks: [{ task: "One." }, { task: "Two." }, { task: "Three." }] });
		const script = await compiled(text);
		// Each task awaits its ask inside its block, as the script of a single task does: the phase of a call is the
		// compiler's to write, so nothing in the text stands in for it.
		assert.deepEqual(
			text.split("\n").filter((line) => line.includes(".ask(")),
			['\t\treturn await task1.ask("One.");', '\t\treturn await task2.ask("Two.");', '\t\treturn await task3.ask("Three.");'],
		);

		// No phase of a parallel delegation leads into another: they are entered from the same point.
		assert.deepEqual(
			script.phases.map((phase) => [phase.name, phase.successors, phase.asks]),
			[
				["Task 1: One.", [], 1],
				["Task 2: Two.", [], 1],
				["Task 3: Three.", [], 1],
			],
		);
		assert.equal(script.askCount, 3);

		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const running = start(script, async (ask) => {
			await gate;
			return `${ask.name} answered`;
		});
		// Nothing is answered while the gate is shut, so every task that started did so on its own.
		await tick();
		assert.deepEqual(
			running.asks.map((ask) => ask.name),
			["agent-1", "agent-2", "agent-3"],
		);
		release();

		assert.deepEqual(await running.done, { task1: "agent-1 answered", task2: "agent-2 answered", task3: "agent-3 answered" });
		assert.deepEqual(running.phases, ["Task 1: One.", "Task 2: Two.", "Task 3: Three."]);
		// Each ask carries the phase of its own task: the compiler wrote it into the call, wherever the task is awaited.
		assert.deepEqual(
			running.asks.map((ask) => ask.phase),
			["Task 1: One.", "Task 2: Two.", "Task 3: Three."],
		);
	});

	it("lets a parallel delegation outlive a task that fails: the others answer, their answers are kept, and the error names the task", async () => {
		const script = await compiled(
			await synthesizeDelegateScript({ tasks: [{ task: "One." }, { name: "second", task: "Two." }, { task: "Three." }] }),
		);
		// Whichever task ends last ends its block last. The reports of `fail` are made after that, in no task's phase.
		for (const last of ["agent-1", "agent-3"]) {
			let release: () => void = () => undefined;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const running = start(script, async (ask) => {
				if (ask.name === "second") throw askFailure("AgentFailed", "boom in second");
				// The other task answers at once, so this one ends last.
				if (ask.name === last) await gate;
				return `${ask.name} answered`;
			});
			// Nothing is reported while the gate is shut: the answers are kept until every task ended.
			await tick();
			assert.deepEqual(running.reports, [], last);
			release();

			await assert.rejects(running.done, (error: unknown) => {
				assert.ok(error instanceof Error, "the run fails with the error the script throws");
				assert.equal(error.name, "TaskFailed");
				assert.equal(
					error.message,
					'Task task2 ("second") failed with AgentFailed: boom in second. The answers of task1, task3 are reported.',
				);
				return true;
			});
			// The failure of one task ends nothing the others were doing.
			assert.deepEqual(
				running.asks.map((ask) => ask.name),
				["agent-1", "second", "agent-3"],
				last,
			);
			// An errored run keeps no return value, so each answer that came is reported under its key, in no task's phase.
			assert.deepEqual(running.reports, [{ task1: "agent-1 answered" }, { task3: "agent-3 answered" }], last);
			assert.deepEqual(running.reportPhases, ["", ""], last);
		}
	});

	it("names every task that failed, and reports nothing when none answered", async () => {
		const script = await compiled(await synthesizeDelegateScript({ tasks: [{ task: "One." }, { task: "Two." }] }));
		const running = start(script, async (ask) => {
			throw askFailure(ask.name === "agent-1" ? "AgentFailed" : "BudgetExceeded", `boom in ${ask.name}`);
		});

		await assert.rejects(running.done, (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(
				error.message,
				'2 of 2 tasks failed: task1 ("agent-1") with AgentFailed: boom in agent-1; task2 ("agent-2") with BudgetExceeded: boom in agent-2.',
			);
			return true;
		});
		assert.deepEqual(running.reports, []);
	});

	it("stops a serial delegation where a task fails, keeps the answers before it, and says which tasks never ran", async () => {
		const script = await compiled(
			await synthesizeDelegateScript({ mode: "serial", tasks: [{ task: "One." }, { task: "Two." }, { task: "Three." }] }),
		);
		const running = start(script, async (ask) => {
			if (ask.name === "agent-2") throw askFailure("AgentFailed", "boom in two");
			return `${ask.name} answered`;
		});

		await assert.rejects(running.done, (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(
				error.message,
				'Task task2 ("agent-2") failed with AgentFailed: boom in two. 1 task after it did not run. The answer of task1 is reported.',
			);
			return true;
		});
		// A serial task is handed the answer of the one before it, so nothing runs after a failure.
		assert.deepEqual(
			running.asks.map((ask) => ask.name),
			["agent-1", "agent-2"],
		);
		assert.deepEqual(running.reports, [{ task1: "agent-1 answered" }]);
	});

	it("asks the tasks of a serial delegation one after the other and hands each the answer before it", async () => {
		const script = await compiled(
			await synthesizeDelegateScript({
				mode: "serial",
				tasks: [
					{ agent: "scout", task: "Find the failing tests." },
					{ name: "fixer", task: "Fix what the review found." },
				],
			}),
		);

		assert.deepEqual(
			script.phases.map((phase) => [phase.name, phase.successors]),
			[
				["Task 1: Find the failing tests.", [1]],
				["Task 2: Fix what the review found.", []],
			],
		);

		const order: string[] = [];
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const running = start(script, async (ask) => {
			order.push(`start ${ask.name}`);
			if (ask.name === "scout") {
				await gate;
				return "checkout.spec.ts fails on line 12";
			}
			return ask.instructions;
		});
		// The first task waits at the gate, so the second one has not started yet.
		await tick();
		assert.deepEqual(order, ["start scout"]);
		release();

		assert.deepEqual(await running.done, {
			task1: "checkout.spec.ts fails on line 12",
			task2:
				'Fix what the review found.\n\nThe answer of the previous task, "Task 1: Find the failing tests.":\n\ncheckout.spec.ts fails on line 12',
		});
		assert.deepEqual(order, ["start scout", "start fixer"]);
		assert.deepEqual(running.phases, ["Task 1: Find the failing tests.", "Task 2: Fix what the review found."]);
	});

	it("hands a serial task the JSON of a structured answer before it", async () => {
		const script = await compiled(
			await synthesizeDelegateScript({
				mode: "serial",
				tasks: [{ task: "Judge it.", output_schema: OUTPUT_SCHEMA }, { task: "Act on the verdict." }],
			}),
		);

		const running = start(script, async (ask) =>
			ask.name === "agent-1" ? { ok: false, blocker: "the lock" } : ask.instructions,
		);
		await running.done;

		assert.equal(
			running.asks[1]?.instructions,
			[
				"Act on the verdict.",
				"",
				'The answer of the previous task, "Task 1: Judge it.":',
				"",
				"{",
				'  "ok": false,',
				'  "blocker": "the lock"',
				"}",
			].join("\n"),
		);
	});

	it("names a task by its first line, so two tasks with the same first line stay two phases", async () => {
		const script = await compiled(
			await synthesizeDelegateScript({ tasks: [{ task: "Same first line.\nBut another task." }, { task: "Same first line." }] }),
		);

		assert.deepEqual(
			script.phases.map((phase) => phase.name),
			["Task 1: Same first line.", "Task 2: Same first line."],
		);
	});

	it("runs a single task the same way in serial", async () => {
		const serial = await compiled(await synthesizeDelegateScript({ mode: "serial", tasks: [{ task: "Only." }] }));

		assert.deepEqual(
			serial.phases.map((phase) => phase.name),
			["Task 1: Only."],
		);
		assert.ok(!serial.js.includes("handoff"));
	});
});

describe("validateDelegateCall", () => {
	it("returns the tasks and the parallel mode for a call that breaks no rule", async () => {
		const cwd = await temporary();
		const input = {
			tasks: [
				{ agent: "reviewer", task: "Review the diff.", timeout_ms: 60000, output: "report.md" },
				{ name: "writer", task: "Update the changelog.\n", persona: "You write.", mcp: true, worktree: true, cwd: "." },
			],
		};

		const result = await validateDelegateCall(input, { cwd });

		assert.deepEqual(result, {
			ok: true,
			mode: "parallel",
			tasks: [
				{ agent: "reviewer", task: "Review the diff.", output: "report.md", timeout_ms: 60000 },
				{ name: "writer", task: "Update the changelog.\n", persona: "You write.", mcp: true, worktree: true, cwd: "." },
			],
		});
		if (result.ok) assert.equal(result.tasks === input.tasks, false);
	});

	it("keeps the mode the call gives and defaults to parallel", async () => {
		const cwd = await temporary();

		assert.deepEqual(await validateDelegateCall({ tasks: [{ task: "A." }], mode: "serial" }, { cwd }), {
			ok: true,
			mode: "serial",
			tasks: [{ task: "A." }],
		});
		assert.equal((await validateDelegateCall({ tasks: [{ task: "A." }] }, { cwd })).ok, true);
	});

	it("refuses a call with no task, and says what it needed", async () => {
		const cwd = await temporary();
		const cases: Array<[unknown, string]> = [
			[null, 'The call must be an object with "tasks", not null.'],
			[{}, '"tasks" must be a list with at least one task, not undefined.'],
			[{ tasks: "one task" }, '"tasks" must be a list with at least one task, not "one task".'],
			[{ tasks: [] }, '"tasks" must hold at least one task.'],
			[{ tasks: [{ name: "writer" }] }, 'tasks[0]: "task" is missing; it must say what the subagent does.'],
			[{ tasks: [{ task: "  " }] }, 'tasks[0]: "task" must be a non-empty string (what the subagent does), not "  ".'],
			[{ tasks: ["fix it"] }, 'tasks[0] must be an object with a "task", not "fix it".'],
			[{ tasks: [{ task: "A." }], mode: "both" }, '"mode" must be "parallel" or "serial", not "both".'],
		];
		for (const [input, problem] of cases) {
			const result = await validateDelegateCall(input, { cwd });
			assert.equal(result.ok, false, JSON.stringify(input));
			assert.deepEqual(result.ok ? [] : result.problems, [problem], JSON.stringify(input));
		}
	});

	it("refuses a field of a task that is not well formed, and a field a task does not have", async () => {
		const cwd = await temporary();
		const cases: Array<[Record<string, unknown>, RegExp]> = [
			[{ task: "A.", agent: 7 }, /tasks\[0\]: "agent" must be a non-empty string \(the name of an agent definition\), not 7\./],
			[{ task: "A.", name: "" }, /tasks\[0\]: "name" must be a non-empty string \(the name of the subagent\), not ""\./],
			[
				{ task: "A.", persona: [] },
				/tasks\[0\]: "persona" must be a non-empty string \(the system prompt of the subagent\), not \[\]\./,
			],
			[
				{ task: "A.", model: "provider/fast" },
				/tasks\[0\]: "model" is not a field of a task; a task has agent, name, task, persona, mcp, worktree, cwd, context, label, timeout_ms, output, output_schema\./,
			],
			[{ task: "A.", output: "" }, /tasks\[0\]: "output" must be a non-empty string/],
			[{ task: "A.", mcp: "yes" }, /tasks\[0\]: "mcp" must be true or false, not "yes"\./],
			[{ task: "A.", worktree: 1 }, /tasks\[0\]: "worktree" must be true or false, not 1\./],
			[{ task: "A.", context: "inherit" }, /tasks\[0\]: "context" must be "fresh" or "fork", not "inherit"\./],
			[{ task: "A.", label: 7 }, /tasks\[0\]: "label" must be a text of at most 40 characters, not 7\./],
			[{ task: "A.", label: "x".repeat(41) }, /tasks\[0\]: "label" must be a text of at most 40 characters, not "x{41}"\./],
			[{ task: "A.", label: "  " }, /tasks\[0\]: "label" must be a text of at most 40 characters/],
			[{ task: "A.", timeout_ms: 0 }, /tasks\[0\]: "timeout_ms" must be a number of milliseconds above 0, not 0\./],
			[{ task: "A.", timeout_ms: "60000" }, /tasks\[0\]: "timeout_ms" must be a number of milliseconds above 0, not "60000"\./],
			[{ task: "A.", timeout_ms: Number.POSITIVE_INFINITY }, /"timeout_ms" must be a number of milliseconds above 0/],
			[
				{ task: "A.", Person: "You." },
				/tasks\[0\]: "Person" is not a field of a task; a task has agent, name, task, persona, mcp, worktree, cwd, context, label, timeout_ms, output, output_schema\./,
			],
		];
		for (const [task, problem] of cases) {
			const result = await validateDelegateCall({ tasks: [task] }, { cwd });
			assert.equal(result.ok, false, JSON.stringify(task));
			const lines = result.ok ? [] : result.problems;
			assert.equal(lines.length, 1, JSON.stringify(lines));
			assert.match(lines[0] ?? "", problem);
		}
	});

	it("refuses a task that gives both a name and an agent, or both a persona and an agent", async () => {
		const cwd = await temporary();

		const named = await validateDelegateCall({ tasks: [{ agent: "reviewer", name: "diff-reviewer", task: "A." }] }, { cwd });
		assert.equal(named.ok, false);
		assert.deepEqual(named.ok ? [] : named.problems, [
			'tasks[0]: give either "agent" or "name", not both; a subagent that reads a definition is called by its name.',
		]);

		const persona = await validateDelegateCall({ tasks: [{ agent: "reviewer", persona: "Be terse.", task: "A." }] }, { cwd });
		assert.equal(persona.ok, false);
		assert.deepEqual(persona.ok ? [] : persona.problems, [
			'tasks[0]: give either "agent" or "persona", not both; a subagent takes its role from its definition or from its persona.',
		]);

		assert.equal(
			(await validateDelegateCall({ tasks: [{ name: "diff-reviewer", persona: "Be terse.", task: "A." }] }, { cwd })).ok,
			true,
		);
	});

	it("refuses two tasks that the run would know by the same name", async () => {
		const cwd = await temporary();

		const same = await validateDelegateCall(
			{
				tasks: [
					{ agent: "reviewer", task: "A." },
					{ agent: "reviewer", task: "B." },
				],
			},
			{ cwd },
		);
		assert.deepEqual(same.ok ? [] : same.problems, [
			'tasks[1]: tasks[0] is already named "reviewer"; a subagent is known by its name for the whole run, so give each task a name of its own.',
		]);

		const mixed = await validateDelegateCall(
			{
				tasks: [
					{ name: "writer", task: "A." },
					{ agent: "writer", task: "B." },
				],
			},
			{ cwd },
		);
		assert.equal(mixed.ok, false);

		const byDefault = await validateDelegateCall({ tasks: [{ task: "A." }, { name: "agent-1", task: "B." }] }, { cwd });
		assert.deepEqual(byDefault.ok ? [] : byDefault.problems, [
			'tasks[1]: "agent-1" is the name tasks[0] keeps because it gives none; give that task a name of its own, or this one another.',
		]);

		assert.equal((await validateDelegateCall({ tasks: [{ task: "A." }, { task: "B." }, { task: "C." }] }, { cwd })).ok, true);
	});

	it("refuses an output_schema outside what a typed answer supports, naming the task and the keyword", async () => {
		const cwd = await temporary();
		const schema = { type: "object", properties: { note: { type: "string", pattern: "^[a-z]+$" } }, required: ["note"] };

		const outside = await validateDelegateCall({ tasks: [{ task: "A." }, { task: "B.", output_schema: schema }] }, { cwd });
		assert.equal(outside.ok, false);
		assert.deepEqual(outside.ok ? [] : outside.problems, [
			'tasks[1]: "output_schema" is outside what a typed answer supports: "pattern" at properties.note is not supported. Only type, properties, required, additionalProperties, items, prefixItems, minItems, maxItems, anyOf, enum, const, description are supported.',
		]);

		const notAnObject = await validateDelegateCall({ tasks: [{ task: "A.", output_schema: { type: "string" } }] }, { cwd });
		assert.match(
			notAnObject.ok ? "" : notAnObject.problems.join("\n"),
			/^tasks\[0\]: "output_schema" is outside what a typed answer supports: The schema must describe an object/,
		);

		const notASchema = await validateDelegateCall({ tasks: [{ task: "A.", output_schema: [] }] }, { cwd });
		assert.deepEqual(notASchema.ok ? [] : notASchema.problems, [
			'tasks[0]: "output_schema" must be a JSON Schema object, not [].',
		]);

		const inside = await validateDelegateCall({ tasks: [{ task: "A.", output_schema: OUTPUT_SCHEMA }] }, { cwd });
		assert.deepEqual(inside.ok ? inside.tasks[0]?.output_schema : undefined, OUTPUT_SCHEMA);
	});

	it("refuses a cwd that is not a directory, and one that leaves the workspace of a worktree subagent", async () => {
		const workspace = await temporary();
		await mkdir(join(workspace, "packages", "app"), { recursive: true });
		await write(join(workspace, "packages", "app", "package.json"), "{}");
		const outside = await temporary();
		const deps = { cwd: workspace };

		const missing = await validateDelegateCall({ tasks: [{ task: "A.", cwd: "packages/missing" }] }, deps);
		assert.deepEqual(missing.ok ? [] : missing.problems, [
			'tasks[0]: "cwd" names "packages/missing", which is not a directory; the subagent works in a directory that exists.',
		]);

		const file = await validateDelegateCall({ tasks: [{ task: "A.", cwd: "packages/app/package.json" }] }, deps);
		assert.equal(file.ok, false);

		assert.equal((await validateDelegateCall({ tasks: [{ task: "A.", cwd: "packages/app" }] }, deps)).ok, true);
		assert.equal((await validateDelegateCall({ tasks: [{ task: "A.", cwd: outside }] }, deps)).ok, true);
		assert.equal((await validateDelegateCall({ tasks: [{ task: "A.", cwd: "packages/app", worktree: true }] }, deps)).ok, true);
		assert.equal((await validateDelegateCall({ tasks: [{ task: "A.", cwd: ".", worktree: true }] }, deps)).ok, true);

		const leaving = await validateDelegateCall({ tasks: [{ task: "A.", cwd: outside, worktree: true }] }, deps);
		assert.deepEqual(leaving.ok ? [] : leaving.problems, [
			`tasks[0]: "cwd" must lie inside the workspace for a subagent that works in a worktree, and ${JSON.stringify(outside)} leads out of it.`,
		]);
		const climbing = await validateDelegateCall({ tasks: [{ task: "A.", cwd: "../elsewhere", worktree: true }] }, deps);
		assert.equal(climbing.ok, false);
	});

	it("names every problem of a call at once, each with the task it is about", async () => {
		const cwd = await temporary();

		const result = await validateDelegateCall(
			{
				tasks: [
					{ task: "A.", mcp: "yes" },
					{ name: "x", agent: "y" },
				],
			},
			{ cwd },
		);

		assert.equal(result.ok, false);
		assert.deepEqual(result.ok ? [] : result.problems, [
			'tasks[0]: "mcp" must be true or false, not "yes".',
			'tasks[1]: give either "agent" or "name", not both; a subagent that reads a definition is called by its name.',
			'tasks[1]: "task" is missing; it must say what the subagent does.',
		]);
	});
});

describe("preflightDelegate", () => {
	it("resolves the agent of every task, and only of those that give one", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(join(project, ".pi", "agents", "reviewer.md"), definition(DEFINITION));
		const judge = await write(join(agentDir, "agents", "judge.md"), definition(DEFINITION.replaceAll("reviewer", "judge")));

		const result = preflightDelegate({
			tasks: [
				{ agent: "reviewer", task: "A." },
				{ name: "writer", persona: "You write.", task: "B." },
				{ agent: "judge", task: "C." },
			],
			cwd: project,
			trusted: true,
			agentDir,
		});

		assert.deepEqual(result.ok ? result.definitions.map((found) => [found.name, found.scope, found.path]) : result, [
			["reviewer", "project", join(project, ".pi", "agents", "reviewer.md")],
			["judge", "user", judge],
		]);
	});

	it("fails a missing agent before anything starts, with the AgentDefinitionNotFound message", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(join(agentDir, "agents", "implementer.md"), definition(DEFINITION.replaceAll("reviewer", "implementer")));
		await write(join(agentDir, "agents", "judge.md"), definition(DEFINITION.replaceAll("reviewer", "judge")));

		const result = preflightDelegate({
			tasks: [{ task: "A." }, { agent: "reviewer", task: "B." }, { agent: "nobody", task: "C." }],
			cwd: project,
			trusted: true,
			agentDir,
		});

		assert.deepEqual(result, {
			ok: false,
			error: {
				name: AGENT_DEFINITION_NOT_FOUND,
				message: [
					'No agent named "reviewer" is defined.',
					`Looked in ${join(project, ".pi", "agents")} (read only when the project is trusted) and ${join(agentDir, "agents")}.`,
					"Defined here: implementer, judge.",
					`Run /agent create reviewer to author it in the terminal, or write`,
					`${join(agentDir, "agents", "reviewer.md")} by hand (fields: /agent show <an existing name>), or give`,
					'agent("reviewer") a persona with a system prompt.',
				].join("\n"),
			},
		});
	});

	it("names a file of the name that cannot be used, with its reason", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		const broken = await write(
			join(project, ".pi", "agents", "reviewer.md"),
			definition(DEFINITION.replace("name: reviewer", "name: judge")),
		);

		const message = agentDefinitionNotFoundMessage({ name: "reviewer", cwd: project, trusted: true, agentDir });

		assert.equal(
			message,
			[
				'No agent named "reviewer" is defined.',
				`${broken} cannot be used: \`name\` is "judge", but the file is named "reviewer.md".`,
				`Looked in ${join(project, ".pi", "agents")} (read only when the project is trusted) and ${join(agentDir, "agents")}.`,
				"Defined here: none.",
				`Run /agent create reviewer to author it in the terminal, or write`,
				`${join(agentDir, "agents", "reviewer.md")} by hand, or give`,
				'agent("reviewer") a persona with a system prompt.',
			].join("\n"),
		);
	});

	it("says that nothing is defined when nothing is, and reads the project only when it is trusted", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(join(project, ".pi", "agents", "reviewer.md"), definition(DEFINITION));

		const found = preflightDelegate({ tasks: [{ agent: "reviewer", task: "A." }], cwd: project, trusted: true, agentDir });
		assert.equal(found.ok, true);

		const untrusted = preflightDelegate({ tasks: [{ agent: "reviewer", task: "A." }], cwd: project, trusted: false, agentDir });
		assert.equal(untrusted.ok, false);
		assert.equal(
			untrusted.ok ? "" : untrusted.error.message,
			[
				'No agent named "reviewer" is defined.',
				`Looked in ${join(project, ".pi", "agents")} (read only when the project is trusted) and ${join(agentDir, "agents")}.`,
				"Defined here: none.",
				`Run /agent create reviewer to author it in the terminal, or write`,
				`${join(agentDir, "agents", "reviewer.md")} by hand, or give`,
				'agent("reviewer") a persona with a system prompt.',
			].join("\n"),
		);
	});

	it("says what an agent can be named when the name cannot be a file name", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();

		const result = preflightDelegate({ tasks: [{ agent: "Reviewer", task: "A." }], cwd: project, trusted: true, agentDir });

		assert.deepEqual(result.ok ? [] : result.error.message.split("\n").slice(-2), [
			'An agent is named by its file name: a lower-case letter or a digit first, then lower-case letters, digits, ".", "_", and "-", at most 64 characters.',
			'Give agent("Reviewer") a persona with a system prompt instead.',
		]);
	});
});

/** The task a resume maps to; the assertion names the problems when it maps to none. */
function mapped(run: RunRecord, call: DelegateResumeCall): DelegateTask {
	const result = mapResume(run, call);
	assert.ok(result.ok, JSON.stringify(result.ok ? undefined : result.problems));
	return result.task;
}

/** The problems that keep a resume from being mapped; the assertion says when it was mapped after all. */
function problemsOf(result: ResumeMapping): string[] {
	assert.equal(result.ok, false, "the call was mapped although it should not have been");
	return result.ok ? [] : result.problems;
}

describe("mapResume", () => {
	const task = "Now write the README section too.";

	it("keeps the name and persona of a subagent that reads no definition", () => {
		const writer = agentOf({ name: "writer", persona: "You write docs.", model: "provider/fast" });

		const result = mapResume(runOf([writer]), { task });

		assert.deepEqual(result, {
			ok: true,
			agent: writer,
			task: { task, name: "writer", persona: "You write docs." },
		});
	});

	it("keeps the definition of a subagent that reads one, and needs no agent when the run had exactly one", () => {
		const reviewer = agentOf({ name: "reviewer", definition: "reviewer", model: "judge/model", persona: "You review diffs." });

		const result = mapResume(runOf([reviewer]), { task });

		assert.deepEqual(result, { ok: true, agent: reviewer, task: { task, agent: "reviewer" } });
	});

	it("lets the call override the name and the persona; the model is never carried", () => {
		const writer = agentOf({ name: "writer", persona: "You write docs.", model: "provider/fast" });

		const result = mapped(runOf([writer]), { task, name: "docs-writer", persona: "Be terse." });

		assert.deepEqual(result, { task, name: "docs-writer", persona: "Be terse." });
	});

	it("refuses a new name for a subagent that reads a definition, and lets a persona take its place", () => {
		const run = runOf([agentOf({ name: "reviewer", definition: "reviewer" })]);

		assert.deepEqual(problemsOf(mapResume(run, { task, name: "auditor" })), [
			`The subagent "reviewer" of run wf-0123456789ab reads the definition "reviewer" and is called by that name, so "name" cannot be changed; delegate a new task instead.`,
		]);
		assert.deepEqual(mapped(run, { task, name: "reviewer" }), { task, agent: "reviewer" });
		assert.deepEqual(mapped(run, { task, persona: "You audit code." }), { task, name: "reviewer", persona: "You audit code." });
	});

	it("keeps the worktree of the predecessor, unless the call says otherwise", () => {
		const worktree = {
			path: "worktrees/n-writer-00000000",
			branch: "wf/wf-0123456789ab/n-writer-00000000",
			baseCommit: "abc",
			patchPath: "worktrees/n-writer-00000000.patch",
			files: [],
		};
		const inWorktree = agentOf({ name: "writer", worktree });
		const listed = agentOf({ name: "writer" });
		const listedRun = runOf([listed], { worktreeAgents: [listed.key] });
		const plain = runOf([agentOf({ name: "writer" })]);

		assert.deepEqual(mapped(runOf([inWorktree]), { task }), { task, name: "writer", worktree: true });
		assert.deepEqual(mapped(listedRun, { task }), { task, name: "writer", worktree: true });
		assert.deepEqual(mapped(plain, { task }), { task, name: "writer" });
		assert.deepEqual(mapped(runOf([inWorktree]), { task, worktree: false }), { task, name: "writer" });
		assert.deepEqual(mapped(plain, { task, worktree: true }), { task, name: "writer", worktree: true });
	});

	it("keeps the directory and the MCP servers the subagent worked with when its record names them, unless the call overrides them", () => {
		// What the record of an agent says of the settings it worked with: `cwd` and `mcp`. Without them a
		// resumed subagent silently worked in another directory and lost its servers.
		const placed: AgentRecord & KeptAgentSettings = { ...agentOf({ name: "writer" }), cwd: "packages/app", mcp: true };
		const placedRun = runOf([placed]);
		const bareRun = runOf([agentOf({ name: "writer" })]);

		assert.deepEqual(mapped(placedRun, { task }), { task, name: "writer", mcp: true, cwd: "packages/app" });
		assert.deepEqual(mapped(placedRun, { task, cwd: "docs" }), { task, name: "writer", mcp: true, cwd: "docs" });
		assert.deepEqual(mapped(placedRun, { task, mcp: false }), { task, name: "writer", mcp: false, cwd: "packages/app" });
		// A record that keeps neither says nothing, and the call decides alone.
		assert.deepEqual(mapped(bareRun, { task }), { task, name: "writer" });
		assert.deepEqual(mapped(bareRun, { task, mcp: true }), { task, name: "writer", mcp: true });
	});

	it("keeps where the subagent started and the name it is shown by, so a resume continues its own session", () => {
		const forked: AgentRecord & KeptAgentSettings = {
			...agentOf({ name: "writer" }),
			context: "fork",
			label: "Diff reader",
		};
		const bareRun = runOf([agentOf({ name: "writer" })]);

		assert.deepEqual(mapped(runOf([forked]), { task }), { task, name: "writer", context: "fork", label: "Diff reader" });
		// A record that keeps neither says nothing, and what the run and the settings say decides instead.
		assert.deepEqual(mapped(bareRun, { task }), { task, name: "writer" });
	});

	it("carries what the call gives for the new task", () => {
		const writer = agentOf({ name: "writer" });

		const result = mapped(runOf([writer]), {
			task,
			mcp: true,
			cwd: "docs",
			timeout_ms: 30000,
			output: "summary.md",
			output_schema: OUTPUT_SCHEMA,
		});

		assert.deepEqual(result, {
			task,
			name: "writer",
			mcp: true,
			cwd: "docs",
			timeout_ms: 30000,
			output: "summary.md",
			output_schema: OUTPUT_SCHEMA,
		});
	});

	it("needs the agent when the run had several, and refuses one it does not have, or no subagent at all", () => {
		const writer = agentOf({ name: "writer" });
		const reviewer = agentOf({ name: "reviewer" });

		assert.deepEqual(problemsOf(mapResume(runOf([writer, reviewer]), { task })), [
			'Run wf-0123456789ab has 2 subagents ("writer", "reviewer"); name one with "agent".',
		]);
		const picked = mapResume(runOf([writer, reviewer]), { task, agent: "reviewer" });
		assert.deepEqual(picked.ok ? picked.agent : picked, reviewer);

		assert.deepEqual(problemsOf(mapResume(runOf([writer]), { task, agent: "fixer" })), [
			'No subagent named "fixer" is in run wf-0123456789ab; its subagents are "writer".',
		]);
		assert.deepEqual(problemsOf(mapResume(runOf([]), { task })), ["Run wf-0123456789ab has no subagent to continue."]);
		assert.deepEqual(problemsOf(mapResume(runOf([]), { task, agent: "writer" })), [
			'No subagent named "writer" is in run wf-0123456789ab, which has none.',
		]);
	});

	it("refuses a call without a task, or with an empty agent", () => {
		const run = runOf([agentOf({ name: "writer" })]);

		assert.deepEqual(problemsOf(mapResume(run, { task: "  " })), [
			'"task" must be a non-empty string: what the subagent does next.',
		]);
		assert.deepEqual(problemsOf(mapResume(run, { task, agent: "" })), [
			'"agent" must be the name of a subagent of the run, or left out when the run had exactly one.',
		]);
	});

	it("writes a script for the mapped task that compiles and keeps the name of the subagent", async () => {
		const run = runOf([agentOf({ name: "writer", persona: "You write docs.", model: "provider/fast" })]);

		const resumed = mapped(run, { task });
		const validation = await validateDelegateCall({ tasks: [resumed] }, { cwd: "/" });
		assert.equal(validation.ok, true, JSON.stringify(validation.ok ? undefined : validation.problems));
		const script = await compiled(await synthesizeDelegateScript({ tasks: [resumed] }));

		assert.deepEqual(script.agentNames, ["writer"]);
	});
});

describe("createDelegation", () => {
	it("fails with the diagnostics of the script it synthesized when an output_schema the validation allows does not typecheck, and nothing runs", async () => {
		const made = await makeWorld();
		worlds.push(made);
		const engine = engineOf(made);
		// A required property beside an index signature of another kind: `schemaToType` writes both
		// and leaves whether the property fits the index type to the compiler, so the call passes
		// the validation and dies at the typecheck of the script it wrote, before any run exists.
		const schema = {
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
			additionalProperties: { type: "string" },
		};

		const result = await engine.createDelegation({
			tasks: [{ name: "judge", persona: "You judge.", task: "Judge it.", output_schema: schema }],
		});

		assert.equal(result.ok, false);
		assert.equal(result.ok ? "" : result.code, "diagnostics");
		assert.equal(result.ok ? "" : result.message, "The script of the delegation does not typecheck: 1 problem(s).");
		const diagnostics = result.ok ? [] : ((result.data ?? []) as Diagnostic[]);
		// The diagnostic says which text it counts from: the script, not a fill.
		assert.deepEqual(
			diagnostics.map(({ line, column, code, message, text }) => ({ line, column, code, message, text })),
			[
				{
					line: 2,
					column: 2,
					code: "TS2411",
					message: "Property 'ok' of type 'boolean' is not assignable to 'string' index type 'string'.",
					text: "script",
				},
			],
		);
		// Its path is the effective file of the run the delegation would have had, as the engine names it.
		assert.match(diagnostics[0]?.path ?? "", /[/\\]runs[/\\]wf-[0-9a-f]{12}[/\\]effective\.ts$/);
		assert.equal(made.runner.asks.length, 0, "no subagent was asked");
		assert.equal(engine.runs().length, 0, "no run was started");
	});
});

describe("the script of a delegation in a run", () => {
	after(async () => {
		await stopEverything();
	});

	/**
	 * Starts the script of three tasks, answers the first and the third, and fails the second: before
	 * the others answer, or after, as `failingFirst` says. Returns the run as its snapshot reads then.
	 */
	async function failTheSecond(failingFirst: boolean): Promise<ReturnType<typeof runSnapshot>> {
		const text = await synthesizeDelegateScript({
			tasks: [
				{ name: "a", task: "do a", persona: "you are a" },
				{ name: "b", task: "do b", persona: "you are b" },
				{ name: "c", task: "do c", persona: "you are c" },
			],
		});
		const h = await startRun(text, { record: { source: { kind: "delegate" } } });
		// The harness would answer every ask at once; these wait for the test.
		h.runner.onAsk = () => {};
		const [a, b, c] = await h.runner.started(3);
		if (failingFirst) b.fail("AgentFailed", "boom in b");
		a.say("ANSWER-A");
		c.say("ANSWER-C");
		if (!failingFirst) b.fail("AgentFailed", "boom in b");
		const outcome = await h.done;
		assert.equal(outcome.status, "errored", "a delegation of which a task failed errors, as it always did");
		assert.equal(outcome.error?.name, "TaskFailed");
		assert.equal(
			outcome.error?.message,
			'Task task2 ("b") failed with AgentFailed: boom in b. The answers of task1, task3 are reported.',
		);
		assert.equal(outcome.value, undefined, "an errored run has no return value");
		return runSnapshot(h.run, Date.now());
	}

	for (const failingFirst of [false, true]) {
		it(`keeps the answer of every task that succeeded when another fails ${failingFirst ? "before" : "after"} they came, where nothing of them was left before`, async () => {
			const snapshot = await failTheSecond(failingFirst);
			// An errored run keeps no return value: every answer that came is one reported item, under the
			// key it has in a result and under no task's phase, whichever task ended last.
			assert.deepEqual(
				snapshot.reports.map((report) => [report.phase, report.item]),
				[
					[-1, { task1: "ANSWER-A" }],
					[-1, { task3: "ANSWER-C" }],
				],
			);
			assert.deepEqual(
				snapshot.steps.map((step) => [step.agent, step.state, step.error ?? null]),
				[
					["a", "done", null],
					["b", "failed", "boom in b"],
					["c", "done", null],
				],
			);
			assert.deepEqual(
				snapshot.phases.map((phase) => phase.name),
				["Task 1: do a", "Task 2: do b", "Task 3: do c"],
			);
		});
	}
});
