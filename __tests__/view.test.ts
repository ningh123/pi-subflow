import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { CompiledScript, ScriptSource } from "../compiler/types.ts";
import { DEFAULT_SETTINGS, type WorkflowSettings } from "../settings.ts";
import {
	agentViews,
	effectiveModel,
	effectiveThinking,
	type PhaseView,
	phaseViews,
	planView,
	runSnapshot,
	runSummary,
	runView,
	type StepView,
	stepViews,
} from "../tui/view.ts";
import type { AgentRecord, PhaseNode, RunRecord, StepRecord, StepState } from "../types.ts";

/** The start of the fixture, and the moment every view is made for. */
const T0 = Date.UTC(2026, 10, 24, 3, 0, 0);
const NOW = T0 + 193_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const SCRIPT_PATH = "/runs/wf-4c1a9b7e2d30/drafts/fix-checkout-7f3a.workflow.ts";

/** The five phases of the display fixture: the fourth loops back to the third. */
const PHASES: PhaseNode[] = [
	{ index: 0, name: "调研每个改动文件", successors: [1], asks: 6, commands: 1, loop: false },
	{ index: 1, name: "实现修复", successors: [2], asks: 3, commands: 1, loop: false },
	{ index: 2, name: "Check that the tests still pass", successors: [3], asks: 0, commands: 1, loop: false },
	{ index: 3, name: "修复剩余失败", successors: [2, 4], asks: 4, commands: 0, loop: true },
	{ index: 4, name: "汇总并产出最终报告", successors: [], asks: 1, commands: 0, loop: false },
];

function ask(id: number, phase: string, agent: string, state: StepState, extra: Partial<StepRecord> = {}): StepRecord {
	return { id, kind: "ask", phase, site: `L${id}C3`, agent, label: `Task ${id} of ${agent}`, state, ...extra };
}

function command(id: number, phase: string, label: string): StepRecord {
	return { id, kind: "run", phase, site: `L${id}C3`, label, state: "done" };
}

/** One ask of the first three phases for every ask they own, all finished. */
const EARLY_STEPS: StepRecord[] = [
	...[1, 2, 3, 4, 5, 6].map((id) => ask(id, "调研每个改动文件", "scout", "done")),
	command(7, "调研每个改动文件", "npm test"),
	...[8, 9, 10].map((id) => ask(id, "实现修复", "fixer", "done")),
	command(11, "实现修复", "npx tsc --noEmit"),
	command(12, "Check that the tests still pass", "npm test"),
];

/** The steps of the phase in flight: two finished, four running, one queued. */
const LATE_STEPS: StepRecord[] = [
	ask(13, "修复剩余失败", "scout", "done", {
		usage: { input: 30_000, output: 4_100, cacheRead: 0, cacheWrite: 0, cost: 0.1, turns: 7 },
		toolCalls: 7,
	}),
	ask(14, "修复剩余失败", "fixer", "failed", {
		usage: { input: 9_300, output: 2_200, cacheRead: 0, cacheWrite: 0, cost: 0.05, turns: 40 },
		toolCalls: 40,
		error: "BudgetExceeded: 40 tool calls",
	}),
	ask(15, "修复剩余失败", "fixer", "running", { startedAt: NOW - 64_000, activity: "bash npm test -- coupon" }),
	ask(16, "修复剩余失败", "reviewer", "running", { startedAt: NOW - 42_000, activity: "read src/checkout.ts" }),
	ask(17, "修复剩余失败", "writer", "running", { startedAt: NOW - 31_000, activity: "edit docs/changelog.md" }),
	ask(18, "修复剩余失败", "scout", "queued"),
];

/** A run in flight: the numbers of every display mockup. */
function record(extra: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id: "wf-4c1a9b7e2d30",
		name: "修复 checkout 失败的测试",
		status: "running",
		createdAt: iso(T0),
		startedAt: iso(T0 + 1_000),
		cwd: "/Users/ning/Developer/ningh123/pi-workflow",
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
		phases: PHASES,
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "done", entered: 1 },
			{ index: 2, state: "done", entered: 3 },
			{ index: 3, state: "active", entered: 2 },
		],
		steps: [...EARLY_STEPS, ...LATE_STEPS],
		agents: [
			{ key: "n-scout-1a2b3c4d", name: "scout", asks: 6, state: "running", activity: "grep 'retryCount <' src" },
			{ key: "n-fixer-5e6f7a8b", name: "fixer", asks: 5, state: "running", activity: "bash npm test -- coupon" },
		],
		logs: [{ at: NOW - 96_000, phase: "修复剩余失败", message: "fixer: BudgetExceeded after 40 tool calls (ask #11)" }],
		reports: [{ at: NOW - 150_000, phase: "调研每个改动文件", tag: "risk", item: { file: "src/checkout.ts", line: 88 } }],
		artifacts: [
			{ id: "review-metrics", kind: "metrics", title: "Review metrics", version: 1, primary: false, items: [] },
			{
				id: "final-report",
				kind: "markdown",
				title: "最终报告.md",
				version: 1,
				path: "artifacts/final-report.md",
				primary: true,
				items: [],
			},
		],
		holes: [
			{
				id: "hole#3d9a1b7c",
				site: "L27C5",
				name: "pickFixStrategy",
				typeName: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
				prompt: "Decide which failing test to fix next and fix it.",
				line: 27,
				column: 5,
				bindings: [{ name: "files", type: "string[]" }],
				status: "waiting",
				reaches: 1,
			},
		],
		questions: [],
		usage: { input: 1_236_000, output: 86_200, cacheRead: 0, cacheWrite: 0, cost: 0.42, turns: 80 },
		notified: [],
		...extra,
	};
}

/** The record of the fixture with neither a question nor a hole waiting. */
const PLAIN: RunRecord = record({ holes: [] });

/** A script as the analyzer left it. */
function script(extra: Partial<CompiledScript> = {}): CompiledScript {
	return {
		js: "await phase('调研每个改动文件');",
		sourceMap: { version: 3, sources: [SCRIPT_PATH], names: [], mappings: "" },
		preludeLines: 0,
		schemas: {},
		phases: PHASES.map((node) => ({ ...node })),
		commands: ["npm test", "npx tsc --noEmit", "git status --porcelain"],
		holes: [],
		agentNames: ["scout", "fixer"],
		agentRefs: [{ name: "reviewer", line: 18, column: 9 }],
		models: [],
		askCount: 14,
		scriptHash: "ab".repeat(32),
		...extra,
	};
}

const SOURCE: ScriptSource = { text: "await phase('调研每个改动文件');", path: SCRIPT_PATH };

/** The tools of a subagent on the platform the tests run on: Windows gets `powershell` on top. */
const onThisPlatform = (tools: readonly string[]): string[] =>
	process.platform === "win32" ? [...tools, "powershell"] : [...tools];
const SETTINGS: WorkflowSettings = { ...DEFAULT_SETTINGS };

describe("runView", () => {
	it("carries the run, its name cleaned to one line, and the time it has been going", () => {
		const view = runView({ ...PLAIN, name: "修复 checkout\n\u001b[31m失败的测试" }, NOW);
		assert.equal(view.id, "wf-4c1a9b7e2d30");
		assert.equal(view.name, "修复 checkout 失败的测试");
		assert.equal(view.status, "running");
		assert.equal(view.startedAt, T0 + 1_000);
		assert.equal(view.elapsedMs, 192_000);
		assert.equal(view.model, "");
		assert.equal(view.maxConcurrency, 8);
		assert.deepEqual(view.source, { kind: "script", label: SCRIPT_PATH });
		assert.deepEqual(view.usage, { input: 1_236_000, output: 86_200, costUsd: 0.42 });
		assert.equal(view.waiting, "none");
		assert.equal(view.stopReason, undefined);
		assert.equal(view.error, undefined);
		assert.equal(view.resumedFrom, undefined);
		assert.equal(view.amendedFrom, undefined);
		assert.equal(view.retryIn, undefined);
	});

	it("leaves out of the elapsed time every pause, the finished ones and the one going on", () => {
		assert.equal(runView(record({ pausedMs: 30_000 }), NOW).elapsedMs, 162_000);
		const paused = record({ pausedMs: 30_000, pausedAt: T0 + 150_000, status: "paused" });
		assert.equal(runView(paused, NOW).elapsedMs, 119_000);
		// While the run is held the figure stands still.
		assert.equal(runView(paused, T0 + 600_000).elapsedMs, 119_000);
	});

	it("stops the clock at the end of a settled run, whatever the time now", () => {
		const ended = record({ status: "completed", endedAt: iso(T0 + 250_000), pausedMs: 20_000 });
		assert.equal(runView(ended, NOW).elapsedMs, 229_000);
		assert.equal(runView(ended, T0 + 9_000_000).elapsedMs, 229_000);
		// A pause left in the record of an ended run holds nothing.
		assert.equal(runView({ ...ended, pausedAt: T0 + 100_000 }, NOW).elapsedMs, 229_000);
	});

	it("is never negative, whatever the record says", () => {
		// Paused for longer than it has been going, and ended before it started.
		assert.equal(runView(record({ pausedMs: 900_000 }), NOW).elapsedMs, 0);
		assert.equal(runView(record({ status: "completed", endedAt: iso(T0) }), NOW).elapsedMs, 0);
	});

	it("is zero before the start and for a time it cannot read", () => {
		const notStarted = record({ status: "running", startedAt: undefined });
		assert.equal(runView(notStarted, NOW).elapsedMs, 0);
		assert.equal(runView(notStarted, NOW).startedAt, undefined);
		const unreadable = record({ startedAt: "yesterday" });
		assert.equal(runView(unreadable, NOW).startedAt, undefined);
		assert.equal(runView(unreadable, NOW).elapsedMs, 0);
		assert.equal(runView(record({ endedAt: "soon" }), NOW).elapsedMs, 192_000);
	});

	it("says what holds the run up: a question nobody answered, a hole that waits, or a step the provider sent away", () => {
		const question = {
			id: "q-8f2c1a",
			askId: "ask-15",
			agent: "fixer",
			question: "Keep 3 attempts?",
			evidence: "",
			askedAt: NOW - 62_000,
		};
		const provider = record({ holes: [], steps: [...EARLY_STEPS, ask(15, "修复剩余失败", "fixer", "waiting-provider")] });
		assert.equal(runView(provider, NOW).waiting, "provider");
		assert.equal(runView(record(), NOW).waiting, "hole");
		assert.equal(runView(record({ questions: [question] }), NOW).waiting, "answer");
		// The answer outranks the hole, and the hole the provider.
		assert.equal(runView({ ...provider, holes: record().holes }, NOW).waiting, "hole");
		assert.equal(runView({ ...provider, questions: [question], holes: record().holes }, NOW).waiting, "answer");
		const answered = record({ holes: [], questions: [{ ...question, answeredAt: NOW - 1000, answer: "Keep 3." }] });
		assert.equal(runView(answered, NOW).waiting, "none");
		const filled = record({ holes: [{ ...record().holes[0], status: "filled" }] });
		assert.equal(runView(filled, NOW).waiting, "none");
	});

	it("waits for nothing while the run is paused or settled", () => {
		const question = {
			id: "q-8f2c1a",
			askId: "ask-15",
			agent: "fixer",
			question: "Keep 3 attempts?",
			evidence: "",
			askedAt: NOW - 62_000,
		};
		assert.equal(runView(record({ status: "paused", questions: [question] }), NOW).waiting, "none");
		assert.equal(runView(record({ status: "stopped", questions: [question] }), NOW).waiting, "none");
	});

	it("carries why the run stopped, the error cleaned to one line, and what it was resumed or amended from", () => {
		const view = runView(
			record({
				status: "stopped",
				stopReason: "budget",
				resumedFrom: "wf-111111111111",
				importedFrom: "wf-222222222222",
				error: { name: "Budget\nExceeded", message: "max cost \u001b[31m$2.00 reached", location: "L18:C9" },
			}),
			NOW,
		);
		assert.equal(view.status, "stopped");
		assert.equal(view.stopReason, "budget");
		assert.deepEqual(view.error, { name: "Budget Exceeded", message: "max cost $2.00 reached", location: "L18:C9" });
		assert.equal(view.resumedFrom, "wf-111111111111");
		assert.equal(view.amendedFrom, "wf-222222222222");
	});

	it("sets every budget against its limit, and no limit at all for a run without one", () => {
		assert.deepEqual(runView(record(), NOW).budgets, {
			timeout: { used: 192_000, limit: 1_800_000 },
			toolCalls: { used: 40, limit: 40 },
			cost: { used: 0.42, limit: 2 },
		});
		assert.deepEqual(runView(record({ limits: {} }), NOW).budgets, {
			timeout: { used: 192_000, limit: undefined },
			toolCalls: { used: 40, limit: undefined },
			cost: { used: 0.42, limit: undefined },
		});
		assert.deepEqual(runView(record({ limits: { timeoutMs: 0, maxToolCalls: 0, maxCost: 0 } }), NOW).budgets, {
			timeout: { used: 192_000, limit: undefined },
			toolCalls: { used: 40, limit: undefined },
			cost: { used: 0.42, limit: undefined },
		});
	});

	it("measures the tool calls of an ask by the largest count of one attempt among its steps", () => {
		const attempts: StepRecord[] = [
			ask(1, "修复剩余失败", "fixer", "done", { toolCalls: 3 }),
			ask(2, "修复剩余失败", "reviewer", "failed", { toolCalls: 180 }),
			ask(3, "修复剩余失败", "scout", "running", { toolCalls: 57, startedAt: NOW - 1000 }),
			ask(4, "修复剩余失败", "writer", "queued"),
		];
		// The limit is the most one ask may make, however many the busiest one already made.
		assert.deepEqual(runView(record({ steps: attempts }), NOW).budgets.toolCalls, { used: 180, limit: 40 });
		// The turns of an ask are not its tool calls: a record from before the count existed reads zero.
		const turnsOnly = ask(1, "修复剩余失败", "fixer", "done", {
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 9 },
		});
		assert.equal(runView(record({ steps: [turnsOnly] }), NOW).budgets.toolCalls.used, 0);
		assert.equal(runView(record({ steps: [] }), NOW).budgets.toolCalls.used, 0);
	});

	it("says how long the provider is waited for before the next attempt, in the shape of a duration", () => {
		const waiting = (retryAt?: number): StepRecord => ask(15, "修复剩余失败", "fixer", "waiting-provider", { retryAt });
		assert.equal(runView(record({ steps: [waiting(NOW + 4_000)] }), NOW).retryIn, "4s");
		assert.equal(runView(record({ steps: [waiting(NOW + 65_000)] }), NOW).retryIn, "1m 05s");
		assert.equal(runView(record({ steps: [waiting(NOW + 3_723_000)] }), NOW).retryIn, "1h 02m");
		// Of several attempts the one that is due first counts, and an attempt that is due counts no longer.
		const several = [waiting(NOW + 90_000), waiting(NOW - 1), waiting(NOW + 12_000)];
		assert.equal(runView(record({ steps: several }), NOW).retryIn, "12s");
		assert.equal(runView(record({ steps: [waiting(NOW)] }), NOW).retryIn, undefined);
		assert.equal(runView(record({ steps: [waiting(NOW - 5_000)] }), NOW).retryIn, undefined);
		// Only a step that waits for the provider has an attempt pending, and one without a time says nothing.
		const running = ask(15, "修复剩余失败", "fixer", "running", { retryAt: NOW + 9_000 });
		assert.equal(runView(record({ steps: [running] }), NOW).retryIn, undefined);
		assert.equal(runView(record({ steps: [waiting()] }), NOW).retryIn, undefined);
	});

	it("names the model of the run, or nothing when it follows the session model", () => {
		assert.equal(
			runView(record({ options: { maxConcurrency: 4, subagentModel: "zai-coding-cn/glm-5.3", mcp: true } }), NOW).model,
			"zai-coding-cn/glm-5.3",
		);
		assert.equal(runView(record(), NOW).model, "");
		// A model the user chose for every subagent is the model of the run, over the default the record names.
		assert.equal(
			runView(
				record({
					options: { maxConcurrency: 4, subagentModel: "zai-coding-cn/glm-5.3", modelOverride: "openai/gpt-5", mcp: true },
				}),
				NOW,
			).model,
			"openai/gpt-5",
		);
	});

	it("names a saved workflow by its name and anything else by the path of its script", () => {
		assert.deepEqual(runView(record({ source: { kind: "saved", name: "fix-checkout" } }), NOW).source, {
			kind: "saved",
			label: "fix-checkout",
		});
		assert.deepEqual(runView(record({ source: { kind: "path" } }), NOW).source, { kind: "path", label: SCRIPT_PATH });
		assert.deepEqual(runView(record({ source: { kind: "delegate" } }), NOW).source, { kind: "delegate", label: SCRIPT_PATH });
	});
});

describe("phaseViews", () => {
	it("counts the steps of each phase that finished, the failed ones included, and what each one has in all", () => {
		assert.deepEqual(
			phaseViews(PLAIN).map((phase) => [phase.asks, phase.commands]),
			[
				[
					{ done: 6, total: 6 },
					{ done: 1, total: 1 },
				],
				[
					{ done: 3, total: 3 },
					{ done: 1, total: 1 },
				],
				[
					{ done: 0, total: 0 },
					{ done: 1, total: 1 },
				],
				[
					{ done: 2, total: 4 },
					{ done: 0, total: 0 },
				],
				[
					{ done: 0, total: 1 },
					{ done: 0, total: 0 },
				],
			],
		);
		assert.deepEqual(
			phaseViews(PLAIN).map((phase) => phase.failed),
			[0, 0, 0, 1, 0],
		);
	});

	it("takes the state and the rounds from the record, and pending for a phase never entered", () => {
		assert.deepEqual(
			phaseViews(PLAIN).map((phase) => [phase.state, phase.rounds]),
			[
				["done", 1],
				["done", 1],
				["done", 3],
				["active", 2],
				["pending", 0],
			],
		);
	});

	it("finds the state of a phase by its index, wherever its entry stands in the record", () => {
		const states = [
			{ index: 3, state: "active" as const, entered: 4 },
			{ index: 0, state: "done" as const, entered: 2 },
		];
		assert.deepEqual(
			phaseViews(record({ phaseStates: states })).map((entry) => [entry.state, entry.rounds]),
			[
				["done", 2],
				["pending", 0],
				["pending", 0],
				["active", 4],
				["pending", 0],
			],
		);
	});

	it("names the phase of a step, a log, and a report by its index, not by where it stands", () => {
		// The fourth phase of the fixture stands first here.
		const shuffled = record({ phases: [PHASES[3], PHASES[0]] });
		const steps = stepViews(shuffled);
		assert.equal(steps[0]?.phase, 0);
		assert.equal(steps.find((step) => step.id === 15)?.phase, 3);
		const snapshot = runSnapshot(shuffled, NOW);
		assert.equal(snapshot.logs[0]?.phase, 3);
		assert.equal(snapshot.reports[0]?.phase, 0);
	});

	it("holds done at the total of one round, because a phase that repeats finishes its steps again", () => {
		const again = [
			...Array.from({ length: 8 }, (_, position) => ask(100 + position, "调研每个改动文件", "scout", "done")),
			...LATE_STEPS,
		];
		const phases = phaseViews(record({ holes: [], steps: again }));
		assert.deepEqual(phases[0].asks, { done: 6, total: 6 });
		// A replayed or a cached step finished like a done one; a cancelled one did not.
		const mixed = [
			ask(1, "调研每个改动文件", "scout", "replayed"),
			ask(2, "调研每个改动文件", "scout", "cached"),
			ask(3, "调研每个改动文件", "scout", "cancelled"),
			ask(4, "调研每个改动文件", "scout", "running"),
		];
		assert.deepEqual(phaseViews(record({ steps: mixed }))[0].asks, { done: 2, total: 6 });
	});

	it("counts every failed step of a phase, whatever its kind, and cleans the names", () => {
		// A step names its phase the way the script wrote it; the view cleans the name afterwards.
		const raw = "修复\n剩余失败";
		const steps: StepRecord[] = [
			ask(1, raw, "fixer", "failed"),
			{ ...command(2, raw, "npm test"), state: "failed" },
			{ ...command(3, raw, "npm test"), state: "done" },
		];
		const phases = phaseViews(record({ steps, phases: [{ ...PHASES[3], name: raw }] }));
		assert.equal(phases.length, 1);
		assert.equal(phases[0].name, "修复 剩余失败");
		assert.equal(phases[0].failed, 2);
		assert.deepEqual(phases[0].asks, { done: 1, total: 4 });
		// The analyzer owns the totals: a command finished in a phase that owns none is not counted.
		assert.deepEqual(phases[0].commands, { done: 0, total: 0 });
	});

	it("copies the edges and never hands out an array of the record", () => {
		const source = record();
		const phases = phaseViews(source);
		assert.deepEqual(
			phases.map((phase) => phase.successors),
			[[1], [2], [3], [2, 4], []],
		);
		assert.deepEqual(
			phases.map((phase) => phase.index),
			[0, 1, 2, 3, 4],
		);
		assert.notEqual(phases[3].successors, source.phases[3].successors);
	});
});

describe("stepViews", () => {
	it("carries every step with its phase as an index, its text cleaned, and its tokens", () => {
		const steps = stepViews(
			record({
				steps: [
					ask(15, "修复剩余失败", "fix\u001b[0mer", "running", { label: "Make it\npass", activity: "bash\tnpm test" }),
					ask(16, "修复剩余失败", "writer", "running", {
						writing: { kind: "thinking", tail: "the retry path\u001b[0m is used once" },
					}),
				],
			}),
		);
		assert.deepEqual(steps, [
			{
				id: 15,
				kind: "ask",
				phase: 3,
				agent: "fixer",
				label: "Make it pass",
				state: "running",
				startedAt: undefined,
				endedAt: undefined,
				activity: "bash npm test",
				writing: undefined,
				tokens: undefined,
				error: undefined,
			},
			{
				id: 16,
				kind: "ask",
				phase: 3,
				agent: "writer",
				label: "Task 16 of writer",
				state: "running",
				startedAt: undefined,
				endedAt: undefined,
				activity: undefined,
				writing: { kind: "thinking", tail: "the retry path is used once" },
				tokens: undefined,
				error: undefined,
			},
		]);
	});

	it("carries a reply a step writes as the kind text, cleaned as every other text of a step", () => {
		const steps = stepViews(
			record({
				steps: [
					ask(16, "修复剩余失败", "writer", "running", {
						writing: { kind: "text", tail: "the retry   path\nis fine\u001b[0m" },
					}),
				],
			}),
		);
		assert.deepEqual(steps[0]?.writing, { kind: "text", tail: "the retry path is fine" });
	});

	it("cleans the error of a step, as the agents are cleaned of theirs", () => {
		const failed = stepViews(
			record({ steps: [ask(15, "修复剩余失败", "fixer", "failed", { error: "Budget\nExceeded: 40 calls" })] }),
		);
		assert.equal(failed[0]?.error, "Budget Exceeded: 40 calls");
		const busy = agentViews(record({ agents: [{ ...record().agents[0], activity: "grep 'retryCount <'\nsrc" }] }));
		assert.equal(busy[0]?.activity, "grep 'retryCount <' src");
	});

	it("adds the tokens and the times of a step that has them, in the order the script issued them", () => {
		const steps = stepViews(record());
		assert.equal(steps.length, 18);
		assert.equal(steps[0].id, 1);
		assert.deepEqual(steps[13].tokens, { input: 9_300, output: 2_200 });
		assert.equal(steps[14].startedAt, NOW - 64_000);
		assert.equal(steps[14].activity, "bash npm test -- coupon");
		assert.equal(steps[13].error, "BudgetExceeded: 40 tool calls");
		assert.equal(steps[11].agent, undefined);
		assert.equal(steps[11].label, "npm test");
		assert.equal(steps[11].kind, "run");
	});

	it("gives a step that names no phase of the run the index -1", () => {
		const steps = stepViews(record({ steps: [{ id: 99, kind: "log", phase: "", site: "L1C1", label: "hello", state: "done" }] }));
		assert.equal(steps.length, 1);
		assert.equal(steps[0].phase, -1);
		const view: StepView = steps[0];
		assert.equal(view.label, "hello");
	});
});

describe("agentViews", () => {
	it("carries the agents, their work, and the worktree without the rest of its record", () => {
		const agent: AgentRecord = {
			key: "n-fixer-5e6f7a8b",
			name: "fixer",
			model: "glm-5.3",
			definition: "fixer",
			asks: 5,
			state: "paused",
			activity: "bash npm test",
			sessionFile: "sessions/n-fixer-5e6f7a8b.jsonl",
			worktree: {
				path: "worktrees/n-fixer-5e6f7a8b",
				branch: "wf/wf-4c1a9b7e2d30/n-fixer-5e6f7a8b",
				baseCommit: "abc123",
				patchPath: "x.patch",
				files: [],
			},
		};
		assert.deepEqual(agentViews(record({ agents: [agent] })), [
			{
				name: "fixer",
				definition: "fixer",
				asksDone: 5,
				state: "paused",
				activity: "bash npm test",
				sessionFile: "sessions/n-fixer-5e6f7a8b.jsonl",
				worktree: { path: "worktrees/n-fixer-5e6f7a8b", branch: "wf/wf-4c1a9b7e2d30/n-fixer-5e6f7a8b" },
			},
		]);
		assert.deepEqual(
			agentViews(record()).map((view) => [view.name, view.asksDone, view.state]),
			[
				["scout", 6, "running"],
				["fixer", 5, "running"],
			],
		);
		assert.deepEqual(agentViews(record())[1], {
			name: "fixer",
			definition: undefined,
			asksDone: 5,
			state: "running",
			activity: "bash npm test -- coupon",
			sessionFile: undefined,
			worktree: undefined,
		});
	});
});

describe("runSnapshot", () => {
	it("holds the run and every view of it", () => {
		const snapshot = runSnapshot(PLAIN, NOW);
		assert.equal(snapshot.run.id, "wf-4c1a9b7e2d30");
		assert.equal(snapshot.run.elapsedMs, 192_000);
		assert.equal(snapshot.phases.length, 5);
		assert.equal(snapshot.steps.length, 18);
		assert.equal(snapshot.agents.length, 2);
		assert.equal(snapshot.returnValue, undefined);
	});

	it("lists the questions nobody answered and the holes that still wait, their text cleaned", () => {
		const questions = [
			{
				id: "q-8f2c1a",
				askId: "a",
				agent: "fixer",
				question: "Keep 3\nattempts?",
				evidence: "src/checkout.ts:88",
				askedAt: NOW - 62_000,
			},
			{
				id: "q-9a0b1c2",
				askId: "b",
				agent: "fixer",
				question: "Answered already",
				evidence: "",
				askedAt: NOW - 70_000,
				answeredAt: NOW - 60_000,
				answer: "Yes",
			},
		];
		const holes = [...record().holes, { ...record().holes[0], id: "hole#aaaa1111", status: "filled" as const }];
		// The annotation of the hole as the script wrote it: wrapped over two lines, with an escape at its end.
		const wrapped = { ...holes[0], typeName: "(fix: Fix,\n  failures: TestFailure[]) => Promise<void>\x1b]0;t\x07" };
		const snapshot = runSnapshot(record({ questions, holes: [wrapped] }), NOW);
		assert.deepEqual(snapshot.questions, [
			{ id: "q-8f2c1a", agent: "fixer", question: "Keep 3 attempts?", evidence: "src/checkout.ts:88", askedAt: NOW - 62_000 },
		]);
		assert.deepEqual(snapshot.holes, [
			{
				id: "hole#3d9a1b7c",
				name: "pickFixStrategy",
				type: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
				prompt: "Decide which failing test to fix next and fix it.",
				line: 27,
				bindings: [{ name: "files", type: "string[]" }],
			},
		]);
	});

	it("maps the logs, the reports, and the artifacts, with the phase as an index and the text cleaned", () => {
		const source = record({
			logs: [
				{ at: NOW - 31_000, phase: "", message: "writer: session\x1b[0m reused" },
				{ at: NOW - 96_000, phase: "修复剩余失败", message: "round 2:\nfixing coupon" },
			],
			reports: [
				{ at: NOW - 150_000, phase: "调研每个改动文件", tag: "ri\nsk", item: { file: "src/checkout.ts" } },
				{ at: NOW - 1_000, phase: "nowhere", item: 42 },
			],
			result: { value: { reviewed: 4 } },
		});
		const snapshot = runSnapshot(source, NOW);
		assert.deepEqual(snapshot.logs, [
			{ at: NOW - 31_000, phase: -1, message: "writer: session reused" },
			{ at: NOW - 96_000, phase: 3, message: "round 2: fixing coupon" },
		]);
		assert.deepEqual(snapshot.reports, [
			{ at: NOW - 150_000, phase: 0, tag: "ri sk", item: { file: "src/checkout.ts" } },
			{ at: NOW - 1_000, phase: -1, tag: undefined, item: 42 },
		]);
		assert.equal(snapshot.reports[0].item, source.reports[0].item);
		assert.deepEqual(snapshot.artifacts, [
			{ id: "review-metrics", kind: "metrics", title: "Review metrics", path: undefined, primary: false },
			{ id: "final-report", kind: "markdown", title: "最终报告.md", path: "artifacts/final-report.md", primary: true },
		]);
		assert.deepEqual(snapshot.returnValue, { reviewed: 4 });
	});

	it("changes nothing in the record", () => {
		const source = record();
		const before = JSON.stringify(source);
		runSnapshot(source, NOW);
		runSummary(source, NOW);
		assert.equal(JSON.stringify(source), before);
	});
});

describe("runSummary", () => {
	it("counts the finished phases and sums the asks of the run", () => {
		const summary = runSummary(PLAIN, NOW);
		assert.equal(summary.run.id, "wf-4c1a9b7e2d30");
		assert.equal(summary.phasesFinished, 3);
		assert.equal(summary.phasesTotal, 5);
		assert.deepEqual(summary.asks, { done: 11, total: 14 });
		assert.equal(summary.primaryArtifact, "最终报告.md");
	});

	it("counts a cached phase as finished and a failed one as not", () => {
		const states = [
			{ index: 0, state: "cached" as const, entered: 1 },
			{ index: 1, state: "failed" as const, entered: 1 },
		];
		assert.equal(runSummary(record({ phaseStates: states }), NOW).phasesFinished, 1);
		assert.equal(runSummary(record({ phases: [], phaseStates: [] }), NOW).phasesTotal, 0);
		assert.deepEqual(runSummary(record({ phases: [], phaseStates: [] }), NOW).asks, { done: 0, total: 0 });
	});

	it("names the primary artifact by its title, cleaned, or nothing", () => {
		assert.equal(
			runSummary(record({ artifacts: [{ ...record().artifacts[0], title: "Metrics\n\u001b[0mtoday", primary: true }] }), NOW)
				.primaryArtifact,
			"Metrics today",
		);
		assert.equal(runSummary(record({ artifacts: [record().artifacts[0]] }), NOW).primaryArtifact, undefined);
	});
});

describe("planView", () => {
	it("says what the run will do, from the record and from what it was compiled", () => {
		const plan = planView(record({ limits: {} }), { script: script(), source: SOURCE, settings: SETTINGS });
		assert.equal(plan.name, "修复 checkout 失败的测试");
		assert.deepEqual(plan.source, { kind: "script", label: SCRIPT_PATH });
		assert.deepEqual(plan.script, { text: "await phase('调研每个改动文件');", path: SCRIPT_PATH });
		assert.equal(plan.agents, 3);
		assert.equal(plan.asks, 14);
		assert.equal(plan.commands, 3);
		assert.deepEqual(plan.commandSet, ["npm test", "npx tsc --noEmit", "git status --porcelain"]);
		assert.equal(plan.model, "");
		assert.equal(plan.maxConcurrency, 8);
		assert.equal(plan.mcp, false);
		assert.deepEqual(plan.budgets, {
			timeout: { used: 0, limit: undefined },
			toolCalls: { used: 0, limit: undefined },
			cost: { used: 0, limit: undefined },
		});
		assert.equal(plan.tools.includes("bash"), true);
		assert.equal(plan.tools.includes("workflow_result"), false);
	});

	it("keeps every phase pending with the totals of one round, and the edges of the graph", () => {
		const plan = planView(record(), { script: script(), source: SOURCE, settings: SETTINGS });
		assert.deepEqual(
			plan.phases.map((phase) => phase.state),
			["pending", "pending", "pending", "pending", "pending"],
		);
		assert.deepEqual(
			plan.phases.map((phase) => [phase.name, phase.asks, phase.commands, phase.rounds]),
			[
				["调研每个改动文件", { done: 0, total: 6 }, { done: 0, total: 1 }, 0],
				["实现修复", { done: 0, total: 3 }, { done: 0, total: 1 }, 0],
				["Check that the tests still pass", { done: 0, total: 0 }, { done: 0, total: 1 }, 0],
				["修复剩余失败", { done: 0, total: 4 }, { done: 0, total: 0 }, 0],
				["汇总并产出最终报告", { done: 0, total: 1 }, { done: 0, total: 0 }, 0],
			],
		);
		assert.deepEqual(
			plan.phases.map((phase) => phase.successors),
			[[1], [2], [3], [2, 4], []],
		);
		const phases: PhaseView[] = plan.phases;
		assert.equal(phases[3].failed, 0);
	});

	it("reads the path of the script from the record, which names the draft the run keeps", () => {
		const userFile = "/Users/ning/src/fix-checkout.workflow.ts";
		const plan = planView(record(), { script: script(), source: { text: SOURCE.text, path: userFile }, settings: SETTINGS });
		assert.deepEqual(plan.script, { text: SOURCE.text, path: SCRIPT_PATH });
	});

	it("reads the phases of the compiled script, not of a record that was never filled", () => {
		const plan = planView(record({ phases: [], phaseStates: [] }), { script: script(), source: SOURCE, settings: SETTINGS });
		assert.equal(plan.phases.length, 5);
		assert.equal(plan.commands, 3);
	});

	it("warns once per back-edge of the graph, naming the loop it closes", () => {
		const plan = planView(record(), { script: script(), source: SOURCE, settings: SETTINGS });
		assert.deepEqual(plan.warnings, [
			"the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it",
		]);
		const two = script({
			phases: [
				{ name: "a", index: 0, successors: [1, 0], asks: 0, commands: 0, loop: true },
				{ name: "b", index: 1, successors: [2], asks: 0, commands: 0, loop: false },
				{ name: "c", index: 2, successors: [0, 3], asks: 0, commands: 0, loop: true },
				{ name: "d", index: 3, successors: [7], asks: 0, commands: 0, loop: false },
			],
		});
		assert.deepEqual(planView(record(), { script: two, source: SOURCE, settings: SETTINGS }).warnings, [
			"the loop a → a has no fixed bound; only the budgets stop it",
			"the loop a → c has no fixed bound; only the budgets stop it",
		]);
		const linear = script({ phases: PHASES.map((node) => ({ ...node, successors: node.index === 4 ? [] : [node.index + 1] })) });
		assert.deepEqual(planView(record(), { script: linear, source: SOURCE, settings: SETTINGS }).warnings, []);
	});

	it("carries the thinking level of the session and the one the user chose, and the level a definition names", () => {
		const definitions = [
			{ name: "reviewer", scope: "project" as const, thinking: "low" },
			{ name: "implementer", scope: "user" as const },
		];
		const plain = planView(record(), { script: script(), source: SOURCE, settings: SETTINGS, definitions, thinking: "high" });
		assert.equal(plain.thinking, "high");
		assert.equal("thinkingOverride" in plain, false);
		assert.equal(effectiveThinking(plain), "high");
		// A session that names no level leaves the plan's empty, which says pi and the model decide.
		assert.equal(planView(record(), { script: script(), source: SOURCE, settings: SETTINGS }).thinking, "");
		// The definition carries its level, and nothing else of its file.
		assert.deepEqual(plain.definitions, definitions);
		// A pick is kept as it was chosen; `thinking` is the level in effect, which the engine clamps to the model.
		const chosen = planView(record({ options: { maxConcurrency: 5, thinkingOverride: "max", mcp: false } }), {
			script: script(),
			source: SOURCE,
			settings: SETTINGS,
			definitions,
			thinking: "high",
		});
		assert.equal(chosen.thinkingOverride, "max");
		assert.equal(chosen.thinking, "high", "the view clamps nothing: the engine does, with the registry of the session");
	});

	it("lists the models the script and the definitions name, once each, and the model the user chose over them", () => {
		const definitions = [
			{ name: "reviewer", scope: "project" as const, model: "anthropic/claude" },
			{ name: "implementer", scope: "user" as const },
		];
		const withModels = (models: string[]): CompiledScript => script({ models });
		const plan = planView(record(), {
			script: withModels(["openai/gpt-5", "openai/gpt-5", "acme/fast"]),
			source: SOURCE,
			settings: SETTINGS,
			definitions,
		});
		assert.deepEqual(plan.models, [
			{ source: "script", model: "openai/gpt-5" },
			{ source: "script", model: "acme/fast" },
			{ source: "definition", name: "reviewer", model: "anthropic/claude" },
		]);
		// The definition carries its model, and nothing else of its file, as before.
		assert.deepEqual(plan.definitions, definitions);
		assert.equal("modelOverride" in plan, false);
		assert.equal(effectiveModel(plan), "", "a plan without a choice reads the model of the run, which is the session's here");

		const chosen = planView(record({ options: { maxConcurrency: 5, modelOverride: "acme/chosen", mcp: false } }), {
			script: withModels([]),
			source: SOURCE,
			settings: SETTINGS,
		});
		assert.equal(chosen.modelOverride, "acme/chosen");
		assert.equal(chosen.model, "", "the default of the run is still read beneath the choice");
		assert.equal(effectiveModel(chosen), "acme/chosen");
		assert.deepEqual(planView(record(), { script: withModels([]), source: SOURCE, settings: SETTINGS }).models, []);
	});

	it("takes the limits of the record and the model of the run over the default of the settings", () => {
		const plan = planView(record({ options: { maxConcurrency: 3, subagentModel: "openai/gpt-5", mcp: true } }), {
			script: script(),
			source: SOURCE,
			settings: { ...SETTINGS, subagentModel: "anthropic/claude" },
		});
		assert.equal(plan.model, "openai/gpt-5");
		assert.equal(plan.maxConcurrency, 3);
		assert.equal(plan.mcp, true);
		assert.deepEqual(plan.budgets, {
			timeout: { used: 0, limit: 1_800_000 },
			toolCalls: { used: 0, limit: 40 },
			cost: { used: 0, limit: 2 },
		});
		assert.equal(
			planView(record(), { script: script(), source: SOURCE, settings: { ...SETTINGS, subagentModel: "anthropic/claude" } })
				.model,
			"anthropic/claude",
		);
		assert.equal(
			planView(record({ source: { kind: "saved", name: "fix-checkout" }, scriptPath: "" }), {
				script: script(),
				source: SOURCE,
				settings: SETTINGS,
			}).script.path,
			SCRIPT_PATH,
		);
	});

	it("lists the tools a subagent gets from the settings, without the excluded ones", () => {
		const plan = planView(record(), { script: script(), source: SOURCE, settings: SETTINGS });
		assert.deepEqual(plan.tools, onThisPlatform(SETTINGS.childTools));
		const excluded = planView(record(), {
			script: script(),
			source: SOURCE,
			settings: { ...SETTINGS, childExcludeTools: ["bash", "find"] },
		});
		assert.deepEqual(excluded.tools, onThisPlatform(["read", "edit", "write", "grep", "ls"]));
	});

	it("lists the agent definitions the run reads, each with where it was read from, and nothing when it reads none", () => {
		const definitions = [
			{ name: "reviewer", scope: "project" as const },
			{ name: "implementer", scope: "user" as const },
		];
		const plan = planView(record(), { script: script(), source: SOURCE, settings: SETTINGS, definitions });
		assert.deepEqual(plan.definitions, definitions);
		// The plan keeps its own list, with the name and the scope of a definition and nothing else of its file.
		assert.notEqual(plan.definitions, definitions);
		assert.deepEqual(
			planView(record(), {
				script: script(),
				source: SOURCE,
				settings: SETTINGS,
				definitions: definitions.map((definition) => ({ ...definition, systemPrompt: "not shown" })),
			}).definitions,
			definitions,
		);
		assert.deepEqual(planView(record(), { script: script(), source: SOURCE, settings: SETTINGS }).definitions, []);
		assert.deepEqual(
			planView(record(), { script: script(), source: SOURCE, settings: SETTINGS, definitions: [] }).definitions,
			[],
		);
	});

	it("keeps the limits the subagents set for themselves, and no subagent that sets none", () => {
		const agentLimits = [
			{ name: "scout", timeoutMs: 600_000, maxToolCalls: 200 },
			{ name: "reviewer", maxToolCalls: 40 },
			// No limit at all: a zero, which is how a run says "no limit", and a subagent that names neither.
			{ name: "fixer", timeoutMs: 0, maxToolCalls: 0 },
			{ name: "writer" },
		];
		const plan = planView(record(), { script: script(), source: SOURCE, settings: SETTINGS, agentLimits });
		// The plan keeps its own list, with the name cleaned as every name of the display is.
		assert.notEqual(plan.agentLimits, agentLimits);
		assert.deepEqual(plan.agentLimits, [
			{ name: "scout", timeoutMs: 600_000, maxToolCalls: 200 },
			{ name: "reviewer", maxToolCalls: 40 },
		]);
		// A plan says nothing of them where no subagent sets any.
		assert.equal("agentLimits" in planView(record(), { script: script(), source: SOURCE, settings: SETTINGS }), false);
		assert.equal(
			"agentLimits" in planView(record(), { script: script(), source: SOURCE, settings: SETTINGS, agentLimits: [] }),
			false,
		);
		assert.equal(
			"agentLimits" in planView(record(), { script: script(), source: SOURCE, settings: SETTINGS, agentLimits: [{ name: "x" }] }),
			false,
		);
	});
});
