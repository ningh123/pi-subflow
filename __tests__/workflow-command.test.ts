import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";

import { NEW_WORKFLOW_TEMPLATE, parseWorkflowCommand, registerWorkflowCommand, type WorkflowCommand } from "../command.ts";
import { compileHoleFill, compileScript } from "../compiler/index.ts";
import { CAPABILITIES } from "../integration/events.ts";
import { commandOutputFor, OUTPUT_ENTRY_TYPE } from "../notify.ts";
import type { WorkflowSettings } from "../settings.ts";
import { DEFAULT_SETTINGS } from "../settings.ts";
import type { Engine } from "../tools.ts";
import type { RunRecord } from "../types.ts";
import { startRun, stopEverything, until } from "./fixtures/driver-harness.ts";

after(async () => {
	await stopEverything();
});

/** A run id of the shape the storage gives: `wf-` and twelve hex characters. */
const RUN_ID = "wf-4c1a9b7e2d30";

/** The start of the fixture, and the moment every view is made for. */
const T0 = Date.UTC(2026, 10, 24, 3, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();

/** One call the stand-in for the engine received. */
interface Call {
	method: string;
	args: unknown[];
}

/** What the stand-in for the engine answers a method with: a value, or a function of its arguments. */
type Answers = Record<string, unknown>;

/** The mode a session runs in. */
type Mode = ExtensionCommandContext["mode"];

/** A hand-written stand-in for the `pi` object an extension receives, which records what it is given. */
function fakePi() {
	const commands: { name: string; options: Omit<RegisteredCommand, "name" | "sourceInfo"> }[] = [];
	const entries: { customType: string; data: unknown }[] = [];
	const sent: string[] = [];
	return {
		commands,
		entries,
		sent,
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			commands.push({ name, options });
		},
		appendEntry(customType: string, data?: unknown): void {
			entries.push({ customType, data });
		},
		sendMessage(): void {
			throw new Error("what a command prints must never reach the model of the session");
		},
		sendUserMessage(content: string): void {
			sent.push(content);
		},
	};
}

/**
 * A hand-written stand-in for the engine of a session, which records every call. A method answers
 * what `answers` holds for its name, or throws when it holds nothing, so a call nobody expected
 * shows in what the command printed.
 */
function fakeEngine(answers: Answers = {}, settings: Partial<WorkflowSettings> = {}) {
	const calls: Call[] = [];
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
		settings: { ...DEFAULT_SETTINGS, ...settings },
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
	return { engine: engine as Engine, calls };
}

/**
 * Registers the command on a stand-in for `pi` over a stand-in for the engine. What the command
 * writes in print mode is collected in `written` instead of reaching the standard output.
 */
function setup(answers: Answers = {}, settings: Partial<WorkflowSettings> = {}) {
	const fake = fakePi();
	const { engine, calls } = fakeEngine(answers, settings);
	const written: string[] = [];
	registerWorkflowCommand(fake as unknown as ExtensionAPI, engine, (pi, lines, mode) =>
		commandOutputFor(pi, lines, mode, (text) => {
			written.push(text);
		}),
	);
	const command = fake.commands.find((registered) => registered.name === "workflow");
	assert.ok(command !== undefined, "/workflow was not registered");
	/** Runs `/workflow` with its arguments in a mode, as pi does; in the terminal UI unless a test says otherwise. */
	const run = (args: string, mode: Mode = "tui"): Promise<void> =>
		Promise.resolve(command.options.handler(args, { mode } as ExtensionCommandContext));
	/** What the command printed, one list of lines per entry it appended. */
	const printed = (): string[][] => fake.entries.map((entry) => (entry.data as { lines: string[] }).lines);
	return { fake, engine, calls, run, printed, written };
}

/** A run of the fixtures, whose script is a draft of this workspace. */
function record(id: string, createdAt: number, extra: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id,
		name: "审查发布清单",
		status: "completed",
		createdAt: iso(createdAt),
		startedAt: iso(createdAt + 1_000),
		cwd: "/workspace",
		sessionId: "session-1",
		ownerPid: 4242,
		scriptPath: `/runs/${id}/drafts/review-checklist.workflow.ts`,
		originalPath: `/runs/${id}/original.ts`,
		effectivePath: `/runs/${id}/effective.ts`,
		scriptHash: "cd".repeat(32),
		source: { kind: "script" },
		options: { maxConcurrency: 8, mcp: false },
		limits: { timeoutMs: 1_800_000, maxToolCalls: 40, maxCost: 2 },
		worktreeAgents: [],
		spawns: 2,
		pausedMs: 0,
		phases: [{ index: 0, name: "审查", successors: [], asks: 1, commands: 0, loop: false }],
		phaseStates: [{ index: 0, state: "done", entered: 1 }],
		steps: [{ id: 1, kind: "ask", phase: "审查", site: "L2C3", agent: "reviewer", label: "Review", state: "done" }],
		agents: [{ key: "n-reviewer-1a2b3c4d", name: "reviewer", asks: 1, state: "idle" }],
		logs: [],
		reports: [],
		artifacts: [],
		holes: [],
		questions: [],
		usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2 },
		notified: [],
		...extra,
	};
}

/** The usage of `/workflow`, as the command prints it for no argument, for `help`, and for a refusal. */
const USAGE_LINES = [
	"/workflow <goal text>   ask the model of the session to author a workflow for this goal",
	"/workflow new <name>    write a scaffold of a saved workflow, for you to edit",
	"/workflow list          the saved workflows, and the drafts of recent runs",
	"/workflow help          this usage",
	"The runs of a workflow are managed with /subflow: /subflow list, /subflow stop <id>, /subflow doctor, and more.",
];

/** What a saved workflow of the fixtures looks like to the engine. */
const SAVED = {
	name: "audit",
	scope: "project",
	description: "Review a change.",
	path: "/workspace/.pi/subflows/audit.workflow.ts",
};

describe("parseWorkflowCommand", () => {
	it("reads usage, new, list, and takes everything else as a goal", () => {
		const cases: readonly (readonly [string, WorkflowCommand])[] = [
			["", { kind: "usage" }],
			["help", { kind: "usage" }],
			["new audit", { kind: "new", name: "audit" }],
			["list", { kind: "list" }],
			["check the failing tests of the checkout", { kind: "goal", goal: "check the failing tests of the checkout" }],
			["  review  the  release ", { kind: "goal", goal: "review  the  release" }],
		];
		for (const [args, expected] of cases) {
			assert.deepEqual(parseWorkflowCommand(args), expected, JSON.stringify(args));
		}
	});

	it("reads as unknown what it takes with too many or too few words, and every word that manages a run", () => {
		const refused = [
			"new",
			"new audit extra",
			"list extra",
			"help me",
			"monitor",
			"status wf-4c1a9b7e2d30",
			"stop wf-4c1a9b7e2d30",
			"resume wf-4c1a9b7e2d30",
			"pause wf-4c1a9b7e2d30",
			"discard wf-4c1a9b7e2d30",
			"steer wf-4c1a9b7e2d30 try again",
			"save wf-4c1a9b7e2d30 audit",
			"run audit",
			"widget off",
			"doctor",
			"agent list",
		];
		for (const args of refused) {
			assert.deepEqual(parseWorkflowCommand(args), { kind: "unknown", args }, args);
		}
	});
});

describe("registerWorkflowCommand", () => {
	it("registers /workflow once, with a description that says what it takes", () => {
		const { fake } = setup();
		assert.deepEqual(
			fake.commands.map((command) => command.name),
			["workflow"],
		);
		assert.match(fake.commands[0]?.options.description ?? "", /\/workflow <goal text>, \/workflow new <name>, \/workflow list/);
	});

	it("prints its usage with no argument and for help, and calls nothing", async () => {
		const { run, printed, calls } = setup();
		await run("");
		await run("help");
		assert.deepEqual(calls, []);
		assert.deepEqual(printed(), [
			["Usage:", ...USAGE_LINES],
			["Usage:", ...USAGE_LINES],
		]);
	});

	it("sends the goal to the model of the session in the terminal UI, with the order to author it with the tool", async () => {
		const { run, printed, fake, calls } = setup();
		await run("check the failing tests of the checkout");
		assert.deepEqual(calls, []);
		assert.equal(fake.sent.length, 1);
		assert.match(fake.sent[0] ?? "", /author a workflow/i);
		assert.match(fake.sent[0] ?? "", /`workflow` tool/);
		assert.match(fake.sent[0] ?? "", /Goal: check the failing tests of the checkout/);
		assert.deepEqual(printed(), [
			["Sent to the model: it authors the workflow with the `workflow` tool, and asks for your approval before anything runs."],
		]);
	});

	it("dispatches the goal in the rpc mode too, as an interactive session does", async () => {
		const { run, fake, printed } = setup();
		await run("review the release", "rpc");
		assert.equal(fake.sent.length, 1);
		assert.deepEqual(printed().length, 1);
	});

	for (const mode of ["print", "json"] as const) {
		it(`dispatches nothing in ${mode} mode, and says so in one line`, async () => {
			const { run, printed, written, fake, calls } = setup();
			await run("check the failing tests", mode);
			assert.deepEqual(fake.sent, []);
			assert.deepEqual(calls, []);
			assert.match(printed()[0]?.[0] ?? written[0] ?? "", /needs an interactive session/);
		});
	}

	it("writes a scaffold of a saved workflow through the engine, and says how to go on", async () => {
		const { run, printed, calls } = setup({
			save: { ok: true, data: { name: "audit", scope: "project", path: "/workspace/.pi/subflows/audit.workflow.ts" } },
		});
		await run("new audit");
		assert.deepEqual(calls, [
			{
				method: "save",
				args: [
					{
						name: "audit",
						scope: "project",
						description: "A scaffold made with /workflow new. Edit the file, then start it with /subflow run.",
						script: NEW_WORKFLOW_TEMPLATE,
					},
				],
			},
		]);
		assert.deepEqual(printed(), [
			[
				"✓ Saved workflow audit at /workspace/.pi/subflows/audit.workflow.ts.",
				"Edit the file, then start it with /subflow run audit.",
			],
		]);
	});

	it("lets the engine refuse a scaffold, as it refuses any save of a name that is stored already", async () => {
		const { run, printed, calls } = setup({
			save: { ok: false, code: "invalid_params", message: "A file stands at /workspace/.pi/subflows/audit.workflow.ts already." },
		});
		await run("new audit");
		assert.equal(calls.length, 1);
		assert.deepEqual(printed(), [["✗ invalid_params: A file stands at /workspace/.pi/subflows/audit.workflow.ts already."]]);
	});

	it("stores a template that compiles, as the engine compiles a save before anything is written", async () => {
		const compiled = await compileScript({ text: NEW_WORKFLOW_TEMPLATE, path: "/virtual/audit.workflow.ts" }, "run");
		assert.deepEqual(
			compiled.ok ? [] : compiled.diagnostics.map((diagnostic) => diagnostic.message),
			[],
			"the template of /workflow new must compile",
		);
	});

	it("stores a template that runs as it stands: the scaffold spawns its subagent without any definition file", async () => {
		const h = await startRun(NEW_WORKFLOW_TEMPLATE);
		// The hole of the scaffold waits for the main agent, as the printed next steps promise.
		await until(() => h.run.holes[0]?.status === "waiting", "the hole of the scaffold to wait");
		const hole = h.run.holes[0];
		assert.ok(hole !== undefined);
		const compiled = await compileHoleFill(
			{
				source: h.source,
				script: h.script,
				fill: { text: 'return "check the failing tests";', path: `${h.dir}/fills/${hole.id}.ts` },
			},
			hole.id,
		);
		assert.ok(compiled.ok, `the fill of the test compiles: ${JSON.stringify(compiled.ok ? [] : compiled.diagnostics)}`);
		assert.equal(await h.driver.fillHole(hole.id, compiled), true);
		const [ask] = await h.runner.started(1);
		assert.match(ask?.request.agentKey ?? "", /worker/, "the scaffold asks its worker");
		assert.equal(ask?.request.instructions, "check the failing tests", "what the hole was filled with is what the ask is given");
		ask?.say("notes");
		const outcome = await h.done;
		assert.equal(outcome.status, "completed", "the scaffold runs to its end as it stands");
	});

	it("lists the saved workflows of the workspace, and the drafts of the recent runs", async () => {
		const { run, printed, calls } = setup({
			listSaved: { workflows: [SAVED], damaged: [] },
			runs: [record(RUN_ID, T0), record("wf-b11111111111", T0 - 60_000, { scriptPath: "/runs/old/drafts/older.workflow.ts" })],
		});
		await run("list");
		assert.deepEqual(calls, [
			{ method: "listSaved", args: [] },
			{ method: "runs", args: [] },
		]);
		assert.deepEqual(printed(), [
			[
				"1 saved workflows:",
				`audit (project) · Review a change. · /workspace/.pi/subflows/audit.workflow.ts`,
				"Recent drafts, newest first:",
				`review-checklist · /runs/${RUN_ID}/drafts/review-checklist.workflow.ts`,
				"older · /runs/old/drafts/older.workflow.ts",
			],
		]);
	});

	it("says what an empty store can be filled with, and lists nothing when no run left a draft", async () => {
		const { run, printed } = setup({
			listSaved: { workflows: [], damaged: [] },
			runs: [],
		});
		await run("list");
		assert.deepEqual(printed(), [
			[
				"No saved workflow is stored.",
				"Make one with /workflow new <name>, or save the script of a run with /subflow save <id> <name>.",
			],
		]);
	});

	it("marks a stored file that cannot be used, and keeps the listing", async () => {
		const { run, printed } = setup({
			listSaved: {
				workflows: [],
				damaged: [
					{ name: "broken", scope: "project", reason: "`name` is missing", path: "/workspace/.pi/subflows/broken.workflow.ts" },
				],
			},
			runs: [],
		});
		await run("list");
		assert.deepEqual(printed(), [
			[
				"No saved workflow is stored.",
				"! broken (project) cannot be used: `name` is missing · /workspace/.pi/subflows/broken.workflow.ts",
				"Make one with /workflow new <name>, or save the script of a run with /subflow save <id> <name>.",
			],
		]);
	});
});

describe("an argument /workflow does not take", () => {
	it("is refused with the usage, and a word that manages a run is told where it went", async () => {
		const { run, printed, calls } = setup({ listSaved: { workflows: [], damaged: [] }, runs: [] });
		await run("stop wf-4c1a9b7e2d30");
		await run("monitor");
		await run("list", "rpc");
		assert.deepEqual(calls, [
			{ method: "listSaved", args: [] },
			{ method: "runs", args: [] },
		]);
		assert.deepEqual(printed(), [
			[`✗ /workflow takes no "stop wf-4c1a9b7e2d30". Usage:`, ...USAGE_LINES],
			[`✗ /workflow takes no "monitor". Usage:`, ...USAGE_LINES],
			[
				"No saved workflow is stored.",
				"Make one with /workflow new <name>, or save the script of a run with /subflow save <id> <name>.",
			],
		]);
	});

	it("never prints through anything but commandOutput: one entry of the package, and no message to the model", async () => {
		const { run, fake } = setup({ listSaved: { workflows: [], damaged: [] }, runs: [] });
		await run("list");
		assert.deepEqual(
			fake.entries.map((entry) => entry.customType),
			[OUTPUT_ENTRY_TYPE],
		);
	});
});

describe("what the engine throws", () => {
	it("is printed as a failing line and reaches nobody else", async () => {
		const { run, printed, fake } = setup({
			listSaved: (): never => {
				throw new Error("the store is gone");
			},
			runs: [],
		});
		await run("list");
		assert.deepEqual(printed(), [["✗ /workflow failed: the store is gone"]]);
		assert.deepEqual(
			fake.entries.map((entry) => entry.customType),
			[OUTPUT_ENTRY_TYPE],
		);
	});
});
