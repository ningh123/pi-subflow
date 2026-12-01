import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";

import { type Painter, spanText, type Token } from "../tui/format.ts";
import {
	LivePanel,
	type LivePanelSource,
	layoutPanel,
	livePanelFactory,
	type PanelRun,
	PULSE_MS,
	pulses,
} from "../tui/live-panel.ts";
import type { HoleView, PhaseStatus, PhaseView, RunSummary, RunView, StepView } from "../tui/view.ts";

/** The moment every layout is made for. */
const NOW = Date.UTC(2026, 10, 24, 3, 0, 0);

function phase(name: string, index: number, state: PhaseStatus, extra: Partial<PhaseView> = {}): PhaseView {
	return {
		index,
		name,
		state,
		asks: { done: 0, total: 0 },
		commands: { done: 0, total: 0 },
		failed: 0,
		rounds: 1,
		successors: index === 4 ? [] : [index + 1],
		...extra,
	};
}

/** The five phases of the display fixture: the fourth loops back to the third. */
const PHASES: PhaseView[] = [
	phase("调研每个改动文件", 0, "done", { asks: { done: 6, total: 6 }, commands: { done: 1, total: 1 } }),
	phase("实现修复", 1, "done", { asks: { done: 3, total: 3 }, commands: { done: 1, total: 1 } }),
	phase("Check that the tests still pass", 2, "done", { commands: { done: 1, total: 1 }, rounds: 3 }),
	phase("修复剩余失败", 3, "active", { asks: { done: 2, total: 4 }, failed: 1, rounds: 2, successors: [2, 4] }),
	phase("汇总并产出最终报告", 4, "pending", { asks: { done: 0, total: 1 }, rounds: 0 }),
];

/** Thirty phases in a chain: twenty-seven done, one active, two pending. */
const THIRTY: PhaseView[] = Array.from({ length: 30 }, (_, index) =>
	phase(index === 27 ? "收尾" : `阶段 ${index + 1}`, index, index < 27 ? "done" : index === 27 ? "active" : "pending"),
);

function step(id: number, agent: string, startedAgo: number, activity: string, extra: Partial<StepView> = {}): StepView {
	return {
		id,
		kind: "ask",
		phase: 3,
		agent,
		label: `Task of ${agent}`,
		state: "running",
		startedAt: NOW - startedAgo,
		activity,
		...extra,
	};
}

/** Four asks in flight, oldest first, and a fifth waiting for a slot. */
const STEPS: StepView[] = [
	step(14, "fixer", 64_000, "bash npm test -- coupon"),
	step(15, "reviewer", 42_000, "read src/checkout.ts"),
	step(16, "writer", 31_000, "edit docs/changelog.md"),
	step(17, "scout", 18_000, "grep 'retryCount <' src"),
	{
		id: 18,
		kind: "ask",
		phase: 3,
		agent: "fixer",
		label: "Verify the retry path keeps the old 3-attempt limit",
		state: "queued",
	},
];

const LOGS = [
	{ at: NOW - 150_000, phase: 2, message: "npm test exited 1: 3 failing (coupon, retry, lock)" },
	{ at: NOW - 31_000, phase: 3, message: "writer: session reused from ask #7" },
];

function view(extra: Partial<RunView> = {}): RunView {
	return {
		id: "wf-4c1a9b7e2d30",
		name: "修复 checkout 失败的测试",
		status: "running",
		startedAt: NOW - 192_000,
		elapsedMs: 192_000,
		model: "",
		maxConcurrency: 8,
		source: { kind: "script", label: "/runs/drafts/fix-checkout-7f3a.workflow.ts" },
		waiting: "none",
		usage: { input: 1_236_000, output: 86_200, costUsd: 0.42 },
		budgets: {
			timeout: { used: 192_000, limit: 1_800_000 },
			toolCalls: { used: 18, limit: 40 },
			cost: { used: 0.42, limit: 2 },
		},
		...extra,
	};
}

const SUMMARY: RunSummary = { run: view(), phasesFinished: 3, phasesTotal: 5, asks: { done: 11, total: 14 } };

/** The run of every display mockup, as the panel reads it. */
function run(extra: Partial<PanelRun> = {}): PanelRun {
	return { summary: SUMMARY, phases: PHASES, steps: STEPS, logs: LOGS, questions: [], holes: [], ...extra };
}

/** The fixture with another run view; the counts of the summary stay. */
const withView = (runView: Partial<RunView>, extra: Partial<PanelRun> = {}): PanelRun =>
	run({ ...extra, summary: { ...SUMMARY, ...extra.summary, run: view(runView) } });

/** A run that waits for the answer to a question of its subagent. */
const ASKING: PanelRun = {
	summary: {
		run: view({
			id: "wf-9b0d2f7a41cc",
			name: "补充 API 文档",
			startedAt: NOW - 48_000,
			elapsedMs: 48_000,
			waiting: "answer",
			usage: { input: 9_100, output: 1_200, costUsd: 0.03 },
			budgets: {
				timeout: { used: 48_000, limit: 1_800_000 },
				toolCalls: { used: 0, limit: 40 },
				cost: { used: 0.03, limit: 2 },
			},
		}),
		phasesFinished: 1,
		phasesTotal: 3,
		asks: { done: 1, total: 6 },
	},
	phases: [
		phase("读现有文档", 0, "done", { asks: { done: 1, total: 1 }, successors: [1] }),
		phase("更新 README 与 docs/", 1, "active", { asks: { done: 0, total: 4 }, successors: [2] }),
		phase("校对链接", 2, "pending", { asks: { done: 0, total: 1 }, commands: { done: 0, total: 1 }, rounds: 0 }),
	],
	steps: [
		{
			id: 4,
			kind: "ask",
			phase: 1,
			agent: "docs-writer",
			label: "Update README retry section",
			state: "waiting-answer",
			startedAt: NOW - 20_000,
		},
	],
	logs: [],
	questions: [
		{
			id: "q-7a1b2c3d",
			agent: "docs-writer",
			question: "README 里的重试次数要改成 5 吗，还是等配置迁移完成？",
			evidence: "",
			askedAt: NOW - 20_000,
		},
	],
	holes: [],
};

/** A run with one ask going and one held by a pause. */
const MIGRATING: PanelRun = {
	summary: {
		run: view({
			id: "wf-2e7c4d1a90bb",
			name: "迁移配置到新格式",
			startedAt: NOW - 63_000,
			elapsedMs: 63_000,
			usage: { input: 40_000, output: 5_000, costUsd: 0.11 },
			budgets: {
				timeout: { used: 63_000, limit: 1_800_000 },
				toolCalls: { used: 0, limit: 40 },
				cost: { used: 0.11, limit: 2 },
			},
		}),
		phasesFinished: 1,
		phasesTotal: 3,
		asks: { done: 5, total: 14 },
	},
	phases: [
		phase("导出旧配置", 0, "done", { asks: { done: 2, total: 2 }, successors: [1] }),
		phase("迁移配置到新格式", 1, "active", { asks: { done: 3, total: 5 }, successors: [1, 2] }),
		phase("校验结果", 2, "pending", { asks: { done: 0, total: 7 }, rounds: 0 }),
	],
	steps: [
		{
			id: 21,
			kind: "ask",
			phase: 1,
			agent: "migrator",
			label: "Migrate the schema",
			state: "running",
			startedAt: NOW - 31_000,
			activity: "edit config/schema.json",
		},
		{
			id: 22,
			kind: "ask",
			phase: 1,
			agent: "validator",
			label: "Validate the schema",
			state: "paused",
			startedAt: NOW - 12_000,
			activity: "read config/schema.json",
		},
	],
	logs: [],
	questions: [],
	holes: [],
};

/** Three runs at once, the second of them waiting for the user. */
const THREE: PanelRun[] = [run(), ASKING, MIGRATING];

/** A plain run of one phase and no tokens, busy until `quietAgo` milliseconds ago. */
/** `count` plain runs: the first is the most recently active and the last the least. */
const MANY = (count: number): PanelRun[] =>
	Array.from({ length: count }, (_, index) => plainRun(`run ${index + 1}`, 1_000 + index * 10));

function plainRun(name: string, quietAgo: number, extra: Partial<RunView> = {}): PanelRun {
	return {
		summary: {
			run: view({
				id: `wf-${name}`,
				name,
				startedAt: NOW - 100_000,
				elapsedMs: 100_000,
				usage: { input: 0, output: 0, costUsd: 0.42 },
				...extra,
			}),
			phasesFinished: 0,
			phasesTotal: 1,
			asks: { done: 0, total: 0 },
		},
		phases: [phase("收尾", 0, "active", { successors: [] })],
		steps: [
			{
				id: 1,
				kind: "ask",
				phase: 0,
				agent: "worker",
				label: "Work",
				state: "running",
				startedAt: NOW - quietAgo,
				activity: "read a.ts",
			},
		],
		logs: [],
		questions: [],
		holes: [],
	};
}

function layout(
	runs: readonly PanelRun[],
	width: number,
	rows = 40,
	expanded = false,
): { lines: string[]; omitted: readonly PanelRun[] } {
	const { lines, omitted } = layoutPanel(runs, { width, rows, now: NOW, expanded });
	return { lines: lines.map((line) => spanText(line)), omitted };
}

const linesOf = (runs: readonly PanelRun[], width: number, rows = 40, expanded = false): string[] =>
	layout(runs, width, rows, expanded).lines;
const firstLine = (target: PanelRun, width = 120): string => linesOf([target], width)[0] ?? "";
const nowLine = (target: PanelRun, width = 120): string => linesOf([target], width)[2] ?? "";

/** The names of the runs that got a block, read off the first line of each block. */
function blockNames(lines: readonly string[], blockHeight = 3): string[] {
	const start = lines[0]?.startsWith(" +") ? 1 : 0;
	const names: string[] = [];
	for (let index = start; index < lines.length - 1; index += blockHeight) {
		names.push(
			(lines[index] ?? "")
				.trim()
				.replace(/^(Workflow|Delegation) /, "")
				.split(" · ")[0] ?? "",
		);
	}
	return names;
}

/** The line holds `left` from its first column and `right` ending at its last, with a gap between. */
function assertFlush(line: string | undefined, left: string, right: string, width: number): void {
	assert.ok(line !== undefined, "the line exists");
	assert.ok(line.startsWith(`${left}  `), `${JSON.stringify(line)} does not start with ${JSON.stringify(left)}`);
	assert.ok(line.endsWith(right), `${JSON.stringify(line)} does not end with ${JSON.stringify(right)}`);
	assert.equal(visibleWidth(line), width);
}

describe("layoutPanel with one run", () => {
	it("is four lines from 96 columns, as in the display mockup", () => {
		const lines = linesOf([run()], 120);
		assert.deepEqual(lines.slice(0, 3), [
			" Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 11/14 · round 2",
			" ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告",
			" ◉ fixer · bash npm test -- coupon · 1m 04s   ◉ reviewer · read src/checkout.ts · 42s   +2: writer, scout",
		]);
		assertFlush(lines[3], " commands 3/3 · ↑1.2M ↓86k · $0.42 of $2.00", "/workflow", 120);
		assert.equal(lines.length, 4);
		assert.equal(linesOf([run()], 96).length, 4);
	});

	it("is three lines from 40 columns, with the cost beside /workflow from 80", () => {
		const at80 = linesOf([run()], 80);
		assert.deepEqual(at80.slice(0, 2), [
			" Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 11/14 · round 2",
			" ✓ 调研每个… → ✓ 实现修复 → ✓ Check tha… → ◉ 修复剩余… ↺ → ○ 汇总并产…",
		]);
		// Beside the cost only the first step fits, and without its elapsed time.
		assertFlush(at80[2], " ◉ fixer · bash npm test -- coupon   +3 more", "$0.42 of $2.00 · /workflow", 80);
		const at79 = linesOf([run()], 79);
		assertFlush(at79[2], " ◉ fixer · bash npm test -- coupon · 1m 04s   +3 more", "/workflow", 79);
		assert.equal(at79.length, 3);
		assert.equal(linesOf([run()], 40).length, 3);
	});

	it("is two lines below 40 columns: the graph goes and phases moves into the header", () => {
		// The word of the kind gives way below the rung where it no longer leaves the name its floor.
		assert.deepEqual(linesOf([run()], 39), [" 修复 checkout … · phases 3/5 · 3m 12s", " ◉ fixer · bash n…   +3 more  /workflow"]);
		assert.deepEqual(linesOf([run()], 36), [" 修复 checkou… · phases 3/5 · 3m 12s", " ◉ fixer · bas…   +3 more  /workflow"]);
		assert.equal(linesOf([run()], 40).length, 3);
	});

	it("is the mockup of 60 columns", () => {
		const lines = linesOf([run()], 60);
		assert.deepEqual(lines.slice(0, 2), [
			" Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5",
			" ✓3 → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告",
		]);
		assertFlush(lines[2], " ◉ fixer · bash npm test -- coupon   +3 more", "/workflow", 60);
	});

	it("names the key that folds it from 96 columns, and the key that expands it from 80", () => {
		// The folded form names the key on the totals line, which only the wide form has.
		assert.ok(linesOf([run()], 96)[3]?.endsWith("ctrl+o expand · /workflow"), JSON.stringify(linesOf([run()], 96)[3]));
		assert.equal(
			linesOf([run()], 95).some((line) => line.includes("ctrl+o")),
			false,
		);
		// The expanded form names it on the line that closes it, from 80 columns.
		assert.ok(linesOf([run()], 80, 40, true).at(-1)?.endsWith("ctrl+o fold · /workflow"));
		assert.equal(
			linesOf([run()], 79, 40, true).some((line) => line.includes("ctrl+o")),
			false,
		);
	});

	it("names the key the size carries, and reads no keymap of its own", () => {
		// A layout is made from its inputs alone: the key comes in with the size, as the keymap of pi names it.
		const rebound = layoutPanel([run()], { width: 96, rows: 40, now: NOW, key: "ctrl+t" }).lines.map((line) => spanText(line));
		assert.ok(rebound[3]?.endsWith("ctrl+t expand · /workflow"), JSON.stringify(rebound[3]));
		// A size that names no key gets the one pi ships.
		assert.ok(linesOf([run()], 96)[3]?.endsWith("ctrl+o expand · /workflow"));
	});
});

describe("the expanded panel of one run", () => {
	it("gives every live step, queued step, and log line its own line, and ends with the key that folds it", () => {
		const lines = linesOf([run()], 120, 40, true);
		assert.deepEqual(lines.slice(0, 8), [
			" Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 11/14 · round 2",
			" ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告",
			" ◉ fixer · bash npm test -- coupon · 1m 04s",
			" ◉ reviewer · read src/checkout.ts · 42s",
			" ◉ writer · edit docs/changelog.md · 31s",
			" ◉ scout · grep 'retryCount <' src · 18s",
			" ○ fixer · queued · Verify the retry path keeps the old 3-attempt limit",
			" · npm test exited 1: 3 failing (coupon, retry, lock)",
		]);
		assert.deepEqual(lines.slice(8, 9), [" · writer: session reused from ask #7"]);
		assertFlush(lines[9], " commands 3/3 · ↑1.2M ↓86k · $0.42 of $2.00", "ctrl+o fold · /workflow", 120);
		assert.equal(lines.length, 10);
	});

	it("puts a waiting question above the steps that wait for it", () => {
		const lines = linesOf([ASKING], 120, 40, true);
		assert.deepEqual(lines.slice(0, 3), [
			" Workflow 补充 API 文档 · waiting for your answer · reply in chat · 48s · phases 1/3 · asks 1/6",
			" ✓ 读现有文档 → ◉ 更新 README 与 docs/ → ○ 校对链接",
			" ? docs-writer asks: README 里的重试次数要改成 5 吗，还是等配置迁移完成？",
		]);
		// The step of the question is not listed twice.
		assert.equal(
			lines.some((line) => line.includes("Update README retry section")),
			false,
		);
	});

	it("keeps the bound of the panel and counts what it left out on the line before the totals", () => {
		const queued: StepView[] = Array.from({ length: 9 }, (_, index) => ({
			id: 30 + index,
			kind: "ask",
			phase: 3,
			agent: `scout-${index + 1}`,
			label: `Check retry path ${index + 1}`,
			state: "queued",
		}));
		const lines = linesOf([run({ steps: [...STEPS, ...queued] })], 120, 40, true);
		assert.equal(lines.length, 13);
		assert.equal(lines.at(-2), " +7 more");
		assertFlush(lines.at(-1), " commands 3/3 · ↑1.2M ↓86k · $0.42 of $2.00", "ctrl+o fold · /workflow", 120);
	});

	it("shows what a step thinks or writes in its status, and gives that up before the metrics", () => {
		const writing = run({
			steps: [
				{
					...step(14, "reviewer", 64_000, "read src/a.ts", { tokens: { input: 1_200, output: 300 } }),
					writing: { kind: "thinking", tail: "the retry path is only used once" },
				},
			],
			logs: [],
		});
		const line = linesOf([writing], 120, 40, true).find((entry) => entry.includes("reviewer")) ?? "";
		assert.equal(line, " ◉ reviewer · thinking · the retry path is only used once · 1m 04s · ↑1.2k ↓300");
		// Narrow, the tail is what the metrics do not need.
		const narrow = linesOf([writing], 60, 40, true).find((entry) => entry.includes("reviewer")) ?? "";
		assert.ok(narrow.startsWith(" ◉ reviewer · thinking · the retry"), JSON.stringify(narrow));
		assert.ok(narrow.endsWith("1m 04s · ↑1.2k ↓300"), JSON.stringify(narrow));
		assert.equal(visibleWidth(narrow), 60);
	});

	it("keeps the metrics of a step whole while its status gives way", () => {
		const long = run({
			steps: [
				step(14, "review-tests", 64_000, "bash grep -n 'assert' __tests__/index-surface.test.ts some/other/path.ts", {
					tokens: { input: 12_000, output: 3_100 },
				}),
			],
			logs: [],
		});
		const narrow = linesOf([long], 60, 40, true);
		const line = narrow.find((entry) => entry.includes("review-tests")) ?? "";
		// The status gives way, and the elapsed time and the tokens of the step stay whole.
		assert.equal(line, " ◉ review-tests · bash grep -n 'asser… · 1m 04s · ↑12k ↓3.1k", JSON.stringify(narrow));
		assert.equal(visibleWidth(line), 60);
		// With room to spare the whole status shows, and the metrics keep their place at the end.
		const wide = linesOf([long], 120, 40, true).find((entry) => entry.includes("review-tests")) ?? "";
		assert.ok(wide.endsWith("· 1m 04s · ↑12k ↓3.1k"), JSON.stringify(wide));
		assert.ok(wide.includes("some/other/path.ts"), JSON.stringify(wide));
	});

	it("keeps the metrics of a step that gives its name the rest of the line, and reads who and what first below that", () => {
		const long = run({
			steps: [
				step(
					14,
					"review-every-single-changed-file-in-the-tree",
					64_000,
					"bash grep -n 'assert' __tests__/index-surface.test.ts",
					{ tokens: { input: 12_000, output: 3_100 } },
				),
			],
			logs: [],
		});
		// A name of forty columns leaves the metrics the room they need: the name gives way, not the metrics.
		const wide = linesOf([long], 60, 40, true).find((entry) => entry.includes("review-every")) ?? "";
		assert.equal(wide, " ◉ review-every-single-changed-file-i… · 1m 04s · ↑12k ↓3.1k");
		assert.equal(visibleWidth(wide), 60);
		// Below that the line says who and what, and the metrics wait for a wider one.
		const narrow = linesOf([long], 24, 40, true).find((entry) => entry.includes("review-every")) ?? "";
		assert.equal(narrow, " ◉ review-every-single-…");
		assert.equal(visibleWidth(narrow), 24);
	});

	it("reads a reply a step writes as writing, as it reads a thought as thinking", () => {
		const replying = run({
			steps: [{ ...step(14, "reviewer", 64_000, "read src/a.ts"), writing: { kind: "text", tail: "the retry path is fine" } }],
			logs: [],
		});
		const line = linesOf([replying], 120, 40, true).find((entry) => entry.includes("reviewer")) ?? "";
		assert.equal(line, " ◉ reviewer · writing · the retry path is fine · 1m 04s");
	});

	it("is the single-run form only: blocks of several runs stay compact, whatever the key says", () => {
		assert.deepEqual(linesOf(THREE, 120, 40, true), linesOf(THREE, 120));
	});

	it("lists a waiting question, a waiting hole, and a step the provider sent away above the steps", () => {
		const held: PanelRun = run({
			summary: { ...SUMMARY, run: view({ waiting: "hole" }) },
			questions: [{ id: "q-1", agent: "docs-writer", question: "重试次数改成 5 吗？", evidence: "", askedAt: NOW - 20_000 }],
			holes: [{ id: "h-1", name: "pickRollout", type: "Rollout", prompt: "谁先拿到这次改动？", line: 12, bindings: [] }],
			steps: [
				step(21, "fixer", 64_000, "bash npm test -- coupon"),
				step(22, "provider", 31_000, "bash npm test", { state: "waiting-provider" }),
			],
		});
		const lines = linesOf([held], 120, 40, true);
		assert.deepEqual(lines.slice(2, 6), [
			" ? docs-writer asks: 重试次数改成 5 吗？",
			" + hole pickRollout: 谁先拿到这次改动？",
			" ◉ fixer · bash npm test -- coupon · 1m 04s",
			" … provider · waiting for provider · 31s",
		]);
		// The step the provider sent away keeps the glyph of its wait, whatever frame the panel is asked for.
		const pulsed = layoutPanel([held], { width: 120, rows: 40, now: NOW, pulse: 2, expanded: true }).lines.map((line) =>
			spanText(line),
		);
		assert.ok(pulsed.includes(" … provider · waiting for provider · 31s"), JSON.stringify(pulsed));
	});

	it("names the token of every piece of an expanded line", () => {
		assert.deepEqual(marked([run()], 2, 120, true).slice(0, 8), [
			"text: ",
			"accent:◉",
			"text: ",
			"text:fixer",
			"dim: · ",
			"muted:bash npm test -- coupon",
			"dim: · ",
			"dim:1m 04s",
		]);
		// A step that waits for a slot: a muted ring, its name, the state, and its instructions.
		assert.deepEqual(marked([run()], 6, 120, true).slice(0, 8), [
			"text: ",
			"muted:○",
			"text: ",
			"text:fixer",
			"dim: · ",
			"muted:queued",
			"dim: · ",
			"muted:Verify the retry path keeps the old 3-attempt limit",
		]);
		// A log line ends the items, behind a dim dot.
		assert.deepEqual(marked([run()], 7, 120, true), [
			"text: ",
			"dim:·",
			"text: ",
			"muted:npm test exited 1: 3 failing (coupon, retry, lock)",
		]);
	});

	it("keeps the waiting items and the steps oldest first when it has to cut, and counts what it cut", () => {
		const queued: StepView[] = Array.from({ length: 9 }, (_, index) => ({
			id: 30 + index,
			kind: "ask",
			phase: 3,
			agent: `scout-${index + 1}`,
			label: `Check retry path ${index + 1}`,
			state: "queued",
		}));
		const crowded = run({
			questions: [{ id: "q-1", agent: "docs-writer", question: "重试次数改成 5 吗？", evidence: "", askedAt: NOW - 20_000 }],
			holes: [{ id: "h-1", name: "pickRollout", type: "Rollout", prompt: "谁先拿到这次改动？", line: 12, bindings: [] }],
			steps: [...STEPS, ...queued],
		});
		// 18 items in 9 lines between the graph and the totals: the last of them counts the 9 that are left out.
		const lines = linesOf([crowded], 120, 40, true);
		assert.deepEqual(lines.slice(2, 5), [
			" ? docs-writer asks: 重试次数改成 5 吗？",
			" + hole pickRollout: 谁先拿到这次改动？",
			" ◉ fixer · bash npm test -- coupon · 1m 04s",
		]);
		assert.equal(lines.at(-2), " +9 more");
		assertFlush(lines.at(-1), " commands 3/3 · ↑1.2M ↓86k · $0.42 of $2.00", "ctrl+o fold · /workflow", 120);
	});

	it("pulses the glyph of a live step through the frames it is given, and keeps the title of the run still", () => {
		const pulsed = layoutPanel([run()], { width: 120, rows: 40, now: NOW, pulse: 2 }).lines.map((line) => spanText(line));
		// The first line is the title of the run: its glyph holds whatever frame asks for the panel.
		assert.ok(pulsed[0]?.includes("Workflow 修复 checkout 失败的测试"), JSON.stringify(pulsed[0]));
		// The line of the step moves: what it does now is what the pulse tells apart.
		assert.ok(pulsed[2]?.includes("◎ fixer"), JSON.stringify(pulsed[2]));
		// A paused step keeps the glyph of its pause, whatever the frame.
		const paused = layoutPanel([MIGRATING], { width: 120, rows: 40, now: NOW, pulse: 5, expanded: true }).lines.map((line) =>
			spanText(line),
		);
		assert.ok(paused.includes(" ◍ migrator · edit config/schema.json · 31s"), JSON.stringify(paused));
		assert.ok(paused.includes(" ║ validator · paused · 12s"), JSON.stringify(paused));
	});
});

describe("pulses", () => {
	/** A run that stopped, with no step of it left running. */
	const settled = withView({ status: "completed" }, { steps: [] });
	/** A run whose only step a pause holds. */
	const pausedRun = withView(
		{ status: "paused" },
		{
			steps: [step(40, "worker", 12_000, "read a.ts", { state: "paused" })],
		},
	);
	/** A run held by a hole, its step waiting for the answer. */
	const heldForHole = run({
		summary: { ...SUMMARY, run: view({ waiting: "hole" }) },
		questions: [],
		holes: [{ id: "h-1", name: "pickRollout", type: "Rollout", prompt: "谁先拿到这次改动？", line: 12, bindings: [] }],
		steps: [step(41, "worker", 12_000, "edit a.ts", { state: "waiting-answer" })],
	});
	/** A run the provider sent away. */
	const providerRun = withView(
		{ waiting: "provider" },
		{
			steps: [step(42, "worker", 12_000, "bash npm test", { state: "waiting-provider" })],
		},
	);

	it("is true while a step works, and holds for every run of the panel", () => {
		assert.equal(pulses([run()]), true);
		// One run that waits beside one that works still moves.
		assert.equal(pulses([ASKING, MIGRATING]), true);
		// What moves is the glyph of a step, never the title of the run above it.
		const titled = layoutPanel([run()], { width: 120, rows: 40, now: NOW, pulse: 3, expanded: true }).lines.map((line) =>
			spanText(line),
		);
		assert.ok(titled[0]?.includes(" Workflow 修复 checkout 失败的测试"), JSON.stringify(titled[0]));
	});

	it("is false while every step is paused, settled, waiting, queued, or between two steps", () => {
		assert.equal(pulses([]), false);
		assert.equal(pulses([settled]), false);
		assert.equal(pulses([pausedRun]), false);
		assert.equal(pulses([ASKING]), false);
		assert.equal(pulses([heldForHole]), false);
		assert.equal(pulses([providerRun]), false);
		// A run that goes on while its only step waits for an answer keeps `◉` there: no frame would change it.
		assert.equal(pulses([run({ steps: [step(43, "worker", 12_000, "edit a.ts", { state: "waiting-answer" })] })]), false);
		// So does a run between two steps, whose only step waits for a slot.
		assert.equal(
			pulses([withView({ status: "running" }, { steps: [step(44, "worker", 12_000, "read a.ts", { state: "queued" })] })]),
			false,
		);
	});
});

describe("the header of a run", () => {
	it("swaps the glyph for what the run waits for and says where to answer", () => {
		assert.equal(
			firstLine(withView({ waiting: "answer" })),
			" Workflow 修复 checkout 失败的测试 · waiting for your answer · reply in chat · 3m 12s · phases 3/5 · asks 11/14",
		);
		assert.equal(
			firstLine(withView({ waiting: "hole" })),
			" Workflow 修复 checkout 失败的测试 · waiting for hole fill · fill in chat · 3m 12s · phases 3/5 · asks 11/14 · round 2",
		);
		assert.equal(
			firstLine(withView({ waiting: "provider" })),
			" Workflow 修复 checkout 失败的测试 · waiting for provider · 3m 12s · phases 3/5 · asks 11/14 · round 2",
		);
	});

	it("reads a paused run as ║ name · paused · elapsed", () => {
		assert.equal(
			firstLine(withView({ status: "paused" })),
			" Workflow 修复 checkout 失败的测试 · paused · 3m 12s · phases 3/5 · asks 11/14 · round 2",
		);
	});

	it("says how long until the provider is asked again, as the view has shaped it", () => {
		assert.equal(
			firstLine(withView({ waiting: "provider", retryIn: "12s" })),
			" Workflow 修复 checkout 失败的测试 · waiting for provider · retry in 12s · 3m 12s · phases 3/5 · asks 11/14 · round 2",
		);
		// A long wait keeps the shape of every duration of the panel, and the header drops what no longer fits.
		assert.equal(
			linesOf([withView({ waiting: "provider", retryIn: "1m 05s" })], 80)[0],
			" Workflow 修复 checkout 失败… · waiting for provider · retry in 1m 05s · 3m 12s",
		);
	});

	it("says nothing about a retry when every attempt of the waiting steps is due", () => {
		assert.equal(
			firstLine(withView({ waiting: "provider", retryIn: undefined })),
			" Workflow 修复 checkout 失败的测试 · waiting for provider · 3m 12s · phases 3/5 · asks 11/14 · round 2",
		);
	});

	it("gives up the retry time before the name gets shorter than eight columns", () => {
		const waiting = withView({ waiting: "provider", retryIn: "12s" });
		// At 65 columns the retry time still fits beside a name cut to its floor.
		assert.equal(linesOf([waiting], 65)[0], " Workflow 修复 ch… · waiting for provider · retry in 12s · 3m 12s");
		// At 64 it would fit only beside a shorter name, so it goes and the name keeps its columns.
		assert.equal(linesOf([waiting], 64)[0], " Workflow 修复 checkout 失败的… · waiting for provider · 3m 12s");
	});

	it("leaves the retry time out of a block, like every hint of a waiting state", () => {
		const waiting = withView({ waiting: "provider", retryIn: "12s" });
		assert.equal(
			linesOf([waiting, MIGRATING], 120)[0],
			" Workflow 修复 checkout 失败的测试 · waiting for provider · 3m 12s · phases 3/5 · ↑1.2M ↓86k · $0.42 · asks 11/14",
		);
	});

	it("keeps what a run waits for at the narrowest widths, giving up the word first", () => {
		const waiting = withView({ name: "补充 API 文档", waiting: "answer", startedAt: NOW - 48_000, elapsedMs: 48_000 });
		assert.equal(linesOf([waiting], 80)[0], " Workflow 补充 API 文档 · waiting for your answer · reply in chat · 48s");
		// At 40 columns the word, the hint, and the elapsed time are gone; what the run waits for is not.
		assert.equal(linesOf([waiting], 40)[0], " 补充 AP… · waiting for your answer");
	});

	it("keeps what a run waits for where even the shortest name leaves it no room, cut rather than gone", () => {
		const waiting = withView({ name: "补充 API 文档", waiting: "answer", startedAt: NOW - 48_000, elapsedMs: 48_000 });
		// At 34 columns the waiting state still shows, cut where the line ends.
		assert.equal(linesOf([waiting], 34)[0], " 补充 AP… · waiting for your answ…");
		assert.equal(linesOf([waiting], 22)[0], " 补充 AP… · waiting f…");
		// The narrowest line still tells a waiting run from one that works.
		const narrow = linesOf([waiting], 20)[0] ?? "";
		assert.ok(narrow.includes("waiting"), narrow);
		assert.equal(visibleWidth(narrow), 20);
	});

	it("shows the asks of a run from its first one on, done or not", () => {
		const fresh = run({ summary: { ...SUMMARY, asks: { done: 0, total: 4 } } });
		assert.equal(firstLine(fresh), " Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 0/4 · round 2");
	});

	it("keeps the hint while the name can give up columns for it, and drops it before the name reaches its floor", () => {
		const waiting = withView({ name: "补充 API 文档", waiting: "answer", startedAt: NOW - 48_000, elapsedMs: 48_000 });
		// At 66 columns the hint fits beside a name cut to its floor of eight columns.
		assert.equal(firstLine(waiting, 66), " Workflow 补充 AP… · waiting for your answer · reply in chat · 48s");
		// At 65 it would fit only beside a shorter name, so it goes and the name keeps its columns.
		assert.equal(firstLine(waiting, 65), " Workflow 补充 API 文档 · waiting for your answer · 48s");
	});

	it("keeps the word for a run without a name, which is all the run has to say", () => {
		assert.equal(firstLine(withView({ name: "" })), " Workflow · 3m 12s · phases 3/5 · asks 11/14 · round 2");
		assert.equal(firstLine(withView({ name: "" }), 22), " Workflow · phases 3/5");
		assert.equal(firstLine(withView({ name: "" }), 20), " Workflow");
	});

	it("clips a long name at its end and never below eight columns", () => {
		const LONG_NAME = "调研每一个改动文件并确认调用方的行为是否仍然正确";
		const long = withView({ name: LONG_NAME });
		assert.equal(firstLine(long), ` Workflow ${LONG_NAME} · 3m 12s · phases 3/5 · asks 11/14 · round 2`);
		assert.equal(firstLine(long, 60), " Workflow 调研每一个改动文件并确认调用方的行为是否… · 3m 12s");
		assert.equal(firstLine(long, 40), " Workflow 调研每一个改动文件并… · 3m 12s");
		// Below 40 columns `phases d/t` comes first, and the word gives way to keep it beside the name.
		assert.equal(firstLine(long, 20), " 调研每…");
	});

	it("keeps an emoji in a name whole, where the name is clipped and where it is not", () => {
		const wrench = withView({ name: "🔧 修复 checkout 失败的测试用例" });
		assert.equal(firstLine(wrench), " Workflow 🔧 修复 checkout 失败的测试用例 · 3m 12s · phases 3/5 · asks 11/14 · round 2");
		assert.equal(firstLine(wrench, 40), " Workflow 🔧 修复 checkout 失… · 3m 12s");
		assert.equal(firstLine(wrench, 20), " 🔧 修复…");
		const emojiPhases = run({ phases: [{ ...PHASES[3], name: "🔧 修复剩余失败" }, PHASES[4]] });
		assert.equal(linesOf([emojiPhases], 60)[1], " ◉ 🔧 修复剩余失败 ↺ → ○ 汇总并产出最终报告");
	});

	it("opens with the word of the run's kind, in the token of an action, and no glyph", () => {
		const word = (runView: Partial<RunView>): string => marked([withView(runView)], 0)[1] ?? "";
		assert.equal(word({}), "accent:Workflow");
		assert.equal(word({ source: { kind: "delegate", label: "/runs/effective.ts" } }), "accent:Delegation");
		// What a run does now is spelled out after the word, never in a glyph where the word stands.
		const glyphs = marked([withView({ waiting: "answer" })], 0)
			.slice(0, 3)
			.join("");
		assert.equal(glyphs, "text: accent:Workflowtext: ");
	});

	it("says round N only while a phase repeats", () => {
		const once = run({ phases: PHASES.map((entry) => (entry.index === 3 ? { ...entry, rounds: 1 } : entry)) });
		assert.equal(firstLine(once), " Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 11/14");
	});

	it("chooses the rung of the graph for the columns left of the padding, never a line cut at the edge", () => {
		assert.equal(
			linesOf([run()], 110)[1],
			" ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告",
		);
		// The full names take 109 columns, one more than the graph has at 109.
		assert.equal(
			linesOf([run()], 109)[1],
			" ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the … → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终…",
		);
	});

	it("omits phases when the run has none, and draws no graph row", () => {
		const bare = run({ phases: [], summary: { ...SUMMARY, phasesFinished: 0, phasesTotal: 0, asks: { done: 0, total: 0 } } });
		const lines = linesOf([bare], 120);
		assert.deepEqual(lines.slice(0, 2), [
			" Workflow 修复 checkout 失败的测试 · 3m 12s",
			" ◉ fixer · bash npm test -- coupon · 1m 04s   ◉ reviewer · read src/checkout.ts · 42s   +2: writer, scout",
		]);
		assertFlush(lines[2], " ↑1.2M ↓86k · $0.42 of $2.00", "/workflow", 120);
		assert.equal(lines.length, 3);
		assert.equal(linesOf([bare], 60).length, 2);
	});

	it("draws one phase on its own, and folds thirty", () => {
		const one = run({ phases: [phase("收尾", 0, "active", { successors: [] })], summary: { ...SUMMARY, phasesTotal: 1 } });
		assert.equal(linesOf([one], 120)[1], " ◉ 收尾");
		const thirty = run({ phases: THIRTY, summary: { ...SUMMARY, phasesFinished: 27, phasesTotal: 30 } });
		assert.equal(linesOf([thirty], 60)[1], " ✓27 → ◉ 收尾 → ○2");
		assert.equal(linesOf([thirty], 39).length, 2);
	});
});

describe("the now-line of a run", () => {
	it("lists the live steps oldest first, and folds what does not fit into a tail of names", () => {
		assert.equal(
			nowLine(run()),
			" ◉ fixer · bash npm test -- coupon · 1m 04s   ◉ reviewer · read src/checkout.ts · 42s   +2: writer, scout",
		);
	});

	it("puts a pending question first, in place of the step that asks it", () => {
		const asking = run({
			questions: [
				{
					id: "q-8f2c1a",
					agent: "fixer",
					question: "Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
					evidence: "",
					askedAt: NOW - 62_000,
				},
			],
			steps: [{ ...STEPS[0], state: "waiting-answer", activity: "workflow_ask" }, ...STEPS.slice(1)],
		});
		const line = nowLine(asking);
		assert.ok(
			line.startsWith(" ? fixer asks: Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?"),
			line,
		);
		assert.ok(line.endsWith("   +3 more"), line);
		assert.equal(line.includes("◉ fixer"), false);
	});

	it("shows a waiting hole like a question", () => {
		const hole: HoleView = {
			id: "hole#3d9a1b7c",
			name: "pickFixStrategy",
			type: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
			prompt: "Decide which failing test to fix next and fix it.",
			line: 27,
			bindings: [],
		};
		// The hole takes so much of the line that no step fits beside it, not even without its elapsed time.
		assert.equal(
			nowLine(run({ holes: [hole] })),
			" + hole pickFixStrategy: Decide which failing test to fix next and fix it.   +4 more",
		);
		// A shorter hole leaves room for a step, and for the names of the rest.
		assert.equal(
			nowLine(run({ holes: [{ ...hole, prompt: "Which test first?" }] })),
			" + hole pickFixStrategy: Which test first?   ◉ fixer · bash npm test -- coupon · 1m 04s   +3: reviewer, writer, scout",
		);
	});

	it("shows a step the provider sent away as …, and a paused ask as ║ agent · paused · elapsed", () => {
		const waiting = run({
			steps: [
				STEPS[0],
				{ ...STEPS[1], state: "waiting-provider", activity: undefined },
				{ ...STEPS[2], state: "paused" },
				STEPS[3],
			],
		});
		assert.equal(
			nowLine(waiting),
			" ◉ fixer · bash npm test -- coupon   … reviewer · waiting for provider · 42s   ║ writer · paused · 31s   +1 more",
		);
	});

	it("keeps the elapsed time a paused step had when it was held", () => {
		const held: StepView = { ...STEPS[1], state: "paused", startedAt: NOW - 60_000, endedAt: NOW - 12_000 };
		assert.equal(nowLine(run({ steps: [held] })), " ║ reviewer · paused · 48s");
	});

	it("falls back to the newest log line, else the queue, else between phases", () => {
		const queued = STEPS[4];
		assert.equal(nowLine(run({ steps: [] })), " last writer: session reused from ask #7");
		assert.equal(nowLine(run({ steps: [], logs: [] })), " between phases");
		assert.equal(nowLine(run({ steps: [queued], logs: [] })), " 1 queued · waiting for a slot");
		assert.equal(nowLine(run({ steps: [queued, { ...queued, id: 19 }], logs: [] })), " 2 queued · waiting for a slot");
		// A log line is more telling than the queue.
		assert.equal(nowLine(run({ steps: [queued] })), " last writer: session reused from ask #7");
	});

	it("cuts a long log line, and keeps the steps in their order: one that does not fit is never passed over", () => {
		const long = run({ steps: [], logs: [{ at: NOW - 5_000, phase: 3, message: "x".repeat(150) }] });
		assert.equal(nowLine(long), ` last ${"x".repeat(99)}…`);
		// The first step fills most of the line, the second does not fit, and the third is short enough to.
		const steps = [
			step(1, "a-very-long-agent-name", 70_000, "run the whole suite with coverage and report"),
			step(2, "another-long-agent-name", 50_000, "compile everything"),
			step(3, "bob", 10_000, "x"),
		];
		const line = nowLine(run({ steps }), 100);
		assert.ok(line.endsWith("   +2 more"), line);
		assert.equal(line.includes("bob"), false);
	});

	it("folds a step into the tail when it is one column too wide for the line, and writes it whole with one column more", () => {
		// Two steps of exactly 30 and 40 columns: three apart they need 73 columns, one more than the 72 the line has at 73.
		const first = step(1, "a".repeat(6), 5_000, "b".repeat(14));
		const second = step(2, "c".repeat(10), 5_000, "d".repeat(20));
		const besideAnother = (width: number): string =>
			linesOf([run({ steps: [first, second] }), plainRun("other", 1_000)], width)[2] ?? "";
		assert.equal(
			besideAnother(74),
			` ◉ ${"a".repeat(6)} · ${"b".repeat(14)} · 5s   ◉ ${"c".repeat(10)} · ${"d".repeat(20)} · 5s`,
		);
		assert.equal(besideAnother(73), ` ◉ ${"a".repeat(6)} · ${"b".repeat(14)} · 5s   +1: ${"c".repeat(10)}`);
	});

	it("names a step without a subagent by its kind, and uses its label while nothing runs in it", () => {
		const command: StepView = { id: 9, kind: "run", phase: 2, label: "npm test", state: "running", startedAt: NOW - 5_000 };
		assert.equal(nowLine(run({ steps: [command] })), " ◉ run · npm test · 5s");
		const reading: StepView = {
			id: 2,
			kind: "ask",
			phase: 0,
			agent: "scout",
			label: "调研 src/checkout.ts 的改动",
			state: "running",
			startedAt: NOW - 58_000,
		};
		assert.equal(nowLine(run({ steps: [reading] })), " ◉ scout · 调研 src/checkout.ts 的改动 · 58s");
	});

	it("leaves out the elapsed time of a step that has just started", () => {
		assert.equal(nowLine(run({ steps: [{ ...STEPS[0], startedAt: NOW - 400 }] })), " ◉ fixer · bash npm test -- coupon");
	});
});

describe("layoutPanel with several runs", () => {
	it("gives every run a block of a header, the graph, and a now-line, and closes with one totals line", () => {
		const { lines, omitted } = layout(THREE, 120);
		assert.deepEqual(omitted, []);
		assert.deepEqual(lines.slice(0, 9), [
			" Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · ↑1.2M ↓86k · $0.42 · asks 11/14 · round 2",
			" ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告",
			" ◉ fixer · bash npm test -- coupon · 1m 04s   ◉ reviewer · read src/checkout.ts · 42s   +2: writer, scout",
			" Workflow 补充 API 文档 · waiting for your answer · 48s · phases 1/3 · ↑9.1k ↓1.2k · $0.03 · asks 1/6",
			" ✓ 读现有文档 → ◉ 更新 README 与 docs/ → ○ 校对链接",
			" ? docs-writer asks: README 里的重试次数要改成 5 吗，还是等配置迁移完成？",
			" Workflow 迁移配置到新格式 · 1m 03s · phases 1/3 · ↑40k ↓5.0k · $0.11 · asks 5/14",
			" ✓ 导出旧配置 → ◉ 迁移配置到新格式 ↺ → ○ 校验结果",
			" ◉ migrator · edit config/schema.json · 31s   ║ validator · paused · 12s",
		]);
		assertFlush(lines[9], " 3 running · ↑1.3M ↓92k · $0.56", "/workflow", 120);
		assert.equal(lines.length, 10);
	});

	it("keeps the blocks in the order in which the runs started", () => {
		const reversed = linesOf([MIGRATING, ASKING, run()], 120);
		assert.equal(reversed[0], " Workflow 迁移配置到新格式 · 1m 03s · phases 1/3 · ↑40k ↓5.0k · $0.11 · asks 5/14");
		assert.equal(
			reversed[3],
			" Workflow 补充 API 文档 · waiting for your answer · 48s · phases 1/3 · ↑9.1k ↓1.2k · $0.03 · asks 1/6",
		);
		assert.equal(
			reversed[6],
			" Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · ↑1.2M ↓86k · $0.42 · asks 11/14 · round 2",
		);
	});

	it("drops the elapsed time of the first step before it folds the steps that fit beside it", () => {
		assert.equal(linesOf(THREE, 90)[2], " ◉ fixer · bash npm test -- coupon   ◉ reviewer · read src/checkout.ts · 42s   +2 more");
	});

	it("takes the segments of a block header in order as they fit: the usage from 96, the cost from 80", () => {
		assert.equal(
			linesOf(THREE, 120)[0],
			" Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · ↑1.2M ↓86k · $0.42 · asks 11/14 · round 2",
		);
		assert.equal(
			linesOf(THREE, 95)[0],
			" Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · $0.42 · asks 11/14 · round 2",
		);
		assert.equal(linesOf(THREE, 79)[0], " Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 11/14 · round 2");
		assert.equal(linesOf(THREE, 60)[0], " Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5");
		// A block never carries the hint of a waiting state.
		assert.equal(linesOf(THREE, 60)[3], " Workflow 补充 API 文档 · waiting for your answer · 48s");
	});

	it("follows the tiers of the single run in the totals line and in the blocks", () => {
		assertFlush(linesOf(THREE, 120)[9], " 3 running · ↑1.3M ↓92k · $0.56", "/workflow", 120);
		assertFlush(linesOf(THREE, 79)[9], " 3 running · $0.56", "/workflow", 79);
		assert.equal(linesOf(THREE, 79)[8], " ◉ migrator · edit config/schema.json · 31s   ║ validator · paused · 12s");
		// Below 40 columns the graph goes and every block is two lines.
		const narrow = linesOf(THREE, 39);
		assert.equal(narrow.length, 7);
		assert.equal(narrow[0], " 修复 checkout … · phases 3/5 · 3m 12s");
		assert.equal(narrow[3], " ? docs-writer asks: README 里的重试次…");
		assertFlush(narrow[6], " 3 running · $0.56", "/workflow", 39);
	});

	it("keeps /workflow at the end of a narrow totals line, and drops it where nothing fits beside it", () => {
		const two = [plainRun("one", 2_000), plainRun("held", 1_000, { status: "paused" })];
		// The totals are cut, the hint stays whole at the last column, and two columns stay between them.
		assert.equal(linesOf(two, 30).at(-1), " 1 running · 1 pau…  /workflow");
		assert.equal(linesOf(two, 36).at(-1), " 1 running · 1 paused · …  /workflow");
		// With fewer than eight columns left for the totals the hint goes, and the totals take the line.
		assert.equal(linesOf(two, 15).at(-1), " 1 running · 1…");
	});

	it("renders no line wider than the width at every width from 1 to 120", () => {
		const emoji = plainRun("🔧 带 emoji 的运行名称", 5_000);
		for (const runs of [[run()], THREE, [emoji], [plainRun("one", 2_000), plainRun("two", 1_000), plainRun("three", 3_000)]]) {
			for (let width = 1; width <= 120; width += 1) {
				for (const line of linesOf(runs, width)) {
					assert.ok(visibleWidth(line) <= width, `${width} columns: ${line}`);
				}
			}
		}
	});

	it("counts the runs that are going and the ones a pause holds", () => {
		const paused = plainRun("held", 1_000, { status: "paused" });
		const { lines } = layout([plainRun("one", 2_000), paused], 120);
		assertFlush(lines[6], " 1 running · 1 paused · ↑0 ↓0 · $0.84", "/workflow", 120);
		const costOnly = layout([plainRun("one", 2_000), paused], 79).lines;
		assertFlush(costOnly[6], " 1 running · 1 paused · $0.84", "/workflow", 79);
	});

	it("renders no line wider than the width at 120, 80, and 60 columns", () => {
		for (const runs of [[run()], THREE, [plainRun("🔧 带 emoji 的运行", 5_000)], [run({ phases: THIRTY })]]) {
			for (const width of [120, 80, 60]) {
				for (const line of linesOf(runs, width)) {
					assert.ok(visibleWidth(line) <= width, `${width} columns: ${line}`);
				}
			}
		}
	});
});

describe("layoutPanel with more runs than fit", () => {
	it("keeps whole blocks and says on the first line how many runs are left out", () => {
		const { lines, omitted } = layout(MANY(4), 120, 20);
		// A third of 20 rows is 6 lines, so the panel takes the minimum of 10: the first line, two blocks, and the totals.
		assert.equal(lines.length, 8);
		assert.equal(lines[0], " +2 more runs · /workflow");
		assert.deepEqual(blockNames(lines), ["run 1", "run 2"]);
		assert.equal(lines[1], " Workflow run 1 · 1m 40s · phases 0/1 · ↑0 ↓0 · $0.42");
		assertFlush(lines[7], " 4 running · ↑0 ↓0 · $1.68", "/workflow", 120);
		// The totals sum every active run, the ones left out included.
		assert.deepEqual(
			omitted.map((entry) => entry.summary.run.name),
			["run 3", "run 4"],
		);
	});

	it("bounds its height to a third of the rows, at least 10 lines and at most 25", () => {
		// 75 rows give 25 lines: all eight blocks fit, with the default of eight active runs.
		const at75 = layout(MANY(8), 120, 75);
		assert.equal(at75.lines.length, 25);
		assert.deepEqual(at75.omitted, []);
		// One row less drops a whole block and adds the first line.
		const at74 = layout(MANY(8), 120, 74);
		assert.equal(at74.lines.length, 23);
		assert.equal(at74.lines[0], " +1 more run · /workflow");
		assert.deepEqual(
			at74.omitted.map((entry) => entry.summary.run.name),
			["run 8"],
		);
		// Up to three active runs always fit, whatever the terminal.
		for (const rows of [29, 12, 1, 0]) {
			const three = layout(MANY(3), 120, rows);
			assert.deepEqual(three.omitted, [], `${rows} rows`);
			assert.equal(three.lines.length, 10, `${rows} rows`);
		}
		// A tall terminal gives no more than 25 lines, and a broken height the minimum.
		const tall = layout(MANY(9), 120, 300);
		assert.equal(tall.lines.length, 23);
		assert.equal(tall.omitted.length, 2);
		for (const rows of [11, 3, Number.NaN]) {
			const four = layout(MANY(4), 120, rows);
			assert.equal(four.lines.length, 8, `${rows} rows`);
			assert.equal(four.omitted.length, 2, `${rows} rows`);
		}
	});

	it("keeps the runs that wait for the user first, then the most recently active, and leaves the blocks in the order they started", () => {
		// Five runs and room for two blocks: the two that wait for the user are kept, whatever their age.
		const five = [
			plainRun("busy", 5_000),
			plainRun("asking", 60_000, { waiting: "answer" }),
			plainRun("recent", 30_000),
			plainRun("holed", 90_000, { waiting: "hole" }),
			plainRun("held", 1_000, { status: "paused" }),
		];
		const kept = layout(five, 120, 20);
		assert.equal(kept.lines[0], " +3 more runs · /workflow");
		assert.deepEqual(blockNames(kept.lines), ["asking", "holed"]);
		assert.deepEqual(
			kept.omitted.map((entry) => entry.summary.run.name),
			["busy", "recent", "held"],
		);
		// With nobody waiting, the two most recently active are kept, still in the order they started.
		// (Three runs would always fit, so every case here has four.)
		const newest = layout(
			[plainRun("busy", 5_000), plainRun("old", 60_000), plainRun("recent", 30_000), plainRun("older", 90_000)],
			120,
			20,
		);
		assert.deepEqual(blockNames(newest.lines), ["busy", "recent"]);
		assert.deepEqual(
			newest.omitted.map((entry) => entry.summary.run.name),
			["old", "older"],
		);
		// A run that was busy later outranks one that was busy earlier, the start order aside.
		const later = layout(
			[plainRun("first", 9_000), plainRun("second", 2_000), plainRun("third", 5_000), plainRun("fourth", 8_000)],
			120,
			20,
		);
		assert.deepEqual(blockNames(later.lines), ["second", "third"]);
		assert.deepEqual(
			later.omitted.map((entry) => entry.summary.run.name),
			["first", "fourth"],
		);
		// Of runs equally busy the ones that started first are kept.
		const tie = layout(
			[plainRun("first", 1_000), plainRun("second", 1_000), plainRun("third", 1_000), plainRun("fourth", 1_000)],
			120,
			20,
		);
		assert.deepEqual(blockNames(tie.lines), ["first", "second"]);
		assert.deepEqual(
			tie.omitted.map((entry) => entry.summary.run.name),
			["third", "fourth"],
		);
	});

	it("leaves the blocks in the order the runs started, where that is not the order of their priority", () => {
		// The most recently active run stands third; its block still stands third.
		const four = [plainRun("recent", 30_000), plainRun("old", 60_000), plainRun("busy", 5_000), plainRun("older", 90_000)];
		const { lines } = layout(four, 120, 20);
		assert.deepEqual(blockNames(lines), ["recent", "busy"]);
	});

	it("does not keep a run that waits for the provider like one that waits for the user", () => {
		// Room for two blocks, and three runs that wait: the two that wait for the user are the ones kept.
		const four = [
			plainRun("provider", 5_000, { waiting: "provider" }),
			plainRun("asking", 60_000, { waiting: "answer" }),
			plainRun("holed", 90_000, { waiting: "hole" }),
			plainRun("old", 120_000),
		];
		const { lines } = layout(four, 120, 20);
		assert.deepEqual(blockNames(lines), ["asking", "holed"]);
	});

	it("leaves whole blocks out below 40 columns too, where a block is two lines", () => {
		const narrow = layout(MANY(6), 36, 12);
		assert.equal(narrow.lines.length, 10);
		assert.equal(narrow.lines[0], " +2 more runs · /workflow");
		assert.deepEqual(blockNames(narrow.lines, 2), ["run 1", "run 2", "run 3", "run 4"]);
		assert.equal(narrow.omitted.length, 2);
	});

	it("returns nothing for no runs", () => {
		assert.deepEqual(layout([], 120), { lines: [], omitted: [] });
	});
});

/** A theme that writes real escape codes, one color per token, so a width can be measured with them in. */
const ESCAPES: Painter = {
	fg: (token, value) => `\x1b[38;5;${TOKEN_NUMBERS[token]}m${value}\x1b[39m`,
	bold: (value) => `\x1b[1m${value}\x1b[22m`,
};

const TOKEN_NUMBERS: Record<Token, number> = {
	accent: 1,
	success: 2,
	error: 3,
	warning: 4,
	text: 5,
	muted: 6,
	dim: 7,
	toolTitle: 8,
	toolOutput: 9,
	border: 10,
	borderMuted: 11,
};

/** A source the test moves by hand: no clock, no terminal, no store. */
function handSource(initial: readonly PanelRun[]): {
	source: LivePanelSource;
	state: { runs: readonly PanelRun[]; now: number; rows: number; expanded: boolean; key: string };
} {
	const state = { runs: initial as readonly PanelRun[], now: NOW, rows: 40, expanded: false, key: "ctrl+o" };
	return {
		state,
		source: {
			runs: () => state.runs,
			now: () => state.now,
			rows: () => state.rows,
			expanded: () => state.expanded,
			key: () => state.key,
		},
	};
}

/** Every span of one line of the layout, as `token:text`, with a star for a bold span. */
function marked(runs: readonly PanelRun[], index: number, width = 120, expanded = false): string[] {
	const line = layoutPanel(runs, { width, rows: 40, now: NOW, expanded }).lines[index];
	return (line ?? []).map((piece) => `${piece.token}:${piece.text}${piece.bold ? "*" : ""}`);
}

describe("LivePanel", () => {
	it("renders at 120, 80, and 60 columns, and no line is wider than the width", () => {
		for (const runs of [[run()], THREE]) {
			const panel = new LivePanel(ESCAPES, handSource(runs).source);
			for (const width of [120, 80, 60]) {
				const painted = panel.render(width);
				assert.deepEqual(
					painted.map((line) => stripTerminalSequences(line)),
					linesOf(runs, width),
					`${width} columns`,
				);
				for (const line of painted) {
					assert.ok(visibleWidth(line) <= width, `${width} columns: ${JSON.stringify(line)}`);
					assert.equal(line.includes("\n"), false);
				}
			}
		}
	});

	it("names the tokens of the document for every piece of the panel", () => {
		assert.deepEqual(marked([run()], 0).slice(0, 6), [
			"text: ",
			"accent:Workflow",
			"text: ",
			"text:修复 checkout 失败的测试*",
			"dim: · ",
			"text:3m 12s",
		]);
		assert.deepEqual(marked([run()], 1).slice(0, 5), ["text: ", "success:✓", "text: ", "muted:调研每个改动文件", "dim: → "]);
		assert.deepEqual(marked([run()], 2).slice(0, 8), [
			"text: ",
			"accent:◉",
			"text: ",
			"text:fixer",
			"dim: · ",
			"muted:bash npm test -- coupon",
			"dim: · ",
			"dim:1m 04s",
		]);
		assert.deepEqual(marked([run()], 2).slice(-2), ["text:   ", "muted:+2: writer, scout"]);
		const totals = marked([run()], 3);
		assert.deepEqual(totals.slice(0, 6), [
			"text: ",
			"muted:commands 3/3",
			"dim: · ",
			"muted:↑1.2M ↓86k",
			"dim: · ",
			"muted:$0.42 of $2.00",
		]);
		// The hint ends at the last column of 120, after what is left of the line.
		assert.deepEqual(totals.slice(-4), [`text:${" ".repeat(52)}`, "dim:ctrl+o expand", "dim: · ", "dim:/workflow"]);

		// Alone the run says where to answer; in a block among others it does not.
		assert.deepEqual(marked([ASKING], 0).slice(0, 10), [
			"text: ",
			"accent:Workflow",
			"text: ",
			"text:补充 API 文档*",
			"dim: · ",
			"warning:waiting for your answer",
			"dim: · ",
			"dim:reply in chat",
			"dim: · ",
			"text:48s",
		]);
		assert.deepEqual(marked([ASKING, MIGRATING], 0).slice(4, 6), ["dim: · ", "warning:waiting for your answer"]);
		assert.equal(
			marked([ASKING, MIGRATING], 0).some((piece) => piece.includes("reply in chat")),
			false,
		);
		assert.deepEqual(marked([ASKING], 2), [
			"text: ",
			"warning:?",
			"text: ",
			"text:docs-writer",
			"muted: asks: ",
			"text:README 里的重试次数要改成 5 吗，还是等配置迁移完成？",
		]);
		// The padding and the running ask take eight spans; the paused one follows them.
		assert.deepEqual(marked([MIGRATING], 2).slice(8), [
			"text:   ",
			"accent:║",
			"text: ",
			"text:validator",
			"dim: · ",
			"accent:paused",
			"dim: · ",
			"dim:12s",
		]);
		assert.deepEqual(marked([ASKING, MIGRATING], 6).slice(-1), ["dim:/workflow"]);
	});

	it("names the tokens of the waiting step, the tails, the more line, and a pause", () => {
		const provider = run({ steps: [{ ...STEPS[1], state: "waiting-provider", activity: undefined }] });
		const marks = marked([provider], 2);
		assert.deepEqual(marks.slice(marks.indexOf("warning:…"), marks.indexOf("warning:…") + 3), [
			"warning:…",
			"text: ",
			"text:reviewer",
		]);
		assert.ok(marked([run()], 2, 80).includes("muted:+3 more"));
		assert.ok(marked([run()], 2).includes("muted:+2: writer, scout"));
		const leftOut = layoutPanel(MANY(4), { width: 120, rows: 20, now: NOW }).lines[0] ?? [];
		assert.deepEqual(
			leftOut.map((piece) => `${piece.token}:${piece.text}`),
			["text: ", "muted:+2 more runs", "dim: · ", "dim:/workflow"],
		);
		assert.deepEqual(marked([withView({ status: "paused" })], 0).slice(4, 6), ["dim: · ", "accent:paused"]);
	});

	it("paints its lines with the escape codes of the theme it was given", () => {
		const panel = new LivePanel(ESCAPES, handSource([run()]).source);
		const painted = panel.render(120);
		assert.ok(
			painted[0]?.startsWith(
				"\x1b[38;5;5m \x1b[39m\x1b[38;5;1mWorkflow\x1b[39m\x1b[38;5;5m \x1b[39m\x1b[1m\x1b[38;5;5m修复 checkout 失败的测试\x1b[39m\x1b[22m\x1b[38;5;7m · \x1b[39m\x1b[38;5;5m3m 12s\x1b[39m",
			),
			JSON.stringify(painted[0]),
		);
		assert.ok(painted[3]?.endsWith("\x1b[38;5;7m/workflow\x1b[39m"), JSON.stringify(painted[3]));
	});

	it("keeps its lines for one frame and paints again when the frame, the width, the rows, or the runs change", () => {
		const { source, state } = handSource([run()]);
		const panel = new LivePanel(ESCAPES, source);
		const first = panel.render(120);
		assert.strictEqual(panel.render(120), first);
		// The next frame of the pulse moves the glyphs of the live steps, and nothing else yet.
		state.now = NOW + PULSE_MS;
		const pulsed = panel.render(120);
		assert.notStrictEqual(pulsed, first);
		assert.ok(stripTerminalSequences(pulsed[2] ?? "").includes("◍"), JSON.stringify(pulsed[2]));
		// The title of the run is the same line in every frame: only the steps below it move.
		assert.equal(stripTerminalSequences(pulsed[0] ?? ""), stripTerminalSequences(first[0] ?? ""));
		assert.equal(stripTerminalSequences(pulsed[1] ?? ""), stripTerminalSequences(first[1] ?? ""));
		// The next second the steps are a second older. The elapsed time of the run is part of its view.
		state.now = NOW + 1000;
		const second = panel.render(120);
		assert.notStrictEqual(second, pulsed);
		assert.ok(stripTerminalSequences(second[2] ?? "").includes("1m 05s"), JSON.stringify(second[2]));
		assert.ok(stripTerminalSequences(second[0] ?? "").includes("3m 12s · phases 3/5"), JSON.stringify(second[0]));
		// A new array of runs is a new revision, whatever it holds.
		state.runs = [withView({ elapsedMs: 193_000 })];
		const third = panel.render(120);
		assert.notStrictEqual(third, second);
		assert.ok(stripTerminalSequences(third[0] ?? "").includes("3m 13s"), JSON.stringify(third[0]));
		assert.notStrictEqual(panel.render(80), third);
		// Back at the first width the frame of that width is not the one painted for the other rows.
		const tall = panel.render(120);
		assert.strictEqual(panel.render(120), tall);
		state.rows = 20;
		assert.notStrictEqual(panel.render(120), tall);
		const short = panel.render(120);
		panel.invalidate();
		assert.notStrictEqual(panel.render(120), short);
		assert.strictEqual(panel.render(120), panel.render(120));
		// The form of the panel is part of the frame: the same runs in the other form are painted again.
		const glance = panel.render(120);
		state.expanded = true;
		const opened = panel.render(120);
		assert.notStrictEqual(opened, glance);
		assert.ok(stripTerminalSequences(opened.join("\n")).includes("ctrl+o fold"));
		state.expanded = false;
		assert.deepEqual(panel.render(120), glance);
	});

	it("paints again when the key the size names changes, and hands the form and the key of its source through the factory", () => {
		const { source, state } = handSource([run()]);
		const panel = new LivePanel(ESCAPES, source);
		const first = panel.render(120);
		assert.ok(stripTerminalSequences(first[3] ?? "").endsWith("ctrl+o expand · /workflow"), first[3]);
		// The key the panel names is part of the frame: a rebound key paints the line again.
		state.key = "ctrl+t";
		const rebound = panel.render(120);
		assert.notStrictEqual(rebound, first);
		assert.ok(stripTerminalSequences(rebound[3] ?? "").endsWith("ctrl+t expand · /workflow"), rebound[3]);

		// The factory hands the form and the key of the source to the panel it makes.
		const tui = { terminal: { rows: 40 } } as unknown as TUI;
		const opened = livePanelFactory({ ...source, expanded: () => true, key: () => "ctrl+t" })(tui, piDarkTheme()).render(120);
		const openedLines = opened.map((line) => stripTerminalSequences(line));
		assert.equal(openedLines.length, 10, JSON.stringify(openedLines));
		assert.ok(openedLines.at(-1)?.endsWith("ctrl+t fold · /workflow"), JSON.stringify(openedLines.at(-1)));
		// A source without a form of its own is the glance, whatever the panel of another source was.
		const glance = livePanelFactory({ runs: source.runs, now: source.now, rows: source.rows })(tui, piDarkTheme()).render(120);
		assert.equal(glance.length, 4);
		assert.ok(stripTerminalSequences(glance[3] ?? "").endsWith("ctrl+o expand · /workflow"));
	});

	it("takes no key", () => {
		const panel = new LivePanel(ESCAPES, handSource([run()]).source);
		assert.equal("handleInput" in panel, false);
	});

	it("bounds its height by the rows it reads", () => {
		const { source, state } = handSource(MANY(4));
		state.rows = 20;
		const painted = new LivePanel(ESCAPES, source).render(120);
		assert.equal(stripTerminalSequences(painted[0] ?? ""), " +2 more runs · /workflow");
		assert.equal(painted.length, 8);
		state.rows = 75;
		assert.equal(new LivePanel(ESCAPES, source).render(120).length, 13);
	});

	it("bounds its height by the rows it reads, on either side of where a block stops fitting", () => {
		// 33 rows give 11 lines, room for three blocks and the first line; 32 rows give 10, room for two.
		const at33 = new LivePanel(ESCAPES, { runs: () => MANY(4), now: () => NOW, rows: () => 33 }).render(120);
		const at32 = new LivePanel(ESCAPES, { runs: () => MANY(4), now: () => NOW, rows: () => 32 }).render(120);
		assert.equal(at33.length, 11);
		assert.equal(stripTerminalSequences(at33[0] ?? ""), " +1 more run · /workflow");
		assert.equal(at32.length, 8);
	});

	it("reads the rows from the terminal of pi through the factory, and paints with the theme of pi itself", () => {
		const theme = piDarkTheme();
		// Every token paints a truecolor foreground around the text and nothing else.
		const code = "\x1b";
		for (const token of Object.keys(TOKEN_NUMBERS) as Token[]) {
			const paintedToken = theme.fg(token, "x");
			assert.equal(stripTerminalSequences(paintedToken), "x", token);
			assert.ok(
				paintedToken.startsWith(`${code}[38;2;`) && paintedToken.endsWith(`${code}[39m`),
				`${token}: ${JSON.stringify(paintedToken)}`,
			);
		}
		// The source carries no rows: the factory takes them from the terminal it is handed.
		const { source } = handSource(MANY(4));
		const tui = { terminal: { rows: 20 } } as unknown as TUI;
		const at20 = livePanelFactory(source)(tui, theme).render(120);
		assert.equal(at20.length, 8);
		assert.equal(stripTerminalSequences(at20[0] ?? ""), " +2 more runs · /workflow");
		const at33 = livePanelFactory(source)({ terminal: { rows: 33 } } as unknown as TUI, theme).render(120);
		assert.equal(at33.length, 11);
		assert.equal(stripTerminalSequences(at33[0] ?? ""), " +1 more run · /workflow");

		const painted = new LivePanel(theme, handSource(THREE).source).render(120);
		assert.deepEqual(
			painted.map((line) => stripTerminalSequences(line)),
			linesOf(THREE, 120),
		);
		for (const line of painted) {
			assert.ok(visibleWidth(line) <= 120, JSON.stringify(line));
		}
	});
});

/** The dark theme of pi, read from the package: the theme a factory is really handed. */
function piDarkTheme(): Theme {
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const json = JSON.parse(readFileSync(join(dirname(entry), "modes/interactive/theme/dark.json"), "utf8")) as {
		vars: Record<string, string>;
		colors: Record<string, string>;
	};
	const colors = Object.fromEntries(Object.entries(json.colors).map(([token, value]) => [token, json.vars[value] ?? value]));
	// The colors of the file hold the foreground and the background tokens alike; the theme sorts them by slot.
	const typed = colors as ConstructorParameters<typeof Theme>[0];
	return new Theme(typed, colors as ConstructorParameters<typeof Theme>[1], "truecolor", { name: "dark" });
}
