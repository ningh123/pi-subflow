/**
 * The scenes of `display-mockups.md` as hand-written records and inputs: the runs, the plan, the
 * cards, the tool rows, and the transcript its mockups show.
 *
 * One run is the fixture of every scene: `修复 checkout 失败的测试`, five phases, the fourth looping
 * back to the third, seen at `NOW`, 3m 12s after its start. Every record is written relative to
 * `NOW`, so the durations of the mockups come out of the views and are never typed into a line.
 * The views and the card data are made from the records by the functions the engine uses
 * (`runSummary`, `runSnapshot`, `planView`, `settledCard`, ...), so the components get what they
 * really get. `__tests__/display-doc.test.ts` renders the scenes and holds them against the fixture.
 */

import type { CompiledScript, ScriptSource } from "../../compiler/types.ts";
import {
	type HoleCardData,
	holeCard,
	type QuestionCardData,
	questionCard,
	type SettledCardData,
	type StartedCardData,
	settledCard,
	startedCard,
} from "../../notify.ts";
import { DEFAULT_SETTINGS, type WorkflowSettings } from "../../settings.ts";
import type { WorkflowToolDetails } from "../../tools.ts";
import type { PanelRun } from "../../tui/live-panel.ts";
import type { MonitorSnapshot, PresetView, TranscriptLine } from "../../tui/monitor.ts";
import type { ToolName } from "../../tui/tool-rows.ts";
import {
	type PhaseView,
	type PlanDefinition,
	type PlanView,
	planView,
	type RunSummary,
	runSnapshot,
	runSummary,
} from "../../tui/view.ts";
import type {
	AgentRecord,
	ArtifactRecord,
	HoleRecord,
	PhaseNode,
	QuestionRecord,
	RunRecord,
	StepRecord,
	StepState,
	UsageTotals,
	WorktreeRecord,
} from "../../types.ts";

/** The moment every scene is drawn for. */
export const NOW = Date.UTC(2026, 10, 24, 3, 0, 0);

/** The name of the run of the fixture. */
export const NAME = "修复 checkout 失败的测试";

/** The id of the run of the fixture. */
export const CHECKOUT_ID = "wf-4c1a9b7e2d30";

/** The draft of the run, as the engine writes it: under the project directory of the workspace. */
export const DRAFT =
	"/Users/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/fix-checkout-7f3a.workflow.ts";

/** The model every scene names. */
export const MODEL = "zai-coding-cn/glm-5.3";

const iso = (ms: number): string => new Date(ms).toISOString();

const usage = (input: number, output: number, cost: number, turns = 0): UsageTotals => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	cost,
	turns,
});

/** The five phases of the fixture: the fourth loops back to the third. */
const PHASES: PhaseNode[] = [
	{ index: 0, name: "调研每个改动文件", successors: [1], asks: 6, commands: 1, loop: false },
	{ index: 1, name: "实现修复", successors: [2], asks: 3, commands: 1, loop: false },
	{ index: 2, name: "Check that the tests still pass", successors: [3], asks: 0, commands: 1, loop: false },
	{ index: 3, name: "修复剩余失败", successors: [2, 4], asks: 4, commands: 0, loop: true },
	{ index: 4, name: "汇总并产出最终报告", successors: [], asks: 1, commands: 0, loop: false },
];

/** Phases one after the other, without a loop; `asks` is the number of asks of each. */
function linear(names: readonly string[], asks: readonly number[]): PhaseNode[] {
	return names.map((name, index) => ({
		index,
		name,
		successors: index === names.length - 1 ? [] : [index + 1],
		asks: asks[index] ?? 0,
		commands: 0,
		loop: false,
	}));
}

/** Every phase of a run over, as it was entered once. */
const allDone = (phases: readonly PhaseNode[]): RunRecord["phaseStates"] =>
	phases.map((phase) => ({ index: phase.index, state: "done" as const, entered: 1 }));

function ask(id: number, phase: string, agent: string, state: StepState, extra: Partial<StepRecord> = {}): StepRecord {
	return { id, kind: "ask", phase, site: `L${id}C3`, agent, label: `Task of ${agent}`, state, ...extra };
}

function command(id: number, phase: string, label: string, extra: Partial<StepRecord> = {}): StepRecord {
	return { id, kind: "run", phase, site: `L${id}C3`, label, state: "done", ...extra };
}

/** One finished ask for every ask a phase owns, numbered from `first`. */
function finishedAsks(phases: readonly PhaseNode[], agent: string, first = 1): StepRecord[] {
	let id = first;
	return phases.flatMap((phase) => Array.from({ length: phase.asks }, () => ask(id++, phase.name, agent, "done")));
}

const FIXING = "修复剩余失败";

/** The steps of the run of the fixture: three phases over, the fourth in its second round. */
const STEPS: StepRecord[] = [
	ask(1, "调研每个改动文件", "scout", "done", {
		label: "调研 src/checkout.ts 的改动",
		startedAt: NOW - 150_000,
		endedAt: NOW - 92_000,
		usage: usage(30_000, 4_100, 0.02, 4),
	}),
	...[2, 3, 4, 5, 6].map((id) => ask(id, "调研每个改动文件", "scout", "done")),
	command(7, "调研每个改动文件", "npm test"),
	...[8, 9, 10].map((id) => ask(id, "实现修复", "fixer", "done")),
	command(11, "实现修复", "npx tsc --noEmit"),
	command(12, "Check that the tests still pass", "npm test", { startedAt: NOW - 170_000, endedAt: NOW - 74_000 }),
	ask(13, FIXING, "scout", "done", { usage: usage(30_000, 4_100, 0.1, 7) }),
	ask(14, FIXING, "fixer", "failed", {
		startedAt: NOW - 80_000,
		endedAt: NOW - 68_000,
		usage: usage(9_300, 2_200, 0.05, 40),
		toolCalls: 200,
		error: "BudgetExceeded: 200 tool calls without a final answer",
	}),
	ask(15, FIXING, "fixer", "running", {
		startedAt: NOW - 64_000,
		activity: "bash npm test -- coupon",
		label: "Make the coupon test pass without touching the retry path",
		usage: usage(12_000, 3_100, 0.04, 9),
	}),
	ask(16, FIXING, "reviewer", "running", {
		startedAt: NOW - 42_000,
		activity: "read src/checkout.ts",
		label: "Review the retry path in src/checkout.ts",
		usage: usage(8_200, 900, 0.03, 5),
	}),
	ask(17, FIXING, "writer", "running", {
		startedAt: NOW - 31_000,
		activity: "edit docs/changelog.md",
		label: "Draft the changelog entry for the fix",
		usage: usage(5_100, 1_600, 0.02, 4),
	}),
	ask(18, FIXING, "scout", "running", {
		startedAt: NOW - 18_000,
		activity: "grep 'retryCount <' src",
		label: "Find other tests that depend on the retry count",
		usage: usage(4_800, 400, 0.02, 3),
	}),
	ask(19, FIXING, "fixer", "queued", { label: "Verify the retry path keeps the old 3-attempt limit" }),
];

const AGENTS: AgentRecord[] = [
	{ key: "n-scout-1a2b3c4d", name: "scout", asks: 7, state: "running", activity: "grep 'retryCount <' src" },
	{ key: "n-fixer-5e6f7a8b", name: "fixer", asks: 5, state: "running", activity: "bash npm test -- coupon" },
	{ key: "n-reviewer-9a0b1c2d", name: "reviewer", asks: 1, state: "running", activity: "read src/checkout.ts" },
	{ key: "n-writer-3e4f5a6b", name: "writer", asks: 1, state: "running", activity: "edit docs/changelog.md" },
];

/** What the script logged, oldest first. */
const LOGS = [
	{ at: NOW - 191_000, phase: "调研每个改动文件", message: "6 files changed, 2 of them tests" },
	{ at: NOW - 150_000, phase: "Check that the tests still pass", message: "npm test exited 1: 3 failing (coupon, retry, lock)" },
	{ at: NOW - 74_000, phase: "Check that the tests still pass", message: "round 2: 1 failing (coupon)" },
	{ at: NOW - 31_000, phase: FIXING, message: "writer: session reused from ask #8" },
];

/** What the script reported: three findings, then the values that feed the metrics artifact by its id. */
const REPORTS = [
	{ at: NOW - 120_000, phase: "实现修复", tag: "change", item: "src/checkout.ts:12 +12 lines" },
	{ at: NOW - 70_000, phase: FIXING, tag: "risk", item: "src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml" },
	{ at: NOW - 69_000, phase: FIXING, tag: "risk", item: "src/checkout.ts:52 retry path does not release the lock" },
	{ at: NOW - 60_000, phase: FIXING, tag: "a-2", item: { reviewed: 4, blockers: 0 } },
];

/** The report of the run, its primary artifact. */
const REPORT_ARTIFACT: ArtifactRecord = {
	id: "a-1",
	kind: "markdown",
	title: "最终报告.md",
	version: 1,
	path: "reports/最终报告.md",
	primary: true,
	items: [],
};

/** The metrics artifact the items section draws a tile block for, fed by the report that carries its id. */
const METRICS_ARTIFACT: ArtifactRecord = {
	id: "a-2",
	kind: "metrics",
	title: "review-metrics",
	version: 1,
	primary: false,
	spec: {
		metrics: [
			{ label: "Reviewed", field: "reviewed", unit: "" },
			{ label: "Blockers", field: "blockers", unit: "" },
		],
	},
	items: [],
};

/** What the run produced: its report, and the metrics artifact the items section draws a tile block for. */
const ARTIFACTS: ArtifactRecord[] = [REPORT_ARTIFACT, METRICS_ARTIFACT];

/** How long the fix of each failing test took, as the chart of the run plots it against the test. */
const FIX_TIMES = [
	{ test: "coupon", seconds: 84 },
	{ test: "retry", seconds: 36 },
	{ test: "lock", seconds: 132 },
];

/** The two rounds of the check of the tests, as the table of the run lists them. */
const ROUNDS = [
	{ round: 1, failing: 3, seconds: 96 },
	{ round: 2, failing: 1, seconds: 41 },
];

/** The fixes the run still has in hand, as the board of the run holds a card for each. */
const FIXES = [
	{ id: "F-1", title: "Make the coupon test pass", state: "doing", agent: "fixer" },
	{ id: "F-2", title: "Release the lock after a retry", state: "todo", agent: "reviewer" },
];

/** A report made `seconds` before `NOW` in the phase that is going, tagged with the id of the artifact it feeds. */
const feeding = (seconds: number, tag: string, item: unknown): RunRecord["reports"][number] => ({
	at: NOW - seconds * 1_000,
	phase: FIXING,
	tag,
	item,
});

/**
 * What the run reports once every preset it declared has an item: the values of its metrics, a
 * point per test of its chart, a row per round of its table, and a card per fix of its board.
 */
const PRESET_REPORTS: RunRecord["reports"] = [
	{ at: NOW - 60_000, phase: FIXING, tag: "a-2", item: { reviewed: 4, blockers: 0 } },
	...FIX_TIMES.map((time, index) => feeding(50 - index * 4, "a-3", time)),
	...ROUNDS.map((round, index) => feeding(48 - index * 4, "a-4", round)),
	...FIXES.map((fix, index) => feeding(46 - index * 4, "a-5", fix)),
];

/** What a run that reports an item for every kind of preset produced, in the order it published them. */
const PRESET_ARTIFACTS: ArtifactRecord[] = [
	REPORT_ARTIFACT,
	METRICS_ARTIFACT,
	{
		id: "a-3",
		kind: "chart",
		title: "fix-time",
		version: 1,
		primary: false,
		spec: { type: "bar", x: { field: "test", label: "Test" }, y: { field: "seconds", label: "Seconds" } },
		items: [],
	},
	{
		id: "a-4",
		kind: "table",
		title: "test-rounds",
		version: 1,
		primary: false,
		spec: {
			columns: [
				{ field: "round", label: "Round" },
				{ field: "failing", label: "Failing" },
				{ field: "seconds", label: "Seconds" },
			],
		},
		items: [],
	},
	{
		id: "a-5",
		kind: "board",
		title: "fixes",
		version: 1,
		primary: false,
		spec: {
			key: "id",
			status: "state",
			columns: ["todo", "doing", "done"],
			cardTitle: "title",
			detail: [{ field: "agent", label: "Agent" }],
		},
		items: [],
	},
];

/** The question the fixer asks while the run of the fixture is going. */
export const QUESTION: QuestionRecord = {
	id: "q-8f2c1a",
	askId: "ask-15",
	agent: "fixer",
	question: "Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
	evidence: "src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml",
	askedAt: NOW - 20_000,
};

/** The hole of the script that waits for its fill. */
export const HOLE: HoleRecord = {
	id: "hole-3d9a1b7c",
	site: "L27:C5",
	name: "pickFixStrategy",
	typeName: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
	prompt: "Decide which failing test to fix next and fix it.",
	line: 27,
	column: 5,
	bindings: [
		{ name: "fix", type: "Fix" },
		{ name: "failures", type: "TestFailure[]" },
	],
	status: "waiting",
	reaches: 1,
	askedAt: NOW - 12_000,
};

/** The run of the fixture while it goes: three phases over, the fourth in its second round. */
export function checkoutRun(extra: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id: CHECKOUT_ID,
		name: NAME,
		status: "running",
		createdAt: iso(NOW - 193_000),
		startedAt: iso(NOW - 192_000),
		cwd: "/Users/ning/Developer/ningh123/pi-workflow",
		sessionId: "session-1",
		ownerPid: 4242,
		scriptPath: DRAFT,
		originalPath: DRAFT,
		effectivePath: "/runs/wf-4c1a9b7e2d30/effective.ts",
		scriptHash: "ab".repeat(32),
		source: { kind: "script" },
		options: { maxConcurrency: 8, subagentModel: MODEL, mcp: false },
		limits: { timeoutMs: 1_800_000, maxCost: 2 },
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
		steps: STEPS,
		agents: AGENTS,
		logs: LOGS,
		reports: REPORTS,
		artifacts: [],
		holes: [],
		questions: [],
		usage: usage(1_236_000, 86_200, 0.42, 80),
		notified: [],
		...extra,
	};
}

/** A run of another name, other phases, and other steps, on the base of the fixture. */
function other(extra: Partial<RunRecord>): RunRecord {
	return checkoutRun({
		phases: [],
		phaseStates: [],
		steps: [],
		agents: [],
		logs: [],
		reports: [],
		artifacts: [],
		spawns: 0,
		...extra,
	});
}

/** The second run of the live panel: it waits for the answer to a question of its subagent. */
export function docsRun(): RunRecord {
	const phases = linear(["读现有文档", "更新 README 与 docs/", "校对链接"], [1, 4, 1]);
	return other({
		id: "wf-9b0d2f7a41cc",
		name: "补充 API 文档",
		createdAt: iso(NOW - 49_000),
		startedAt: iso(NOW - 48_000),
		scriptPath:
			"/Users/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/api-docs-1c2d3e4f.workflow.ts",
		effectivePath: "/runs/wf-9b0d2f7a41cc/effective.ts",
		phases,
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "active", entered: 1 },
		],
		steps: [
			ask(1, "读现有文档", "docs-writer", "done"),
			ask(4, "更新 README 与 docs/", "docs-writer", "waiting-answer", { startedAt: NOW - 20_000 }),
		],
		agents: [{ key: "n-docs-writer-9a8b7c6d", name: "docs-writer", asks: 2, state: "running" }],
		questions: [
			{
				id: "q-7a1b2c3d4e5f",
				askId: "ask-2",
				agent: "docs-writer",
				question: "README 里的重试次数要改成 5 吗，还是等配置迁移完成？",
				evidence: "README.md:42 says 3; config/retry.yaml says 5",
				askedAt: NOW - 20_000,
			},
		],
		usage: usage(9_100, 1_200, 0.03, 6),
		spawns: 2,
	});
}

/** The third run of the live panel: one ask going and one held by a pause. */
export function migrateRun(): RunRecord {
	const phases: PhaseNode[] = [
		{ index: 0, name: "导出旧配置", successors: [1], asks: 5, commands: 0, loop: false },
		{ index: 1, name: "迁移配置到新格式", successors: [1, 2], asks: 2, commands: 0, loop: true },
		{ index: 2, name: "校验结果", successors: [], asks: 7, commands: 0, loop: false },
	];
	return other({
		id: "wf-2e7c4d1a90bb",
		name: "迁移配置到新格式",
		createdAt: iso(NOW - 64_000),
		startedAt: iso(NOW - 63_000),
		scriptPath:
			"/Users/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/migrate-config-5d6e7f8a.workflow.ts",
		effectivePath: "/runs/wf-2e7c4d1a90bb/effective.ts",
		phases,
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "active", entered: 1 },
		],
		steps: [
			...finishedAsks(phases.slice(0, 1), "migrator").map((step) => ({ ...step, usage: usage(9_000, 0, 0) })),
			ask(21, "迁移配置到新格式", "migrator", "running", {
				startedAt: NOW - 31_000,
				activity: "edit config/schema.json",
			}),
			ask(22, "迁移配置到新格式", "validator", "paused", {
				startedAt: NOW - 12_000,
				activity: "read config/schema.json",
			}),
		],
		agents: [
			{ key: "n-migrator-a1b2c3d4", name: "migrator", asks: 6, state: "running", activity: "edit config/schema.json" },
			{ key: "n-validator-e5f6a7b8", name: "validator", asks: 1, state: "paused" },
		],
		usage: usage(40_000, 5_000, 0.11, 20),
		spawns: 7,
	});
}

/** The active runs of the live panel and of the list, in the order they started. */
export function activeRuns(): RunRecord[] {
	return [checkoutRun(), migrateRun(), docsRun()];
}

const REVIEW_PHASES = linear(["读每个改动文件", "逐个审查", "交叉检查边界", "汇总审查结论"], [3, 3, 2, 1]);
const REFACTOR_PHASES = linear(["梳理登录流程", "重构登录模块", "补充测试", "清理旧的登录代码"], [3, 3, 2, 1]);
const CLEANUP_PHASES = linear(["找出调试输出", "删除调试输出", "再跑一遍测试"], [2, 2, 2]);

/** The runs of the list that are over: a completed one, an errored one, a stopped one, and one another run superseded. */
export function settledRuns(): RunRecord[] {
	return [
		other({
			id: "wf-7d2e9f0a1b3c",
			name: "Review each changed file",
			status: "completed",
			createdAt: iso(NOW - 400_000),
			startedAt: iso(NOW - 400_000),
			endedAt: iso(NOW - 232_000),
			scriptPath:
				"/Users/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/review-each-9f0a1b2c.workflow.ts",
			options: { maxConcurrency: 4, subagentModel: MODEL, mcp: false },
			limits: { timeoutMs: 900_000 },
			phases: REVIEW_PHASES,
			phaseStates: allDone(REVIEW_PHASES),
			steps: finishedAsks(REVIEW_PHASES, "reviewer"),
			usage: usage(400_000, 61_000, 0.31, 30),
			spawns: 9,
		}),
		other({
			id: "wf-8e3f0a4b2c5d",
			name: "重构登录模块",
			status: "errored",
			createdAt: iso(NOW - 700_000),
			startedAt: iso(NOW - 700_000),
			endedAt: iso(NOW - 600_000),
			scriptPath:
				"/Users/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/refactor-login-0a1b2c3d.workflow.ts",
			options: { maxConcurrency: 4, subagentModel: MODEL, mcp: false },
			limits: { timeoutMs: 900_000 },
			phases: REFACTOR_PHASES,
			phaseStates: [
				{ index: 0, state: "done", entered: 1 },
				{ index: 1, state: "failed", entered: 1 },
			],
			steps: [
				...finishedAsks(REFACTOR_PHASES.slice(0, 1), "refactorer"),
				ask(4, "重构登录模块", "refactorer", "failed", {
					startedAt: NOW - 660_000,
					endedAt: NOW - 600_000,
					usage: usage(120_000, 9_000, 0.04, 22),
					error: "TestsFailed: 3 tests of the login module exit 1",
				}),
			],
			agents: [{ key: "n-refactorer-2b3c4d5e", name: "refactorer", asks: 4, state: "idle" }],
			error: { name: "TestsFailed", message: "3 tests of the login module exit 1", location: "L31:C5" },
			usage: usage(310_000, 22_000, 0.12, 26),
			spawns: 4,
		}),
		other({
			id: "wf-1a2b3c4d5e6f",
			name: "清理调试输出",
			status: "stopped",
			stopReason: "user",
			createdAt: iso(NOW - 900_000),
			startedAt: iso(NOW - 900_000),
			endedAt: iso(NOW - 888_000),
			scriptPath:
				"/Users/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/clean-debug-4d5e6f7a.workflow.ts",
			options: { maxConcurrency: 4, subagentModel: MODEL, mcp: false },
			limits: { timeoutMs: 900_000 },
			phases: CLEANUP_PHASES,
			phaseStates: [{ index: 0, state: "active", entered: 1 }],
			steps: [ask(1, "找出调试输出", "cleaner", "cancelled", { startedAt: NOW - 889_000, endedAt: NOW - 888_000 })],
			usage: usage(900, 100, 0),
			spawns: 1,
		}),
		// A run another one amended 40 seconds in: two of the six asks of its first phase were over.
		other({
			id: "wf-0f9e8d7c6b5a",
			name: "fix-checkout",
			status: "superseded",
			createdAt: iso(NOW - 1_000_000),
			startedAt: iso(NOW - 1_000_000),
			endedAt: iso(NOW - 960_000),
			options: { maxConcurrency: 8, subagentModel: MODEL, mcp: false },
			limits: { timeoutMs: 1_800_000, maxCost: 2 },
			phases: PHASES,
			phaseStates: [{ index: 0, state: "active", entered: 1 }],
			steps: finishedAsks(PHASES.slice(0, 1), "scout").slice(0, 2),
			usage: usage(21_000, 3_400, 0.01, 5),
			spawns: 2,
		}),
	];
}

/** The key of the writer, the one agent of the run that works in a worktree. */
const WRITER = "n-writer-3e4f5a6b";

/** The worktree of the writer, as the engine records it: under the run directory, on the branch that names the run and the agent. */
const WRITER_TREE: WorktreeRecord = {
	path: `worktrees/${WRITER}`,
	branch: `wf/${CHECKOUT_ID}/${WRITER}`,
	baseCommit: "9c1f7e2a4b8d60531c7a2e5f8b4d6a0c3e9f1b27",
	patchPath: `worktrees/${WRITER}.patch`,
	files: ["docs/changelog.md"],
};

/** The agents of the run of the fixture an instant later: the writer has been given its worktree. */
const TREE_AGENTS: AgentRecord[] = AGENTS.map((agent) => (agent.key === WRITER ? { ...agent, worktree: WRITER_TREE } : agent));

/** The run of the fixture an instant later: the fixer has asked, a hole of the script waits for its fill, and the writer works in a worktree. */
export function checkoutDetail(): RunRecord {
	return checkoutRun({
		artifacts: ARTIFACTS,
		questions: [QUESTION],
		holes: [HOLE],
		agents: TREE_AGENTS,
		worktreeAgents: [WRITER],
	});
}

/** The run of the fixture held up by one of the three things a run waits for. */
export function checkoutWaiting(kind: "provider" | "answer" | "hole"): RunRecord {
	if (kind === "answer") {
		return checkoutRun({ questions: [QUESTION] });
	}
	if (kind === "hole") {
		return checkoutRun({ holes: [HOLE] });
	}
	// The provider sent the reviewer away: its next attempt is twelve seconds away.
	return checkoutRun({
		steps: STEPS.map((step) => (step.id === 16 ? { ...step, state: "waiting-provider" as const, retryAt: NOW + 12_000 } : step)),
	});
}

/** The run of the fixture once it reported an item for every kind of preset it declared: a `metrics`, a `chart`, a `table`, and a `board`. */
export function presetsRun(): RunRecord {
	return checkoutRun({ reports: PRESET_REPORTS, artifacts: PRESET_ARTIFACTS });
}

/** The kinds of artifact the items section draws a block for. */
const PRESET_KINDS: ReadonlySet<ArtifactRecord["kind"]> = new Set<ArtifactRecord["kind"]>(["chart", "table", "metrics", "board"]);

/**
 * What a run looks like to the monitor, as the engine makes it: its views, and one preset per
 * artifact of a preset kind (the latest version of it), fed by the reports that carry its id.
 */
export function snapshotOf(record: RunRecord): MonitorSnapshot {
	const latest = new Map<string, ArtifactRecord>();
	for (const artifact of record.artifacts) {
		const seen = latest.get(artifact.id);
		if (PRESET_KINDS.has(artifact.kind) && (seen === undefined || artifact.version > seen.version)) {
			latest.set(artifact.id, artifact);
		}
	}
	const presets = [...latest.values()].map((artifact): PresetView => {
		const spec = artifact.spec;
		return {
			id: artifact.id,
			kind: artifact.kind as PresetView["kind"],
			title: artifact.title,
			spec: typeof spec === "object" && spec !== null ? { ...(spec as Record<string, unknown>) } : {},
			items: record.reports.filter((report) => report.tag === artifact.id).map((report) => report.item),
		};
	});
	return { ...runSnapshot(record, NOW), presets };
}

/** What a run looks like to the list of the monitor: one row of it. */
export function summaryOf(record: RunRecord): RunSummary {
	return runSummary(record, NOW);
}

/** What a run looks like to the live panel. */
export function panelRunOf(record: RunRecord): PanelRun {
	const snapshot = snapshotOf(record);
	return {
		summary: summaryOf(record),
		phases: snapshot.phases,
		steps: snapshot.steps,
		logs: snapshot.logs,
		questions: snapshot.questions,
		holes: snapshot.holes,
	};
}

/** The settings of the workspace the run of the fixture is started with. */
const SETTINGS: WorkflowSettings = {
	...DEFAULT_SETTINGS,
	subagentModel: MODEL,
	childTools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
	childExcludeTools: [],
};

/** The script of the fixture as the analyzer left it. */
const SCRIPT: CompiledScript = {
	js: "await phase('调研每个改动文件');",
	sourceMap: { version: 3, sources: [DRAFT], names: [], mappings: "" },
	preludeLines: 0,
	schemas: {},
	phases: PHASES,
	commands: ["npm test", "npx tsc --noEmit", "git status --porcelain"],
	holes: [
		{
			id: "hole-3d9a1b7c",
			name: "pickFixStrategy",
			typeName: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
			line: 27,
			column: 5,
			start: 412,
			end: 508,
			bindings: HOLE.bindings,
		},
	],
	agentNames: ["scout", "fixer"],
	agentRefs: [
		{ name: "reviewer", line: 18, column: 9 },
		{ name: "writer", line: 19, column: 9 },
	],
	models: [],
	askCount: 14,
	scriptHash: "ab".repeat(32),
};

/** The script of the fixture as it was compiled. */
const SOURCE: ScriptSource = { text: SCRIPT.js, path: DRAFT };

/** The agent definitions the script of the fixture reads: `reviewer` from the project, `writer` from the user. */
const DEFINITIONS: PlanDefinition[] = [
	{ name: "reviewer", scope: "project" },
	{ name: "writer", scope: "user" },
];

/** What the new run will do: the plan the confirmation dialog and the `workflow` result row show. */
export function plan(): PlanView {
	// The session of the mockups thinks at high, which the model row of the dialog says beside the model.
	return planView(checkoutRun(), {
		script: SCRIPT,
		source: SOURCE,
		settings: SETTINGS,
		definitions: DEFINITIONS,
		thinking: "high",
	});
}

/**
 * The run of the fixture once it is over, in one of the three ways a run settles. The run of the
 * mockups went 4m 02s, and the one the budget stopped 9m 41s.
 */
function settled(kind: "completed" | "errored" | "stopped"): RunRecord {
	const length = kind === "completed" ? 242_000 : kind === "errored" ? 150_000 : 581_000;
	// A settled run went from its start to its end; the view reads the time between the two.
	const base: Partial<RunRecord> = { status: kind, startedAt: iso(NOW - length), endedAt: iso(NOW), artifacts: ARTIFACTS };
	if (kind === "completed") {
		return checkoutRun({
			...base,
			phaseStates: [
				{ index: 0, state: "done", entered: 1 },
				{ index: 1, state: "done", entered: 1 },
				{ index: 2, state: "done", entered: 2 },
				{ index: 3, state: "done", entered: 1 },
				{ index: 4, state: "done", entered: 1 },
			],
			// Fourteen asks over: the nine of the first two phases, four in the loop, and the last one.
			steps: [
				...STEPS.slice(0, 12),
				...finishedAsks(PHASES.slice(3, 4), "fixer", 13),
				...finishedAsks(PHASES.slice(4), "writer", 20),
			],
			usage: usage(1_870_000, 131_000, 0.61, 96),
			result: { value: { reviewed: 4, blockers: 0, report: "最终报告.md" } },
		});
	}
	if (kind === "errored") {
		// The fixer's second ask of the loop ran out of tool calls.
		return checkoutRun({
			...base,
			phaseStates: [
				{ index: 0, state: "done", entered: 1 },
				{ index: 1, state: "done", entered: 1 },
				{ index: 2, state: "done", entered: 3 },
				{ index: 3, state: "failed", entered: 2 },
			],
			steps: STEPS.slice(0, 14),
			error: { name: "AgentFailed", message: "fixer: 200 tool calls without a final answer (ask #11)", location: "L18:C9" },
			usage: usage(1_240_000, 86_800, 0.42, 80),
		});
	}
	// The cost limit stopped the run in its second phase, six asks over.
	return checkoutRun({
		...base,
		stopReason: "budget",
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "active", entered: 1 },
		],
		steps: [...STEPS.slice(0, 6), ask(8, "实现修复", "fixer", "cancelled")],
		error: { name: "BudgetExceeded", message: "max cost $2.00 reached" },
		usage: usage(5_900_000, 410_000, 2, 210),
	});
}

/** The data of the cards of section 6 of the fixture, as the engine appends them. */
export interface Cards {
	started: StartedCardData;
	completed: SettledCardData;
	errored: SettledCardData;
	stopped: SettledCardData;
	question: QuestionCardData;
	hole: HoleCardData;
}

/** The data of the cards of section 6 of the fixture, as the engine appends them. */
export function cards(): Cards {
	const asked = checkoutWaiting("answer");
	return {
		started: startedCard(checkoutRun()),
		completed: settledCard(settled("completed")),
		errored: settledCard(settled("errored")),
		stopped: settledCard(settled("stopped")),
		question: questionCard(asked, QUESTION),
		hole: holeCard(checkoutDetail(), HOLE),
	};
}

/** The messages of the fixer's session, as the transcript view shows them. */
export const TRANSCRIPT: TranscriptLine[] = [
	{ role: "user", text: "Make the coupon test pass without touching the retry path" },
	{ role: "assistant", text: "I'll read the test and the checkout code first." },
	{ role: "toolCall", text: "read src/checkout.test.ts" },
	{ role: "toolResult", text: "export const coupon = () => {\n  retry(3);\n};" },
	{
		role: "assistant",
		text: "The test expects three attempts and the code reads the count from config, so I'll align the test.",
	},
	{ role: "toolCall", text: "edit src/checkout.test.ts" },
	{ role: "toolResult", text: "ok" },
	{ role: "assistant", text: "Running the coupon test now." },
	{ role: "toolCall", text: "bash npm test -- coupon" },
];

/** The phases of the fixture as its graph shows them. */
export const LOOP_PHASES = snapshotOf(checkoutRun()).phases;

/** Phases with names longer than a graph line holds, for the ladder of section 7. */
export function longPhases(): PhaseView[] {
	const [first, second, third, ...rest] = LOOP_PHASES;
	return [
		{ ...first, name: "调研每个改动文件及其调用方，确认影响范围" },
		{ ...second, name: "实现修复：把重试次数改为读取配置" },
		{ ...third, name: "Check that the tests still pass after the retry change" },
		...rest,
	];
}

/** Twelve phases in a line without a loop, the first nine over and the tenth going. */
export function manyPhases(): PhaseView[] {
	const names = [
		"调研每个改动文件",
		"实现修复",
		"Check that the tests still pass",
		"修复剩余失败",
		"汇总并产出最终报告",
		"交叉检查边界条件",
		"更新文档",
		"清理调试输出",
		"复查变更",
		"运行完整测试",
		"整理产出",
		"收尾",
	];
	const none: PhaseView = {
		index: 0,
		name: "",
		state: "pending",
		asks: { done: 0, total: 0 },
		commands: { done: 0, total: 0 },
		failed: 0,
		rounds: 1,
		successors: [],
	};
	return names.map((name, index) => ({
		...none,
		index,
		name,
		state: index < 9 ? "done" : index === 9 ? "active" : "pending",
		successors: index === names.length - 1 ? [] : [index + 1],
	}));
}

/** A tool call and its result: what the two slots of a tool row get. */
export interface ToolRow {
	tool: ToolName;
	args: object;
	details: WorkflowToolDetails;
}

/** The tool calls and results of section 6 of the fixture. */
export function toolRows(): ToolRow[] {
	return [
		{
			tool: "workflow",
			args: { action: "create", name: NAME },
			details: { kind: "started", runId: CHECKOUT_ID, status: "running", draftPath: DRAFT, plan: plan() },
		},
		{
			tool: "workflow_run",
			args: { action: "get", run_id: CHECKOUT_ID },
			details: { kind: "snapshot", snapshot: snapshotOf(checkoutWaiting("answer")) },
		},
		{
			tool: "workflow_steer",
			args: { run_id: CHECKOUT_ID, agent: "reviewer", message: "Skip the coupon test, look at the lock leak first" },
			details: { kind: "steered", runId: CHECKOUT_ID, state: "delivered" },
		},
		{
			tool: "workflow_reply",
			args: { action: "answer", run_id: CHECKOUT_ID, question_id: QUESTION.id, message: "Keep the old limit." },
			details: { kind: "answered", questionId: QUESTION.id, delivered: true },
		},
		{
			tool: "workflow_delegate",
			args: {
				action: "run",
				tasks: [
					{ agent: "reviewer", task: "Review the retry path" },
					{ agent: "judge", task: "Judge the fix" },
				],
			},
			details: { kind: "started", runId: "wf-9b0d2e4f61aa", status: "running" },
		},
	];
}

/**
 * What `/agent list` prints in the workspace of the fixture, as the command writes its lines: the
 * name, the scope, the model where the definition names one, and the first line of the
 * description. A definition that cannot be used starts with `!` and says why.
 */
export const AGENT_LIST: string[] = [
	`scout · project · model ${MODEL} · Reads what the changed files do and reports it, one finding per item.`,
	`fixer · project · model ${MODEL} · Fixes the failing tests of a change and leaves what passes alone.`,
	"reviewer · user · Reviews a diff for defects, and asks before it changes a file outside the diff.",
	"writer · project · Drafts the changelog entry and the release notes of a change.",
	`! judge · project · /Users/ning/Developer/ningh123/pi-workflow/.pi/agents/judge.md cannot be used: version 2 is not supported, the latest is 1`,
];
