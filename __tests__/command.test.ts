import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";

import { parseSubflowCommand, registerSubflowCommand, type SubflowCommand } from "../command.ts";
import type { DoctorLine } from "../doctor.ts";
import { formatDoctorLine } from "../doctor.ts";
import type { SessionLimits, StatusSnapshot } from "../integration/events.ts";
import { CAPABILITIES } from "../integration/events.ts";
import { commandOutputFor, OUTPUT_ENTRY_TYPE } from "../notify.ts";
import type { WorkflowSettings } from "../settings.ts";
import { DEFAULT_SETTINGS } from "../settings.ts";
import type { Engine } from "../tools.ts";
import { formatDuration, spanText } from "../tui/format.ts";
import { graphLine } from "../tui/graph.ts";
import type { RunSnapshot } from "../tui/view.ts";
import { runSnapshot } from "../tui/view.ts";
import type { QuestionRecord, RunRecord, UsageTotals } from "../types.ts";

/** A run id of the shape the storage gives: `wf-` and twelve hex characters. */
const RUN_ID = "wf-4c1a9b7e2d30";

/** The id of an older run of the fixtures. */
const OLD_ID = "wf-aaaaaaaaaaaa";

/** The start of the fixture, and the moment every view is made for. */
const T0 = Date.UTC(2026, 10, 24, 3, 0, 0);
const NOW = T0 + 193_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/** The limits of a session that has used some of its budget. */
const LIMITS: SessionLimits = {
	maxConcurrentAsks: 8,
	activeAsks: 3,
	maxActiveRuns: 8,
	activeRuns: 1,
	maxSpawnsPerRun: 128,
	maxSpawnsPerSession: 512,
	usedSpawns: 12,
	remainingSpawns: 500,
};

/** The limits of the session in the line the command prints. */
const LIMITS_LINE = "Limits: asks 3 of 8 in flight · runs 1 of 8 active · spawns 12 of 512 used, 500 left";

/** What every run of the fixtures used. */
const USAGE: UsageTotals = { input: 1_200_000, output: 86_000, cacheRead: 0, cacheWrite: 0, cost: 0.42, turns: 30 };

/** A question nobody has answered, which makes the run wait on the main agent. */
const QUESTION: QuestionRecord = {
	id: "q-8f2c1a4b5c6",
	askId: "ask-3",
	agent: "fixer",
	question: "Keep the old 3-attempt limit, or follow the new 5-attempt config?",
	evidence: "config/retry.yaml sets attempts: 5",
	askedAt: NOW - 30_000,
};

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
	return {
		commands,
		entries,
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			commands.push({ name, options });
		},
		appendEntry(customType: string, data?: unknown): void {
			entries.push({ customType, data });
		},
		sendMessage(): void {
			throw new Error("what a command prints must never reach the model of the session");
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
		/** Whether the user wants the panel: true unless the test programmes an answer, which is what a fresh engine says. */
		panelWanted: (): boolean => {
			calls.push({ method: "panelWanted", args: [] });
			const programmed = answers.panelWanted;
			return programmed === undefined ? true : (programmed as () => boolean)();
		},
		openMonitor: recorder("openMonitor"),
	} satisfies Engine;
	return { engine: engine as Engine, calls };
}

/**
 * Registers the command on a stand-in for `pi` over a stand-in for the engine. What the command
 * writes in print mode is collected in `written` instead of reaching the standard output. A test
 * hands in a `ui` to stand for the dialogs of the session, where it wants an answer asked.
 */
function setup(answers: Answers = {}, settings: Partial<WorkflowSettings> = {}) {
	const fake = fakePi();
	const { engine, calls } = fakeEngine(answers, settings);
	const written: string[] = [];
	registerSubflowCommand(fake as unknown as ExtensionAPI, engine, (pi, lines, mode) =>
		commandOutputFor(pi, lines, mode, (text) => {
			written.push(text);
		}),
	);
	const command = fake.commands.find((registered) => registered.name === "subflow");
	assert.ok(command !== undefined, "/subflow was not registered");
	/** Runs `/subflow` with its arguments in a mode, as pi does; in the terminal UI unless a test says otherwise. */
	const run = (
		args: string,
		mode: Mode = "tui",
		ui?: { confirm: (title: string, message: string) => Promise<boolean> },
	): Promise<void> =>
		Promise.resolve(command.options.handler(args, { mode, hasUI: ui !== undefined, ui } as ExtensionCommandContext));
	/** What the command printed, one list of lines per entry it appended. */
	const printed = (): string[][] => fake.entries.map((entry) => (entry.data as { lines: string[] }).lines);
	return { fake, engine, calls, run, printed, written };
}

/** A run of the fixtures: two phases, the first done, the second with one ask running and a question waiting. */
function record(id: string, createdAt: number, extra: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id,
		name: "修复 checkout 失败的测试",
		status: "running",
		createdAt: iso(createdAt),
		startedAt: iso(createdAt + 1_000),
		cwd: "/workspace",
		sessionId: "session-1",
		ownerPid: 4242,
		scriptPath: `/runs/${id}/drafts/fix-checkout-7f3a.workflow.ts`,
		originalPath: `/runs/${id}/original.ts`,
		effectivePath: `/runs/${id}/effective.ts`,
		scriptHash: "ab".repeat(32),
		source: { kind: "script" },
		options: { maxConcurrency: 8, mcp: false },
		limits: { timeoutMs: 1_800_000, maxToolCalls: 40, maxCost: 2 },
		worktreeAgents: [],
		spawns: 15,
		pausedMs: 0,
		phases: [
			{ index: 0, name: "调研每个改动文件", successors: [1], asks: 2, commands: 0, loop: false },
			{ index: 1, name: "修复剩余失败", successors: [], asks: 2, commands: 0, loop: false },
		],
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "active", entered: 1 },
		],
		steps: [
			{ id: 1, kind: "ask", phase: "调研每个改动文件", site: "L3C3", agent: "scout", label: "Look", state: "done" },
			{ id: 2, kind: "ask", phase: "调研每个改动文件", site: "L4C3", agent: "scout", label: "List", state: "done" },
			{
				id: 3,
				kind: "ask",
				phase: "修复剩余失败",
				site: "L5C3",
				agent: "fixer",
				label: "Fix",
				state: "running",
				activity: "bash npm test",
			},
			{ id: 4, kind: "ask", phase: "修复剩余失败", site: "L6C3", agent: "fixer", label: "Verify", state: "queued" },
		],
		agents: [{ key: "n-fixer-5e6f7a8b", name: "fixer", asks: 1, state: "running", activity: "bash npm test" }],
		logs: [],
		reports: [],
		artifacts: [{ id: "report", kind: "markdown", title: "最终报告.md", version: 1, primary: true, items: [] }],
		holes: [],
		questions: [QUESTION],
		usage: USAGE,
		notified: [`question:${QUESTION.id}`],
		...extra,
	};
}

/** A snapshot of the run in flight, made by the view of the terminal. */
const SNAPSHOT: RunSnapshot = runSnapshot(record(RUN_ID, T0), NOW);

/** The older run, stopped by the user a minute after it started. */
const OLD_TIME = T0 - 3_600_000;
const OLD: RunRecord = record(OLD_ID, OLD_TIME, {
	status: "stopped",
	stopReason: "user",
	endedAt: iso(OLD_TIME + 60_000),
	questions: [],
	notified: ["stopped@"],
	agents: [{ key: "n-fixer-5e6f7a8b", name: "fixer", asks: 1, state: "idle" }],
});

/** What `status` returns for the session of the fixtures. */
function statusOf(limits: SessionLimits = LIMITS): StatusSnapshot {
	return {
		version: 1,
		sessionId: "session-1",
		runs: [
			{
				runId: RUN_ID,
				name: "修复 checkout 失败的测试",
				source: "script",
				status: "running",
				phase: "修复剩余失败",
				phases: [],
				usage: USAGE,
				spawns: 15,
				maxConcurrency: 8,
				waiting: { questions: [QUESTION], holes: [] },
			},
			{
				runId: OLD_ID,
				name: "修复 checkout 失败的测试",
				source: "script",
				status: "stopped",
				stopReason: "user",
				phase: "",
				phases: [],
				usage: USAGE,
				spawns: 2,
				maxConcurrency: 8,
				waiting: { questions: [], holes: [] },
			},
		],
		limits,
		fleet: { version: 1, entries: [], totalActive: 1, omitted: 0 },
		asyncSnapshot: { version: 1, runs: [] },
	};
}

/** The lines of the summary of the session: its runs, then its limits. */
const SUMMARY = [
	"Workflow runs · this workspace · 1 going · 1 settled",
	`? running · 修复 checkout 失败的测试 · ${RUN_ID} · phase 修复剩余失败 · $0.42 · waiting for your answer`,
	`! stopped (user) · 修复 checkout 失败的测试 · ${OLD_ID} · $0.42`,
	LIMITS_LINE,
];

/** The usage, as the command lays it out: the written argument in a column of 23, then what it does. */
const usageLine = (written: string, meaning: string): string => `/subflow ${written.padEnd(23)} ${meaning}`.replace(/\s+$/, "");

/** The usage of the command, as it is printed for an argument it does not take, and for `help`. */
const USAGE_LINES = [
	usageLine("", "open the monitor, or a summary where there is none"),
	usageLine("list", "every run of this workspace, newest first"),
	usageLine("status [<id>]", "the limits of the session, and every run or one"),
	usageLine("stop <id>", "stop a run"),
	usageLine("resume <id>", "continue a paused run, or replay a stopped one"),
	usageLine("pause <id>", "hold a run: nothing new starts until it is resumed"),
	usageLine("discard <id>", "give up a stopped run for good, after you confirm it"),
	usageLine("steer <id> <message...>", "guide the one subagent of a run while it works"),
	usageLine("save <id> <name>", "store the script of a run as a saved workflow"),
	usageLine("run <name> [<args>]", "start a saved workflow by name, with its approval first"),
	usageLine("widget on|off", "show the live panel, or remove it; `widget expanded on|off` folds and expands its one run"),
	usageLine("doctor", "check that a run can work here"),
	usageLine("help", "this usage"),
];

describe("parseSubflowCommand", () => {
	it("reads every argument the command takes, whatever the spacing", () => {
		const cases: readonly (readonly [string, SubflowCommand])[] = [
			["", { kind: "monitor" }],
			["   ", { kind: "monitor" }],
			["list", { kind: "list" }],
			["status", { kind: "status" }],
			["status wf-4c1a9b7e2d30", { kind: "status", runId: "wf-4c1a9b7e2d30" }],
			["stop wf-4c1a9b7e2d30", { kind: "stop", runId: "wf-4c1a9b7e2d30" }],
			["resume wf-4c1a9b7e2d30", { kind: "resume", runId: "wf-4c1a9b7e2d30" }],
			["pause wf-4c1a9b7e2d30", { kind: "pause", runId: "wf-4c1a9b7e2d30" }],
			["discard wf-4c1a9b7e2d30", { kind: "discard", runId: "wf-4c1a9b7e2d30" }],
			["steer wf-4c1a9b7e2d30 keep the old limit", { kind: "steer", runId: "wf-4c1a9b7e2d30", message: "keep the old limit" }],
			["save wf-4c1a9b7e2d30 audit", { kind: "save", runId: "wf-4c1a9b7e2d30", name: "audit" }],
			["run audit", { kind: "run", name: "audit" }],
			['run audit {"region": "eu"}', { kind: "run", name: "audit", args: '{"region": "eu"}' }],
			["run audit b c", { kind: "run", name: "audit", args: "b c" }],
			["widget on", { kind: "widget", on: true }],
			["widget off", { kind: "widget", on: false }],
			["doctor", { kind: "doctor" }],
			["help", { kind: "help" }],
			["  status \t wf-4c1a9b7e2d30  ", { kind: "status", runId: "wf-4c1a9b7e2d30" }],
		];
		for (const [args, expected] of cases) {
			assert.deepEqual(parseSubflowCommand(args), expected, JSON.stringify(args));
		}
	});

	it("reads as unknown an argument it does not take, and one with too many or too few words", () => {
		const refused = [
			"agent list",
			"create",
			"LIST",
			"stop",
			"stop a b",
			"resume",
			"pause",
			"pause a b",
			"discard",
			"steer",
			"steer wf-4c1a9b7e2d30",
			"save",
			"save wf-4c1a9b7e2d30",
			"save a b c",
			"run",
			"widget",
			"widget maybe",
			"widget on now",
			"list extra",
			"status a b",
			"doctor extra",
			"help extra",
		];
		for (const args of refused) {
			assert.deepEqual(parseSubflowCommand(args), { kind: "unknown", args }, args);
		}
		assert.deepEqual(parseSubflowCommand("  agent list "), { kind: "unknown", args: "agent list" });
	});
});

describe("registerSubflowCommand", () => {
	it("registers /subflow once, with a description that says what it takes", () => {
		const { fake } = setup();
		assert.deepEqual(
			fake.commands.map((command) => command.name),
			["subflow"],
		);
		assert.match(
			fake.commands[0]?.options.description ?? "",
			/list, status \[<id>\], stop <id>, resume <id>, pause <id>, discard <id>/,
		);
	});

	it("opens the monitor in the terminal UI, and prints nothing", async () => {
		const { run, printed, calls } = setup({ openMonitor: () => undefined });
		await run("", "tui");
		assert.deepEqual(calls, [{ method: "openMonitor", args: [] }]);
		assert.deepEqual(printed(), []);
	});

	for (const mode of ["rpc", "json"] as const) {
		it(`prints a summary in the ${mode} mode, and opens nothing`, async () => {
			const { run, printed, calls } = setup({ status: statusOf() });
			await run("", mode);
			assert.deepEqual(calls, [{ method: "status", args: [] }]);
			assert.deepEqual(printed(), [SUMMARY]);
		});
	}

	it("prints a summary in print mode to the standard output of pi, appends no entry, and opens nothing", async () => {
		const { run, printed, written, calls } = setup({ status: statusOf() });
		await run("", "print");
		assert.deepEqual(calls, [{ method: "status", args: [] }]);
		assert.deepEqual(printed(), [], "nothing handles an entry in print mode");
		assert.deepEqual(written, [`${SUMMARY.join("\n")}\n`]);
	});

	it("prints in print mode what every other argument prints: the usage, list, status <id>, doctor, a stop, and a failure", async () => {
		const { run, printed, written } = setup({
			status: statusOf(),
			runs: [OLD],
			snapshot: { ok: true, data: runSnapshot(OLD, NOW) },
			doctor: [{ level: "ok", name: "pi child", message: "1.6.0" }],
			stop: () => {
				throw new Error("the engine is gone");
			},
		});
		await run("nonsense", "print");
		await run("list", "print");
		await run(`status ${OLD_ID}`, "print");
		await run("doctor", "print");
		await run(`stop ${OLD_ID}`, "print");
		assert.deepEqual(printed(), []);
		assert.equal(written.length, 5);
		assert.deepEqual(written[0], `${['✗ /subflow takes no "nonsense". Usage:', ...USAGE_LINES].join("\n")}\n`);
		assert.match(written[1] ?? "", /^Workflow runs · this workspace · 0 going · 1 settled · newest first\n/);
		assert.match(written[2] ?? "", new RegExp(`^! stopped \\(user\\) · .* · ${OLD_ID}`));
		assert.equal(written[3], "✓ pi child 1.6.0\n");
		assert.equal(written[4], "✗ /subflow failed: the engine is gone\n");
	});

	it("prints the usage for help, and nothing is called", async () => {
		const { run, printed, calls } = setup({ status: statusOf() });
		await run("help");
		assert.deepEqual(calls, []);
		assert.deepEqual(printed(), [["Usage:", ...USAGE_LINES]]);
	});

	it("prints through commandOutput alone: one entry of the package, and no message to the model", async () => {
		const { run, fake } = setup({ status: statusOf() });
		await run("status");
		assert.deepEqual(fake.entries, [{ customType: OUTPUT_ENTRY_TYPE, data: { lines: SUMMARY } }]);
	});

	it("prints the limits of the session with status, and says when a spawn budget is unlimited", async () => {
		const { run, printed } = setup({ status: statusOf({ ...LIMITS, maxSpawnsPerSession: 0, remainingSpawns: null }) });
		await run("status");
		assert.deepEqual(printed(), [
			[...SUMMARY.slice(0, 3), "Limits: asks 3 of 8 in flight · runs 1 of 8 active · spawns 12 used, no limit"],
		]);
	});

	it("prints the run next to the limits for status with an id", async () => {
		const { run, printed, calls } = setup({ snapshot: { ok: true, data: SNAPSHOT }, status: statusOf() });
		await run(`status ${RUN_ID}`);
		assert.deepEqual(calls, [
			{ method: "snapshot", args: [RUN_ID] },
			{ method: "status", args: [] },
		]);
		const { limit, used } = SNAPSHOT.run.budgets.timeout;
		assert.deepEqual(printed(), [
			[
				`? running · 修复 checkout 失败的测试 · ${RUN_ID} · waiting for your answer`,
				`  ${spanText(graphLine(SNAPSHOT.phases, 100))}`,
				`  3m 12s · 1/2 phases · 2/4 asks · ↑1.2M ↓86k · $0.42 of $2.00 · ${formatDuration((limit ?? 0) - used)} left of ${formatDuration(limit ?? 0)}`,
				`  script /runs/${RUN_ID}/drafts/fix-checkout-7f3a.workflow.ts · model of the session · 8 asks at a time`,
				"  subagents: fixer (running: bash npm test)",
				`  question ${QUESTION.id} from fixer: ${QUESTION.question}`,
				"  artifacts: 最终报告.md",
				LIMITS_LINE,
			],
		]);
	});

	it("prints why status with an id cannot show the run, and asks for nothing else", async () => {
		const { run, printed, calls } = setup({
			snapshot: { ok: false, code: "unknown_run", message: `This session knows no run ${RUN_ID}.` },
		});
		await run(`status ${RUN_ID}`);
		assert.deepEqual(calls, [{ method: "snapshot", args: [RUN_ID] }]);
		assert.deepEqual(printed(), [[`✗ unknown_run: This session knows no run ${RUN_ID}.`]]);
	});

	it("prints every run of the workspace with list, newest first", async () => {
		const { run, printed, calls } = setup({ runs: [OLD, record(RUN_ID, T0)] });
		await run("list");
		assert.deepEqual(calls, [{ method: "runs", args: [] }]);
		const [title, ...rows] = printed()[0] ?? [];
		assert.equal(title, "Workflow runs · this workspace · 1 going · 1 settled · newest first");
		// How long a run in flight has been going is read from the clock, so that field is not compared.
		assert.match(
			rows[0] ?? "",
			new RegExp(
				`^\\? running · 修复 checkout 失败的测试 · ${RUN_ID} · 1/2 phases · 2/4 asks · [^·]+ · \\$0\\.42 · waiting for your answer$`,
			),
		);
		assert.equal(rows[1], `! stopped (user) · 修复 checkout 失败的测试 · ${OLD_ID} · 1/2 phases · 2/4 asks · 59s · $0.42`);
	});

	it("says with list that there is no run", async () => {
		const { run, printed } = setup({ runs: [] });
		await run("list");
		assert.deepEqual(printed(), [["Workflow runs · this workspace · 0 going · 0 settled · newest first"]]);
	});

	it("stops, resumes, and pauses a run through the engine, and prints what came of it", async () => {
		const { run, printed, calls } = setup({
			stop: { ok: true, data: { runId: RUN_ID, status: "stopped" } },
			resume: { ok: false, code: "unknown_run", message: `This session knows no run ${RUN_ID}.` },
			pause: { ok: true, data: { runId: RUN_ID, status: "paused" } },
		});
		await run(`  stop   ${RUN_ID} `);
		await run(`resume ${RUN_ID}`);
		await run(`pause ${RUN_ID}`);
		assert.deepEqual(calls, [
			{ method: "stop", args: [{ runId: RUN_ID }] },
			{ method: "resume", args: [{ runId: RUN_ID }] },
			{ method: "pause", args: [{ runId: RUN_ID }] },
		]);
		assert.deepEqual(printed(), [
			[`✓ Run ${RUN_ID} is stopped.`],
			[`✗ unknown_run: This session knows no run ${RUN_ID}.`],
			[`✓ Run ${RUN_ID} is paused. Nothing new starts until it is resumed.`],
		]);
	});

	it("says when a stop discarded a run because nothing drove it", async () => {
		const { run, printed, calls } = setup({
			stop: { ok: true, data: { runId: RUN_ID, status: "stopped", stopReason: "discard" } },
		});
		await run(`stop ${RUN_ID}`);
		assert.deepEqual(calls, [{ method: "stop", args: [{ runId: RUN_ID }] }]);
		assert.deepEqual(printed(), [[`✓ Run ${RUN_ID} is stopped. Nothing drove it, so it is discarded.`]]);
	});

	it("discards a stopped run after the user confirms it", async () => {
		const { run, printed, calls } = setup({
			discard: { ok: true, data: { runId: OLD_ID, status: "stopped", stopReason: "user" } },
		});
		await run(`discard ${OLD_ID}`, "tui", { confirm: async () => true });
		assert.deepEqual(calls, [{ method: "discard", args: [{ runId: OLD_ID }] }]);
		assert.deepEqual(printed(), [
			[
				`✓ Run ${OLD_ID} is stopped with the stop reason "user". It is not resumed when a session starts, and its artifacts stay until retention deletes the run.`,
			],
		]);
	});

	it("discards nothing when the user declines, and asks nothing of the engine", async () => {
		const { run, printed, calls } = setup({
			discard: { ok: true, data: { runId: OLD_ID, status: "stopped", stopReason: "user" } },
		});
		await run(`discard ${OLD_ID}`, "tui", { confirm: async () => false });
		assert.deepEqual(calls, []);
		assert.deepEqual(printed(), [[`Nothing was discarded: run ${OLD_ID} stays as it is.`]]);
	});

	it("refuses a discard in plain text where no dialog can be shown, and calls nothing", async () => {
		const refusal = [
			"✗ Discarding needs an answer, and no dialog can be shown here.",
			"Stop the run instead with /subflow stop, which asks nothing: a run nothing drives is not started again when a session starts.",
		];
		const printed = setup({ discard: { ok: true, data: { runId: OLD_ID, status: "stopped", stopReason: "user" } } });
		await printed.run(`discard ${OLD_ID}`, "print");
		assert.deepEqual(printed.calls, []);
		assert.deepEqual(printed.printed(), []);
		assert.deepEqual(printed.written, [`${refusal.join("\n")}\n`]);

		const streamed = setup({ discard: { ok: true, data: { runId: OLD_ID, status: "stopped", stopReason: "user" } } });
		await streamed.run(`discard ${OLD_ID}`, "json");
		assert.deepEqual(streamed.calls, []);
		assert.deepEqual(streamed.printed(), [refusal]);
	});

	it("steers the one subagent of a run through the engine, as workflow_steer does with the mode steer", async () => {
		const { run, printed, calls } = setup({
			snapshot: { ok: true, data: SNAPSHOT },
			steer: { ok: true, data: { state: "delivered" } },
		});
		await run(`steer ${RUN_ID} keep the old limit`);
		assert.deepEqual(calls, [
			{ method: "snapshot", args: [RUN_ID] },
			{ method: "steer", args: [{ runId: RUN_ID, agent: "fixer", message: "keep the old limit", mode: "steer" }] },
		]);
		assert.deepEqual(printed(), [[`✓ The subagent fixer of run ${RUN_ID} has the message now.`]]);
	});

	it("says where a steered message waits when it is not delivered at once, and what refused it", async () => {
		const queued = setup({
			snapshot: { ok: true, data: SNAPSHOT },
			steer: { ok: true, data: { state: "queued" } },
		});
		await queued.run(`steer ${RUN_ID} try the new config`);
		assert.deepEqual(queued.printed(), [
			[`✓ The subagent fixer of run ${RUN_ID} was idle, so it gets the message with its next ask.`],
		]);

		const missed = setup({
			snapshot: { ok: true, data: SNAPSHOT },
			steer: { ok: true, data: { state: "missed" } },
		});
		await missed.run(`steer ${RUN_ID} try the new config`);
		assert.deepEqual(missed.printed(), [
			[
				`✓ The subagent fixer of run ${RUN_ID} could not be reached: it has no running ask and no next ask to hold the message for.`,
			],
		]);

		const refused = setup({
			snapshot: { ok: false, code: "unknown_run", message: `This session knows no run ${RUN_ID}.` },
		});
		await refused.run(`steer ${RUN_ID} try the new config`);
		assert.deepEqual(refused.calls, [{ method: "snapshot", args: [RUN_ID] }]);
		assert.deepEqual(refused.printed(), [[`✗ unknown_run: This session knows no run ${RUN_ID}.`]]);
	});

	it("refuses to steer a run with no subagent, and names the subagents of a run that has several", async () => {
		const none = setup({ snapshot: { ok: true, data: runSnapshot(record(RUN_ID, T0, { agents: [] }), NOW) } });
		await none.run(`steer ${RUN_ID} try the new config`);
		assert.deepEqual(none.printed(), [[`✗ Run ${RUN_ID} has no subagent to steer.`]]);

		const several = setup({
			snapshot: {
				ok: true,
				data: runSnapshot(
					record(RUN_ID, T0, {
						agents: [
							{ key: "n-fixer-5e6f7a8b", name: "fixer", asks: 1, state: "running" },
							{ key: "n-scout-1a2b3c4d", name: "scout", asks: 1, state: "idle" },
						],
					}),
					NOW,
				),
			},
		});
		await several.run(`steer ${RUN_ID} try the new config`);
		assert.deepEqual(several.printed(), [
			[`✗ Run ${RUN_ID} has 2 subagents ("fixer", "scout"); steer one of them from the monitor, or with workflow_steer.`],
		]);
	});

	it("saves the script of a run as a named workflow through the engine, which compiles and stores it", async () => {
		const directory = mkdtempSync(join(tmpdir(), "subflow-save-"));
		try {
			const scriptPath = join(directory, "fix-checkout.workflow.ts");
			writeFileSync(scriptPath, 'phase("One");\nlog("Reviewing.");\n');
			const { run, printed, calls } = setup({
				snapshot: { ok: true, data: runSnapshot(record(RUN_ID, T0, { scriptPath }), NOW) },
				save: { ok: true, data: { name: "audit", scope: "project", path: scriptPath } },
			});
			await run(`save ${RUN_ID} audit`);
			assert.deepEqual(calls, [
				{ method: "snapshot", args: [RUN_ID] },
				{
					method: "save",
					args: [
						{
							name: "audit",
							scope: "project",
							description: `The script of run ${RUN_ID}, saved with /subflow save.`,
							script: 'phase("One");\nlog("Reviewing.");\n',
						},
					],
				},
			]);
			assert.deepEqual(printed(), [[`✓ Saved workflow audit (project) at ${scriptPath}.`, "Start it with /subflow run audit."]]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("refuses to save a name the store holds already, and a run that has no script of its own", async () => {
		const directory = mkdtempSync(join(tmpdir(), "subflow-save-"));
		try {
			const scriptPath = join(directory, "fix-checkout.workflow.ts");
			writeFileSync(scriptPath, 'phase("One");\n');
			const stored = setup({
				snapshot: { ok: true, data: runSnapshot(record(RUN_ID, T0, { scriptPath }), NOW) },
				save: {
					ok: false,
					code: "invalid_params",
					message: `A file stands at /workspace/.pi/subflows/audit.workflow.ts already.`,
				},
			});
			await stored.run(`save ${RUN_ID} audit`);
			assert.deepEqual(stored.printed(), [
				["✗ invalid_params: A file stands at /workspace/.pi/subflows/audit.workflow.ts already."],
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}

		const unreadable = setup({
			snapshot: { ok: true, data: runSnapshot(record(RUN_ID, T0, { scriptPath: "/gone/workflow.ts" }), NOW) },
		});
		await unreadable.run(`save ${RUN_ID} audit`);
		assert.deepEqual(unreadable.calls, [{ method: "snapshot", args: [RUN_ID] }]);
		assert.match(unreadable.printed()[0]?.[0] ?? "", /^✗ The script of the run, at \/gone\/workflow\.ts, cannot be read/);

		const delegation = setup({
			snapshot: { ok: true, data: runSnapshot(record(RUN_ID, T0, { source: { kind: "delegate" } }), NOW) },
		});
		await delegation.run(`save ${RUN_ID} audit`);
		assert.deepEqual(delegation.printed(), [[`✗ Run ${RUN_ID} was a delegation, which has no script to save.`]]);

		const saved = setup({
			snapshot: {
				ok: true,
				data: runSnapshot(record(RUN_ID, T0, { source: { kind: "saved", name: "deploy" } }), NOW),
			},
		});
		await saved.run(`save ${RUN_ID} audit`);
		assert.deepEqual(saved.printed(), [[`✗ Run ${RUN_ID} came from the saved workflow "deploy"; it is saved already.`]]);
	});

	it("starts a saved workflow through the engine, which asks for the approval of the user first", async () => {
		const { run, printed, calls } = setup({
			createWorkflow: { ok: true, data: { runId: RUN_ID, status: "running" } },
		});
		await run("run audit");
		assert.deepEqual(calls, [{ method: "createWorkflow", args: [{ name: "audit", origin: { kind: "saved", name: "audit" } }] }]);
		assert.deepEqual(printed(), [[`✓ Run ${RUN_ID} is running.`]]);
	});

	it("passes the arguments of a saved workflow as the JSON object they are, and refuses what is not one", async () => {
		const started = setup({
			createWorkflow: { ok: true, data: { runId: RUN_ID, status: "running" } },
		});
		await started.run('run audit {"region": "eu"}');
		assert.deepEqual(started.calls, [
			{
				method: "createWorkflow",
				args: [{ name: "audit", origin: { kind: "saved", name: "audit", args: { region: "eu" } } }],
			},
		]);

		for (const [args, raw] of [
			["run audit {nope", "{nope"],
			["run audit [1]", "[1]"],
			["run audit 42", "42"],
		] as const) {
			const refused = setup({ createWorkflow: { ok: true, data: { runId: RUN_ID, status: "running" } } });
			await refused.run(args);
			assert.deepEqual(refused.calls, [], args);
			assert.deepEqual(refused.printed(), [
				[`✗ The arguments of a saved workflow are one JSON object; this is not: ${raw}`, ...USAGE_LINES],
			]);
		}
	});

	it("removes and shows the live panel with widget while a run goes on, and says so as it is", async () => {
		const going = setup({ setPanel: () => undefined, limits: LIMITS });
		await going.run("widget off");
		await going.run("widget on");
		await going.run("widget off", "rpc");
		assert.deepEqual(going.printed(), [
			["Live panel removed."],
			["Live panel shown."],
			["The live panel exists in the terminal UI alone; nothing is shown here."],
		]);

		// No run goes on: the panel is on, and nothing is shown.
		const idle = setup({ setPanel: () => undefined, limits: { ...LIMITS, activeRuns: 0 } });
		await idle.run("widget on");
		await idle.run("widget off");
		assert.deepEqual(idle.printed(), [
			["Live panel on. It shows while a run goes on, and no run goes on now."],
			["Live panel off. No run goes on, so none was shown."],
		]);

		// The setting turns the panel off altogether.
		const hidden = setup({ setPanel: () => undefined }, { widget: false });
		await hidden.run("widget on");
		assert.deepEqual(hidden.printed(), [
			["! The live panel stays off: `widget` is false in the subflow settings. Turn it on there to see the panel."],
		]);

		// Outside the terminal UI nothing can be shown, whatever the setting and the runs say.
		const printed = setup({ setPanel: () => undefined, limits: LIMITS }, { widget: false });
		await printed.run("widget on", "print");
		assert.deepEqual(printed.written, ["✗ The live panel exists in the terminal UI alone; nothing is shown here.\n"]);
		assert.deepEqual(printed.printed(), []);
	});

	it("folds and expands the panel of the one run with widget expanded, while a run goes on, and says so as it is", async () => {
		const going = setup({ setPanelExpanded: () => undefined, limits: LIMITS });
		await going.run("widget expanded on");
		await going.run("widget expanded off");
		assert.deepEqual(going.printed(), [
			["Live panel expanded: the one run shows every live item on a line of its own."],
			["Live panel folded back to the glance."],
		]);

		// Several runs keep a compact block each: the form belongs to a single run, and the line says so.
		const several = setup({ setPanelExpanded: () => undefined, limits: { ...LIMITS, activeRuns: 3 } });
		await several.run("widget expanded on");
		assert.deepEqual(several.printed(), [
			["The one run of the panel is expanded from now on; with 3 runs the panel keeps a compact block each."],
		]);

		// The setting turns the panel off altogether, and outside the terminal UI there is no panel at all.
		const hidden = setup({ setPanelExpanded: () => undefined }, { widget: false });
		await hidden.run("widget expanded on");
		await hidden.run("widget expanded off", "rpc");
		assert.deepEqual(hidden.printed(), [
			["! The live panel stays off: `widget` is false in the subflow settings. Turn it on there to see the panel."],
			["The live panel exists in the terminal UI alone; nothing is shown here."],
		]);

		// Anything else after `widget` is a usage, and nothing is called.
		for (const args of ["widget expanded", "widget expanded on now", "widget wider on"] as const) {
			const refused = setup({ setPanelExpanded: () => undefined });
			await refused.run(args);
			assert.deepEqual(refused.calls, [], args);
			assert.equal(refused.printed().length, 1, args);
			assert.match(refused.printed()[0]?.[0] ?? "", /takes no/, args);
		}
	});

	it("calls the engine with the form it prints, and says the panel shows it once it shows at all", async () => {
		const going = setup({ setPanelExpanded: () => undefined, limits: LIMITS, panelWanted: () => true });
		await going.run("widget expanded off");
		await going.run("widget expanded on");
		assert.deepEqual(
			going.calls.filter((call) => call.method === "setPanelExpanded").map((call) => call.args),
			[[false], [true]],
			"the form the engine is given is the one the command printed",
		);

		// No run goes on: the form is set, and the line says when it shows.
		const idle = setup({ setPanelExpanded: () => undefined, limits: { ...LIMITS, activeRuns: 0 }, panelWanted: () => true });
		await idle.run("widget expanded on");
		await idle.run("widget expanded off");
		assert.deepEqual(idle.printed(), [
			["Live panel expanded from now on. It shows while a run goes on, and no run goes on now."],
			["Live panel folded back to the glance. It shows while a run goes on, and no run goes on now."],
		]);

		// The user removed the panel: the form waits for `widget on`.
		const removed = setup({ setPanelExpanded: () => undefined, limits: LIMITS, panelWanted: () => false });
		await removed.run("widget expanded on");
		assert.deepEqual(removed.printed(), [
			["Live panel expanded from now on. It shows once `widget on` puts it back and a run goes on."],
		]);
	});

	it("writes what it prints in print mode to the standard output of the process itself, and keeps the standard output of json mode free of text", async () => {
		// A process of its own, as pi in print mode is: nothing of the test runner shares its output.
		const entry = join(import.meta.dirname, "..", "command.ts");
		const script = (mode: "print" | "json"): string =>
			[
				`const { registerSubflowCommand } = await import(${JSON.stringify(entry)});`,
				"const commands = new Map();",
				'const pi = { registerCommand: (name, options) => commands.set(name, options), appendEntry: (type, data) => process.stderr.write("ENTRY " + JSON.stringify([type, data]) + String.fromCharCode(10)), sendMessage() { throw new Error("nothing may reach the model"); } };',
				'const engine = { status: () => ({ version: 1, sessionId: "session-1", runs: [], limits: { maxConcurrentAsks: 8, activeAsks: 0, maxActiveRuns: 8, activeRuns: 0, maxSpawnsPerRun: 128, maxSpawnsPerSession: 0, usedSpawns: 0, remainingSpawns: null }, fleet: { version: 1, entries: [], totalActive: 0, omitted: 0 }, asyncSnapshot: { version: 1, runs: [] } }) };',
				"registerSubflowCommand(pi, engine);",
				`await commands.get("subflow").handler("status", { mode: ${JSON.stringify(mode)} });`,
			].join("\n");
		const inAProcess = (mode: "print" | "json"): Promise<{ stdout: string; stderr: string }> =>
			new Promise((resolve, reject) => {
				execFile(process.execPath, ["--no-warnings", "--input-type=module", "-e", script(mode)], (error, stdout, stderr) => {
					if (error !== null) reject(new Error(`the process ended with ${error.code}: ${stderr}`));
					else resolve({ stdout, stderr });
				});
			});
		const expected =
			"Workflow runs · this workspace · 0 going · 0 settled\nLimits: asks 0 of 8 in flight · runs 0 of 8 active · spawns 0 used, no limit\n";

		const printed = await inAProcess("print");
		assert.equal(printed.stdout, expected, "the lines are the standard output of the process");
		assert.equal(printed.stderr, "", "nothing is appended in print mode");
		const streamed = await inAProcess("json");
		assert.equal(streamed.stdout, "", "the standard output of json mode carries no text");
		assert.match(streamed.stderr, /^ENTRY \["pi-subflow-output",\{"lines":\[.*\]\}\]\n$/, "the entry goes out as ever");
	});

	it("prints one line of the doctor for every line the engine found", async () => {
		const lines: DoctorLine[] = [
			{ level: "ok", name: "pi child", message: "1.6.0" },
			{
				level: "fail",
				name: "sandbox",
				message: "the QuickJS engine did not start",
				fix: "Reinstall the package with its dependencies (npm install) and reload.",
			},
			{
				level: "warning",
				name: "agent definitions",
				message:
					"/project/.pi/agents/judge.md cannot be used: `description` is missing; it must say in one paragraph what the agent does.",
				fix: "Fix the file by hand: a definition has a version of 1, a name equal to its file name, and a description.",
			},
		];
		const { run, printed, calls } = setup({ doctor: lines });
		await run("doctor");
		assert.deepEqual(calls, [{ method: "doctor", args: [] }]);
		assert.deepEqual(printed(), [lines.map(formatDoctorLine)]);
		assert.deepEqual(printed(), [
			[
				"✓ pi child 1.6.0",
				"✗ sandbox: the QuickJS engine did not start → Reinstall the package with its dependencies (npm install) and reload.",
				"! /project/.pi/agents/judge.md cannot be used: `description` is missing; it must say in one paragraph what the agent does. → Fix the file by hand: a definition has a version of 1, a name equal to its file name, and a description.",
			],
		]);
	});
});

describe("an argument /subflow does not take", () => {
	it("is refused with the usage, and nothing is called", async () => {
		const { run, printed, calls } = setup({ status: statusOf() });
		await run("bogus");
		await run("stop");
		await run("", "rpc");
		assert.deepEqual(calls, [{ method: "status", args: [] }]);
		assert.deepEqual(printed(), [
			['✗ /subflow takes no "bogus". Usage:', ...USAGE_LINES],
			['✗ /subflow takes no "stop". Usage:', ...USAGE_LINES],
			SUMMARY,
		]);
	});

	it("is told where agent definitions live when it names an agent", async () => {
		const { run, printed, calls } = setup();
		await run("agent list");
		assert.deepEqual(calls, []);
		assert.deepEqual(printed(), [
			[
				'✗ /subflow takes no "agent list". Usage:',
				...USAGE_LINES,
				"Agent definitions have a command of their own: /agent list, /agent show <name>.",
			],
		]);
	});
});

describe("what the engine throws", () => {
	it("is printed as a failing line and reaches nobody else", async () => {
		const { run, printed, fake } = setup({
			status: (): never => {
				throw new Error("the store is gone");
			},
		});
		await run("status");
		assert.deepEqual(printed(), [["✗ /subflow failed: the store is gone"]]);
		assert.deepEqual(
			fake.entries.map((entry) => entry.customType),
			[OUTPUT_ENTRY_TYPE],
		);
	});
});
