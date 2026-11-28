import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type KeyId,
	stripTerminalSequences,
	type TuiMouseEvent,
	type TuiMouseEventType,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { KeySource, TuiSource } from "../tui/confirm.ts";
import { type Painter, type Span, spanText, type Token } from "../tui/format.ts";
import {
	flattenItem,
	layoutDetail,
	layoutList,
	listOrder,
	type MonitorAction,
	type MonitorSection,
	type MonitorSnapshot,
	type MonitorSource,
	type MonitorState,
	MonitorView,
	monitorFactory,
	monitorState,
	orderedSteps,
	SECTIONS,
} from "../tui/monitor.ts";
import type { PhaseView, RunStatus, RunSummary, RunView, StepState, StepView } from "../tui/view.ts";

/** The moment every layout is made for. */
const NOW = Date.UTC(2026, 10, 24, 3, 0, 0);

/** A time of the fixture as the clock of the test reads it, so a log line reads the same in every time zone. */
const at = (hour: number, minute: number, second: number): number => new Date(2026, 10, 24, hour, minute, second).getTime();

/** The draft of the fixture, as the display mockups print it. */
const DRAFT = "~/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/fix-checkout-7f3a.workflow.ts";

const IDS = {
	checkout: "wf-4c1a9b7e2d30",
	docs: "wf-9b0d2f7a41cc",
	migrating: "wf-2e7c4d1a90bb",
	review: "wf-7f3e2a1c9d04",
	login: "wf-5d8a1b3c7e02",
	cleanup: "wf-3c9e7b2d5a01",
	old: "wf-1a2b3c4d5e0f",
};

function phase(
	index: number,
	name: string,
	state: PhaseView["state"],
	asks: [number, number],
	commands: [number, number],
	extra: Partial<PhaseView> = {},
): PhaseView {
	return {
		index,
		name,
		state,
		asks: { done: asks[0], total: asks[1] },
		commands: { done: commands[0], total: commands[1] },
		failed: 0,
		rounds: 1,
		successors: index === 4 ? [] : [index + 1],
		...extra,
	};
}

/** The five phases of the fixture: the fourth loops back to the third. */
const PHASES: PhaseView[] = [
	phase(0, "调研每个改动文件", "done", [6, 6], [1, 1]),
	phase(1, "实现修复", "done", [3, 3], [1, 1]),
	phase(2, "Check that the tests still pass", "done", [0, 0], [1, 1], { rounds: 3 }),
	phase(3, "修复剩余失败", "active", [2, 4], [0, 0], { failed: 1, rounds: 2, successors: [2, 4] }),
	phase(4, "汇总并产出最终报告", "pending", [0, 1], [0, 0], { rounds: 0 }),
];

/** One run as a row of the list reads it. `startedAgo` puts its start in epoch ms; `elapsed` is how long it has been going. */
function summary(
	id: string,
	name: string,
	status: RunStatus,
	startedAgo: number,
	numbers: { phases: [number, number]; asks: [number, number]; elapsed: number; cost: number },
	extra: Partial<RunView> = {},
): RunSummary {
	return {
		run: {
			id,
			name,
			status,
			startedAt: NOW - startedAgo,
			elapsedMs: numbers.elapsed,
			model: "glm-5.3",
			maxConcurrency: 8,
			source: { kind: "script", label: DRAFT },
			waiting: "none",
			usage: { input: 0, output: 0, costUsd: numbers.cost },
			budgets: {
				timeout: { used: numbers.elapsed, limit: 1_800_000 },
				toolCalls: { used: 0, limit: undefined },
				cost: { used: numbers.cost, limit: 2 },
			},
			...extra,
		},
		phasesFinished: numbers.phases[0],
		phasesTotal: numbers.phases[1],
		asks: { done: numbers.asks[0], total: numbers.asks[1] },
	};
}

/** The seven runs of the mockup of the list, in no particular order: the list puts them in theirs. */
function runs(): RunSummary[] {
	return [
		summary(IDS.review, "Review each changed file", "completed", 200_000, {
			phases: [4, 4],
			asks: [9, 9],
			elapsed: 168_000,
			cost: 0.31,
		}),
		summary(
			IDS.checkout,
			"修复 checkout 失败的测试",
			"running",
			192_000,
			{ phases: [3, 5], asks: [11, 14], elapsed: 192_000, cost: 0.42 },
			{ usage: { input: 1_236_000, output: 86_200, costUsd: 0.42 } },
		),
		summary(IDS.login, "重构登录模块", "errored", 400_000, { phases: [1, 4], asks: [3, 9], elapsed: 100_000, cost: 0.12 }),
		summary(
			IDS.docs,
			"补充 API 文档",
			"running",
			100_000,
			{ phases: [1, 3], asks: [1, 6], elapsed: 48_000, cost: 0.03 },
			{ waiting: "answer" },
		),
		summary(IDS.old, "fix-checkout", "superseded", 700_000, { phases: [1, 5], asks: [2, 14], elapsed: 40_000, cost: 0.01 }),
		summary(IDS.migrating, "迁移配置到新格式", "running", 63_000, { phases: [2, 5], asks: [5, 14], elapsed: 63_000, cost: 0.11 }),
		summary(
			IDS.cleanup,
			"清理调试输出",
			"stopped",
			600_000,
			{ phases: [0, 3], asks: [0, 6], elapsed: 12_000, cost: 0 },
			{ stopReason: "user" },
		),
	];
}

function step(id: number, kind: StepView["kind"], state: StepState, extra: Partial<StepView> = {}): StepView {
	return { id, kind, phase: 3, label: `Task ${id}`, state, ...extra };
}

/** The run of every display mockup as its detail reads it. */
function snapshot(extra: Partial<MonitorSnapshot> = {}): MonitorSnapshot {
	const first = runs()[1];
	if (first === undefined) {
		throw new Error("The fixture has its run.");
	}
	return {
		...first,
		run: {
			...first.run,
			budgets: {
				timeout: { used: 192_000, limit: 1_800_000 },
				toolCalls: { used: 40, limit: undefined },
				cost: { used: 0.42, limit: 2 },
			},
		},
		phases: PHASES,
		steps: [
			step(15, "ask", "running", {
				agent: "fixer",
				label: "Make the coupon test pass without touching the retry path",
				startedAt: NOW - 64_000,
				activity: "bash npm test -- coupon",
				tokens: { input: 12_000, output: 3_100 },
			}),
			step(16, "ask", "running", {
				agent: "reviewer",
				label: "Review the retry path in src/checkout.ts",
				startedAt: NOW - 42_000,
				activity: "read src/checkout.ts",
				tokens: { input: 8_200, output: 900 },
			}),
			step(17, "ask", "running", {
				agent: "writer",
				label: "Draft the changelog entry for the coupon fix",
				startedAt: NOW - 31_000,
				activity: "edit docs/changelog.md",
				tokens: { input: 5_100, output: 1_600 },
			}),
			step(18, "ask", "running", {
				agent: "scout",
				label: "Find other tests that depend on the retry limit",
				startedAt: NOW - 18_000,
				activity: "grep 'retryCount <' src",
				tokens: { input: 4_800, output: 400 },
			}),
			step(19, "ask", "queued", { agent: "fixer", label: "Verify the retry path keeps the old 3-attempt limit" }),
			step(14, "ask", "failed", {
				agent: "fixer",
				startedAt: NOW - 24_000,
				endedAt: NOW - 12_000,
				error: "BudgetExceeded: 200 tool calls without a final answer",
				tokens: { input: 9_300, output: 2_200 },
			}),
			step(12, "run", "done", { phase: 2, label: "npm test", startedAt: NOW - 175_600, endedAt: NOW - 163_600 }),
			step(6, "ask", "done", {
				phase: 0,
				agent: "scout",
				label: "调研 src/checkout.ts 的改动",
				startedAt: NOW - 300_000,
				endedAt: NOW - 242_000,
				tokens: { input: 30_000, output: 4_100 },
			}),
		],
		agents: [
			{ name: "scout", asksDone: 6, state: "running", activity: "grep 'retryCount <' src" },
			{ name: "fixer", asksDone: 5, state: "running", activity: "bash npm test -- coupon" },
		],
		logs: [
			{ at: at(9, 55, 4), phase: 2, message: "npm test exited 1: 3 failing (coupon, retry, lock)" },
			{ at: at(9, 57, 12), phase: 3, message: "fixer: BudgetExceeded after 200 tool calls (ask #11)" },
			{ at: at(9, 58, 30), phase: 3, message: "writer: session reused from ask #7" },
			{ at: at(9, 59, 2), phase: 3, message: "round 2 of 修复剩余失败" },
		],
		reports: [
			{ at: at(9, 50, 0), phase: 0, tag: "risk", item: { file: "src/checkout.ts", line: 88 } },
			{ at: at(9, 51, 0), phase: 0, tag: "change", item: { file: "src/checkout.ts", line: 12, added: 12 } },
			{ at: at(9, 52, 0), phase: 0, tag: "risk", item: { file: "src/checkout.ts", line: 52, note: "retry path; lock" } },
		],
		artifacts: [
			{ id: "review-metrics", kind: "metrics", title: "Review metrics", primary: false },
			{ id: "final-report", kind: "markdown", title: "最终报告.md", path: "artifacts/final-report.md", primary: true },
		],
		questions: [
			{
				id: "q-8f2c1a",
				agent: "fixer",
				question: "Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
				evidence: "",
				askedAt: at(9, 58, 0),
			},
		],
		holes: [
			{
				id: "hole#3d9a1b7c",
				name: "pickFixStrategy",
				type: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
				prompt: "Decide which failing test to fix next and fix it.",
				line: 27,
				bindings: [{ name: "files", type: "string[]" }],
			},
		],
		presets: [],
		...extra,
	};
}

/** The messages of a subagent's session as a source hands them over, oldest first. */
const MESSAGES = [
	{ role: "user", text: "Make the coupon test pass without touching the retry path" },
	{ role: "assistant", text: "I'll read the test first." },
	{ role: "toolCall", text: "read src/checkout.test.ts" },
	{ role: "toolResult", text: "export const coupon = () => {\n  retry(3);\n};" },
];

/** A painter that writes no escape code, so a line of the layout reads as the text it shows. */
const PLAIN: Painter = { fg: (_token, value) => value, bold: (value) => value };

/** A painter that marks every token and every bold span, to see how a piece was drawn. */
const MARKED: Painter = { fg: (token, value) => `<${token}>${value}</>`, bold: (value) => `<b>${value}</b>` };

/** A theme that writes real escape codes, one color per token, so a width can be measured with them in. */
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
const ESCAPES: Painter = {
	fg: (token, value) => `\x1b[38;5;${TOKEN_NUMBERS[token]}m${value}\x1b[39m`,
	bold: (value) => `\x1b[1m${value}\x1b[22m`,
};

/** What a terminal sends for a key, written out by hand where pi parses it. */
const SENT: Record<string, string> = {
	up: "\x1b[A",
	down: "\x1b[B",
	left: "\x1b[D",
	right: "\x1b[C",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	enter: "\r",
	escape: "\x1b",
	"ctrl+c": "\x03",
};

/** The keys pi binds by default to the bindings the monitor matches. */
const DEFAULT_KEYS: Record<string, KeyId[]> = {
	"tui.select.up": ["up"],
	"tui.select.down": ["down"],
	"tui.select.pageUp": ["pageUp"],
	"tui.select.pageDown": ["pageDown"],
	"tui.select.confirm": ["enter"],
	"tui.select.cancel": ["escape", "ctrl+c"],
};

/** A keybinding manager written by hand: the keys a binding has, and a match when the terminal sent one of them. */
function fakeKeys(): KeySource {
	return {
		getKeys: (keybinding) => DEFAULT_KEYS[keybinding] ?? [],
		matches: (data, keybinding) => (DEFAULT_KEYS[keybinding] ?? []).some((key) => SENT[key] === data),
	};
}

/** The text of the lines of a layout. */
const texts = (lines: readonly (readonly Span[])[]): string[] => lines.map((line) => spanText(line));

/** The lines the view painted, without their escape codes. */
const shown = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

/** Every span of one line of a layout, as `token:text`, with a star for a bold span. */
function marked(lines: readonly (readonly Span[])[], index: number): string[] {
	return (lines[index] ?? []).map((piece) => `${piece.token}:${piece.text}${piece.bold ? "*" : ""}`);
}

/** Where the monitor stands on the detail of the run of the fixture. */
function onDetail(extra: Partial<MonitorState> = {}): MonitorState {
	return { ...monitorState(), level: "detail", runId: IDS.checkout, ...extra };
}

const SIZE = { width: 120, rows: 40 };

/** The frame of the detail of the fixture with one section in focus. */
const detail = (section: MonitorSection, size = SIZE, state: Partial<MonitorState> = {}, source = snapshot()): string[] =>
	texts(layoutDetail(source, onDetail({ section, ...state }), size, fakeKeys(), NOW).lines);

/** A source the test moves by hand: no clock, no terminal, no store. It writes down every call it gets. */
function fakeSource(initial: { runs?: RunSummary[]; snapshots?: Record<string, MonitorSnapshot> } = {}) {
	const state = {
		runs: (initial.runs ?? runs()) as RunSummary[],
		snapshots: (initial.snapshots ?? { [IDS.checkout]: snapshot() }) as Record<string, MonitorSnapshot>,
		messages: MESSAGES,
		now: NOW,
		revision: 7,
		panel: true,
	};
	const calls: string[] = [];
	const listeners = new Set<() => void>();
	const source: MonitorSource = {
		runs: () => state.runs,
		snapshot: (runId) => state.snapshots[runId],
		transcript: (runId, agent, lines) => {
			calls.push(`transcript ${runId} ${agent} ${lines}`);
			return state.messages;
		},
		stop: (runId) => void calls.push(`stop ${runId}`),
		pause: (runId, agent) => void calls.push(`pause ${runId}${agent === undefined ? "" : ` ${agent}`}`),
		resume: (runId) => void calls.push(`resume ${runId}`),
		panelEnabled: () => state.panel,
		setPanel: (enabled) => {
			state.panel = enabled;
			calls.push(`panel ${enabled}`);
		},
		now: () => state.now,
		revision: () => state.revision,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	return {
		source,
		state,
		calls,
		/** Tells the monitor a run changed, as the owner of the source would. */
		announce: () => {
			for (const listener of listeners) {
				listener();
			}
		},
		get watchers(): number {
			return listeners.size;
		},
	};
}

/** A monitor on a rig the test moves by hand. */
interface Rig {
	view: MonitorView;
	terminal: { rows: number };
	answers: (MonitorAction | undefined)[];
	frames: number;
}

function rig(source: MonitorSource, options: { rows?: number; painter?: Painter } = {}): Rig {
	const state: Rig = {
		view: undefined as unknown as MonitorView,
		terminal: { rows: options.rows ?? 40 },
		answers: [],
		frames: 0,
	};
	const tui: TuiSource = {
		terminal: state.terminal,
		requestRender: () => {
			state.frames += 1;
		},
	};
	state.view = new MonitorView(options.painter ?? PLAIN, source, fakeKeys(), tui, (action) => state.answers.push(action));
	// As on a terminal, the frame is painted before the first key reaches the monitor.
	state.view.render(120);
	return state;
}

/** Feeds keys to the view one after the other and returns what it shows at 120 columns. */
function press(state: Rig, ...keys: string[]): string[] {
	for (const key of keys) {
		state.view.handleInput(key);
	}
	return state.view.render(120) as string[];
}

/** A mouse event as the terminal sends it, at the cell of the frame the test names. */
function mouse(type: TuiMouseEventType, x: number, y: number, extra: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
	return {
		type,
		button: type === "wheel" ? "none" : "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width: 120,
		height: 40,
		shift: false,
		alt: false,
		ctrl: false,
		...extra,
	};
}

describe("listOrder", () => {
	it("lists the runs still going first in the order they started, then the settled ones newest first, and the superseded last", () => {
		assert.deepEqual(
			listOrder(runs()).map((run) => run.run.id),
			[IDS.checkout, IDS.docs, IDS.migrating, IDS.review, IDS.login, IDS.cleanup, IDS.old],
		);
	});
});

/** A text padded on the right to a width in columns, as the cell of a column is. */
const padEnd = (value: string, columns: number): string => `${value}${" ".repeat(Math.max(0, columns - visibleWidth(value)))}`;

/** The lead of a row of the list: the padding, the marker, the glyph, and the state in twelve columns. */
const lead = (marker: string, glyph: string, state: string): string => padEnd(` ${marker} ${glyph}  ${state}`, 18);

/**
 * A row of the list at 120 columns for the numbers of the fixture. The name takes what is left
 * and ends at column 89; then the phases, the asks, the elapsed time, and the cost follow, as
 * wide as their headers and their widest cell, each two columns after the last.
 */
const row120 = (head: string, name: string, phases: string, asks: string, elapsed: string, cost: string): string =>
	`${padEnd(`${head}${name}`, 89)}${phases.padStart(8)}${asks.padStart(7)}${elapsed.padStart(9)}${cost.padStart(7)}`;

/** The header of the table at 120 columns, for the numbers of the fixture. */
const HEADER_120 = `${padEnd("      status      name", 89)}${"phases".padStart(8)}${"asks".padStart(7)}${"elapsed".padStart(9)}${"cost".padStart(7)}`;

/** A row of the table of keys: the level in twenty columns, the action in twenty-one, then the keys. */
const helpRow = (level: string, action: string, binds: string): string => ` ${padEnd(level, 20)}${padEnd(action, 21)}${binds}`;

/** A row of the list at 60 columns: cost and asks are gone, the name ends at column 44, then phases and elapsed. */
const row60 = (head: string, name: string, phases: string, elapsed: string): string =>
	`${padEnd(`${head}${name}`, 43)}${phases.padStart(8)}${elapsed.padStart(9)}`;

describe("layoutList", () => {
	const layout = (state: Partial<MonitorState> = {}, size = SIZE, source: RunSummary[] = runs()) =>
		layoutList(source, { ...monitorState(), ...state }, size, fakeKeys());

	it("lays the list out as the mockup of the document, at 120 columns", () => {
		const screen = layout();
		assert.equal(screen.lines.length, 14);
		assert.deepEqual(texts(screen.lines), [
			"─".repeat(120),
			`${" Workflow runs · this workspace".padEnd(99)}3 running · 3 settled`,
			"",
			HEADER_120,
			row120(lead("▸", "◉", "running"), "修复 checkout 失败的测试", "3/5", "11/14", "3m 12s", "$0.42"),
			row120(lead(" ", "?", "waiting"), "补充 API 文档", "1/3", "1/6", "48s", "$0.03"),
			row120(lead(" ", "◉", "running"), "迁移配置到新格式", "2/5", "5/14", "1m 03s", "$0.11"),
			row120(lead(" ", "✓", "completed"), "Review each changed file", "4/4", "9/9", "2m 48s", "$0.31"),
			row120(lead(" ", "✗", "errored"), "重构登录模块", "1/4", "3/9", "1m 40s", "$0.12"),
			row120(lead(" ", "!", "stopped"), "清理调试输出", "0/3", "0/6", "12s", "$0.00"),
			row120(lead(" ", "›", "superseded"), "fix-checkout", "1/5", "2/14", "40s", "$0.01"),
			"",
			" ↑↓ select  enter open  s stop  p pause  r resume  w panel  ? help  escape/ctrl+c close",
			"─".repeat(120),
		]);
		assert.deepEqual(screen.window, { start: 0, end: 7, above: 0, below: 0 });
		assert.deepEqual(screen.rowLines, [0, 1, 2, 3, 4, 5, 6]);
		assert.equal(screen.windowRow, 4);
		assert.deepEqual(screen.tabStarts, []);
	});

	it("marks every run by where it stands: its glyph, the word of its state, and the color of its name", () => {
		const extra: RunSummary[] = [
			summary(IDS.cleanup, "清理调试输出", "paused", 600_000, { phases: [0, 3], asks: [0, 6], elapsed: 12_000, cost: 0 }),
			summary(
				"wf-00000000000a",
				"预算用尽",
				"stopped",
				450_000,
				{ phases: [1, 2], asks: [1, 4], elapsed: 9_000, cost: 2 },
				{ stopReason: "budget" },
			),
			summary(
				"wf-00000000000b",
				"按用户要求停下",
				"stopped",
				500_000,
				{ phases: [1, 2], asks: [1, 4], elapsed: 9_000, cost: 0 },
				{ stopReason: "user" },
			),
		];
		const lines = layout({}, SIZE, [...runs().filter((run) => run.run.id !== IDS.cleanup), ...extra]).lines;
		// The runs still going, the oldest first; then the settled ones, the newest first; then the superseded one.
		assert.deepEqual(
			texts(lines)
				.slice(4, 13)
				.map((line) => line.slice(0, 18)),
			[
				lead("▸", "║", "paused"),
				lead(" ", "◉", "running"),
				lead(" ", "?", "waiting"),
				lead(" ", "◉", "running"),
				lead(" ", "✓", "completed"),
				lead(" ", "✗", "errored"),
				lead(" ", "!", "stopped"),
				lead(" ", "!", "stopped"),
				lead(" ", "›", "superseded"),
			],
		);
		assert.deepEqual(marked(lines, 4).slice(0, 7), [
			"text: ",
			"accent:▸",
			"text: ",
			"accent:║",
			"text:  ",
			"accent:paused",
			"text:      ",
		]);
		assert.deepEqual(marked(lines, 5).slice(3, 6), ["accent:◉", "text:  ", "accent:running"]);
		assert.deepEqual(marked(lines, 6).slice(3, 6), ["warning:?", "text:  ", "warning:waiting"]);
		assert.equal(marked(lines, 8)[3], "success:✓");
		assert.equal(marked(lines, 8)[5], "text:completed");
		assert.deepEqual(marked(lines, 9).slice(3, 6), ["error:✗", "text:  ", "error:errored"]);
		// The name of an errored run is drawn in error, and the name of a superseded one in dim.
		assert.equal(marked(lines, 9)[6], "text:     ");
		assert.equal(marked(lines, 9)[7]?.startsWith("error:重构登录模块"), true);
		assert.equal(marked(lines, 12)[7]?.startsWith("dim:fix-checkout"), true);
		// A stop nobody asked for is a warning; one the user or the model asked for is muted.
		assert.equal(marked(lines, 10)[3], "warning:!");
		assert.equal(marked(lines, 11)[3], "muted:!");
		const title = marked(lines, 1);
		assert.deepEqual(title.slice(0, 4), ["text: ", "accent:Workflow runs*", "dim: · ", "muted:this workspace"]);
		assert.deepEqual(title.slice(-5), ["muted:3 running", "dim: · ", "muted:1 paused", "dim: · ", "muted:4 settled"]);
	});

	it("right-aligns the numbers under their headers, and drops cost, then asks, as the terminal narrows", () => {
		// At 80 columns the name ends at column 50 and every column stays.
		assert.equal(
			texts(layout({}, { width: 80, rows: 40 }).lines)[4],
			`${padEnd(`${lead("▸", "◉", "running")}修复 checkout 失败的测试`, 49)}${"3/5".padStart(8)}${"11/14".padStart(7)}${"3m 12s".padStart(9)}${"$0.42".padStart(7)}`,
		);
		// At 60 the name keeps 26 columns: cost went, then asks.
		const narrow = texts(layout({}, { width: 60, rows: 40 }).lines);
		assert.equal(narrow[3], `${"      status      name".padEnd(43)}${"phases".padStart(8)}${"elapsed".padStart(9)}`);
		assert.equal(narrow[4], row60(lead("▸", "◉", "running"), "修复 checkout 失败的测试", "3/5", "3m 12s"));
		assert.equal(narrow[5], row60(lead(" ", "?", "waiting"), "补充 API 文档", "1/3", "48s"));
		// At 40 the column of the state gives up its width, to one column more than its longest word, and the name has what is left.
		const tight = texts(layout({}, { width: 40, rows: 40 }).lines);
		assert.deepEqual(tight.slice(3, 6), [
			`${"      status     name".padEnd(23)}${"phases".padStart(8)}${"elapsed".padStart(9)}`,
			`${padEnd(" ▸ ◉  running", 17)}修复 …${"3/5".padStart(8)}${"3m 12s".padStart(9)}`,
			`${padEnd("   ?  waiting", 17)}补充 …${"1/3".padStart(8)}${"48s".padStart(9)}`,
		]);
	});

	it("renders at 120, 80, and 60 columns, and no line is wider than the width", () => {
		for (const width of [120, 80, 60]) {
			for (const line of layout({}, { width, rows: 40 }).lines) {
				assert.ok(visibleWidth(spanText(line)) <= width, `${width} columns: ${JSON.stringify(spanText(line))}`);
			}
		}
	});

	it("keeps a CJK name with an emoji whole while it clips, and no line is wider than the width", () => {
		const emoji = runs().map((run, index) =>
			index === 1 ? { ...run, run: { ...run.run, name: "🚧 修复 checkout 失败的测试" } } : run,
		);
		for (const width of [120, 80, 60]) {
			const lines = texts(layout({}, { width, rows: 40 }, emoji).lines);
			// Whole where the name column has 32 columns for its 27, and clipped after its end where it has 26.
			assert.ok(
				lines[4]?.includes(width >= 80 ? "🚧 修复 checkout 失败的测试" : "🚧 修复 checkout 失败的…"),
				`${width} columns: ${lines[4]}`,
			);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `${width} columns: ${JSON.stringify(line)}`);
			}
		}
	});

	it("says so when the workspace has no run", () => {
		assert.deepEqual(texts(layout({}, SIZE, []).lines), [
			"─".repeat(120),
			" Workflow runs · this workspace",
			"",
			" No run of this workspace to show yet.",
			// The window keeps the height of the monitor, so the hints stay where every other list has them.
			...Array.from({ length: 8 }, () => ""),
			" ↑↓ select  enter open  s stop  p pause  r resume  w panel  ? help  escape/ctrl+c close",
			"─".repeat(120),
		]);
	});

	it("is never shorter than 14 lines, and a long list scrolls with the marker kept in view", () => {
		const many = Array.from({ length: 40 }, (_, index) =>
			summary(`wf-${index}`, `run ${index}`, index === 0 ? "running" : "completed", 100_000 - index, {
				phases: [1, 1],
				asks: [1, 1],
				elapsed: 1_000,
				cost: 0,
			}),
		);
		const screen = layout({ selected: 20 }, { width: 120, rows: 16 }, many);
		const lines = texts(screen.lines);
		assert.equal(lines.length, 14);
		assert.equal(
			lines[3],
			`${padEnd("      status      name", 90)}${"phases".padStart(8)}${"asks".padStart(6)}${"elapsed".padStart(9)}${"cost".padStart(7)}`,
		);
		assert.equal(lines[4], " ↑ 16 above");
		// Every column is as wide as its header there, so the name ends at column 90.
		const short = (head: string, name: string, phases: string, asks: string): string =>
			`${padEnd(`${head}${name}`, 90)}${phases.padStart(8)}${asks.padStart(6)}${"1s".padStart(9)}${"$0.00".padStart(7)}`;
		// The marker moved down from the top, so the window follows it only as far as it must: the marked row is the last shown.
		assert.equal(lines[5], short(lead(" ", "✓", "completed"), "run 24", "1/1", "1/1"));
		assert.equal(lines[8], short(lead(" ", "✓", "completed"), "run 21", "1/1", "1/1"));
		assert.equal(lines[9], short(lead("▸", "✓", "completed"), "run 20", "1/1", "1/1"));
		assert.equal(lines[10], " ↓ 19 more");
		assert.deepEqual(screen.window, { start: 16, end: 21, above: 16, below: 19 });
		assert.deepEqual(screen.rowLines.slice(15, 22), [-1, 1, 2, 3, 4, 5, -1]);
		// The first row of all brings the window back to the top.
		assert.equal(
			texts(layout({ selected: 0 }, { width: 120, rows: 16 }, many).lines)[4],
			short(lead("▸", "◉", "running"), "run 0", "1/1", "1/1"),
		);
	});

	it("puts the table of keys in place of the runs behind help", () => {
		const lines = texts(layout({ help: true }).lines);
		// The rule, the title, a blank line, the ten rows, a blank line, the hints, and the rule.
		assert.equal(lines.length, 16);
		assert.deepEqual(lines.slice(3, 13), [
			helpRow("List", "Move, open", "↑↓ · pageUp/pageDown · enter"),
			helpRow("List", "Stop, resume", "s, then y · r"),
			helpRow("List, detail", "Pause, resume", "p"),
			helpRow("Both", "Panel, help", "w · ?"),
			helpRow("Both", "Close, back", "escape/ctrl+c"),
			helpRow("Detail, transcript", "Move, scroll", "↑↓ · pageUp/pageDown · enter"),
			helpRow("Detail", "Switch section", "←→ · 1-5"),
			helpRow("Detail", "Transcript of a step", "t · enter on a step"),
			helpRow("Detail", "Draft a reply", "enter on an inbox item"),
			helpRow("Detail", "Steer an agent", "m"),
		]);
		assert.equal(lines.at(-2), " ↑↓ select  enter open  s stop  p pause  r resume  w panel  ? help  escape/ctrl+c close");
	});

	it("waits for y in place of the hints while a stop is to be confirmed, or shows a notice", () => {
		assert.equal(
			texts(layout({ stopping: IDS.checkout }).lines).at(-2),
			" stop 修复 checkout 失败的测试? y to confirm, any other key cancels",
		);
		// Its name gives up its end where the line does not fit, and the rest goes first.
		assert.equal(
			texts(layout({ stopping: IDS.checkout }, { width: 40, rows: 40 }).lines).at(-2),
			" stop 修复 checkout 失败…? y to confirm",
		);
		assert.deepEqual(marked(layout({ stopping: IDS.checkout }).lines, 12), [
			"text: stop ",
			"warning:修复 checkout 失败的测试? ",
			"dim:y",
			"warning: to confirm",
			"warning:, any other key cancels",
		]);
		assert.equal(
			texts(layout({ notice: "An errored run cannot be resumed." }).lines).at(-2),
			" An errored run cannot be resumed.",
		);
	});
});

// __CONTINUE__

describe("orderedSteps", () => {
	it("puts the live steps first, the oldest running first, and the finished ones after, the newest first", () => {
		// Running: 15, 16, 17, 18 by their start; waiting: 19; then 14, 12, 6 by their end, the latest first.
		assert.deepEqual(
			orderedSteps(snapshot()).map((step) => step.id),
			[15, 16, 17, 18, 19, 14, 12, 6],
		);
	});
});

describe("flattenItem", () => {
	it("flattens what a step reported to one line of `key: value`, a nested key by a dot, and other values as they are", () => {
		assert.equal(flattenItem({ file: "src/checkout.ts", line: 88 }), "file: src/checkout.ts; line: 88");
		assert.equal(flattenItem({ a: { b: "x 🧭" }, c: [1, 2] }), "a.b: x 🧭; c: [1,2]");
		assert.equal(flattenItem("fixed 🧭"), "fixed 🧭");
		assert.equal(flattenItem(42), "42");
	});
});

describe("layoutDetail", () => {
	const GRAPH = [
		" ┌ ✓ 调研每个改动文件                 asks 6/6 · commands 1/1",
		" ├ ✓ 实现修复                         asks 3/3 · commands 1/1",
		" ├ ✓ Check that the tests still pass  commands 1/1 · 3 rounds",
		" ├ ◉ 修复剩余失败                     asks 2/4 · 1 failed · 2 rounds",
		" │ ↺ Check that the tests still pass",
		" └ ○ 汇总并产出最终报告               asks 0/1",
	];
	const TABS = " 1 steps (8)   2 log (4)   3 items (3)   4 artifacts (2)   5 inbox (2)";
	const HINTS = " ↑↓ scroll  ←→ section  1-5 jump  enter transcript  s stop  p pause  m steer  escape/ctrl+c back";
	const header = (section: MonitorSection): string[] => detail(section).slice(0, 11);

	it("lays the detail out as the mockup of the document, at 120 columns", () => {
		const lines = detail("steps");

		assert.equal(lines[0], "─".repeat(120));
		assert.equal(lines[1], `${padEnd(" ◉ 修复 checkout 失败的测试 · wf-4c1a9b7e2d30 · running · 3m 12s", 111)}4/8 slots`);
		assert.ok(lines[2].startsWith(" draft …"), lines[2]);
		assert.ok(lines[2].endsWith("· model glm-5.3 · asks 11/14 · ↑1.2M ↓86k · $0.42 of $2.00 · 27m left"), lines[2]);
		assert.equal(lines[3], "");
		assert.deepEqual(lines.slice(4, 10), GRAPH);
		assert.equal(lines[10], TABS);
		assert.equal(lines.at(-2), HINTS);
		assert.equal(lines.at(-1), "─".repeat(120));
		// The steps: live first, the oldest running first, then the finished ones.
		assert.deepEqual(
			lines.slice(12, 20).map((line) => line.slice(0, 16)),
			[
				" ▸ ◉  fixer     ",
				"   ◉  reviewer  ",
				"   ◉  writer    ",
				"   ◉  scout     ",
				"   ○  fixer     ",
				"   ✗  fixer     ",
				"   ✓  run       ",
				"   ✓  scout     ",
			],
		);
		assert.ok(lines[12].includes("▸ ◉  fixer     修复剩余失败  Make the coupon test pass without"), lines[12]);
		assert.ok(lines[16].includes("queued"), lines[16]);
		assert.ok(lines[16].endsWith("—"), lines[16]);
	});

	it("lets the path of the draft give up its columns first, so that a long model id costs the line none of its facts", () => {
		const long = snapshot({ run: { ...snapshot().run, model: "zai-coding-cn/glm-5.3" } });
		const second = (width: number): string => detail("steps", { width, rows: SIZE.rows }, {}, long)[2] ?? "";
		const FACTS = "model zai-coding-cn/glm-5.3 · asks 11/14 · ↑1.2M ↓86k · $0.42 of $2.00 · 27m left";

		// At 120 columns every fact is shown and the path is what is cut, to the column.
		assert.equal(second(120), ` draft …ix-checkout-7f3a.workflow.ts · ${FACTS}`);
		assert.equal(visibleWidth(second(120)), 120);
		// Wider, the path keeps its 41 columns and no more.
		assert.ok(second(160).startsWith(" draft …low/drafts/fix-checkout-7f3a.workflow.ts · "), second(160));
		// Narrower, the path keeps no less than its word and an ellipsis; the facts go from the end, and the path takes what they leave.
		assert.equal(second(92), ` draft … · ${FACTS}`);
		assert.equal(second(85), ` ${FACTS}`);
		assert.equal(second(81), " draft … · model zai-coding-cn/glm-5.3 · asks 11/14 · ↑1.2M ↓86k · $0.42 of $2.00");
		assert.equal(second(70), " draft …low.ts · model zai-coding-cn/glm-5.3 · asks 11/14 · ↑1.2M ↓86k");
		// The facts on the line are the facts that fit the width, whichever columns the path takes.
		const parts = FACTS.split(" · ");
		for (let width = 120; width >= 28; width--) {
			let fitting = "";
			for (const part of parts) {
				const next = fitting === "" ? part : `${fitting} · ${part}`;
				if (next.length + 1 > width) {
					break;
				}
				fitting = next;
			}
			const line = second(width);

			assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
			assert.ok(line.endsWith(fitting), `${width}: ${line}`);
		}
	});

	it("shows each section under the same header and tabs: the log, the items, the artifacts, and the inbox", () => {
		for (const section of SECTIONS) {
			assert.deepEqual(header(section), header("steps"), section);
		}

		const log = detail("log");
		assert.equal(log[11], " 09:55:04  Check that …  npm test exited 1: 3 failing (coupon, retry, lock)");
		assert.ok(log[12].startsWith(" 09:57:12  修复剩余失败  fixer: BudgetExceeded after 200 tool calls (ask"), log[12]);

		const items = detail("items");
		assert.equal(items[11], " [risk]    调研每个改…   file: src/checkout.ts; line: 88");
		assert.equal(items[12], " [change]  调研每个改…   file: src/checkout.ts; line: 12; added: 12");

		const artifacts = detail("artifacts");
		assert.ok(artifacts[11].startsWith("      kind      title"), artifacts[11]);
		assert.ok(artifacts[12].includes("metrics   Review metrics"), artifacts[12]);
		assert.ok(artifacts[13].includes("markdown  最终报告.md"), artifacts[13]);

		const inbox = detail("inbox");
		assert.ok(inbox[11].includes("? fixer asks · 修复 checkout 失败的测试 · q-8f2c1a"), inbox[11]);
		assert.ok(
			inbox.some((line) => line.includes("+ hole pickFixStrategy · 修复 checkout 失败的测试")),
			inbox.join("\n"),
		);
	});

	it("reads the labels and the values of a preset as one clean line, whatever escapes the spec and the items carry", () => {
		// What a script declared and reported, with the escapes and control characters of a hostile item in them.
		const hostile = snapshot({
			artifacts: [
				{ id: "tiles", kind: "metrics", title: "Review metrics", primary: false },
				{ id: "table", kind: "table", title: "Round table", primary: false },
			],
			presets: [
				{
					id: "tiles",
					kind: "metrics",
					title: "Review metrics",
					spec: { metrics: [{ field: "test", label: "Test\x1b[31m case", unit: "s\x1b]0;t\x07" }] },
					items: [{ test: "coupon\x1b[31mRED\rsecond\tattempt" }],
				},
				{
					id: "table",
					kind: "table",
					title: "Round table",
					spec: { columns: [{ field: "test", label: "Test\x1b]0;t\x07 name" }] },
					items: [{ test: "retry\x1b[31mFAIL\nnext" }],
				},
			],
		});
		const lines = detail("items", SIZE, {}, hostile);
		for (const line of lines) {
			assert.ok(
				![...line].some((sign) => (sign.codePointAt(0) ?? 0) < 0x20 || sign.codePointAt(0) === 0x7f),
				JSON.stringify(line),
			);
		}
		assert.ok(
			lines.some((line) => line.includes("Test case")),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((line) => line.includes("couponRED second attempt")),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((line) => line.includes("Test name")),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((line) => line.includes("retryFAIL next")),
			lines.join("\n"),
		);
	});

	it("renders every section at 120, 80, and 60 columns, and no line is wider than the width", () => {
		for (const width of [120, 80, 60]) {
			for (const section of SECTIONS) {
				const lines = detail(section, { width, rows: 40 });
				assert.ok(
					lines.every((line) => visibleWidth(line) <= width),
					`${section} at ${width}`,
				);
			}
		}
		assert.equal(detail("items", { width: 80, rows: 40 })[0], "─".repeat(80));
		assert.equal(detail("items", { width: 60, rows: 40 })[0], "─".repeat(60));
	});

	it("keeps its height from section to section, never under 14 lines and never over two rows above the bottom", () => {
		for (const rows of [40, 20]) {
			const heights = SECTIONS.map((section) => detail(section, { width: 100, rows }).length);

			assert.equal(new Set(heights).size, 1, `${rows} rows`);
			assert.ok(heights[0] >= 14 && heights[0] <= rows - 2, `${rows} rows: ${heights[0]}`);
		}
	});
});

describe("MonitorView", () => {
	const overTheRule = (lines: readonly string[]): string => lines.at(-2) ?? "";

	it("colors what it shows through its painter: the title, and the glyph of each run by where it stands", () => {
		const lines = press(rig(fakeSource().source, { painter: MARKED }));

		assert.ok(lines[1].startsWith("<text> </><b><accent>Workflow runs</></b><dim> · </><muted>this workspace</>"), lines[1]);
		assert.ok(lines[4].includes("<accent>▸</><text> </><accent>◉</><text>  </><accent>running</>"), lines[4]);
		assert.ok(lines[5].includes("<warning>?</><text>  </><warning>waiting</>"), lines[5]);
		assert.ok(
			lines.at(-2)?.startsWith("<text> </><dim>↑↓</><muted> select</><text>  </><dim>enter</><muted> open</>"),
			lines.at(-2),
		);
	});

	it("opens on the list, where confirm opens the marked run and cancel goes back, then out of the monitor", () => {
		const state = rig(fakeSource().source);
		const list = press(state);

		assert.equal(list.length, 14);
		assert.ok(list[1].startsWith(" Workflow runs · this workspace"), list[1]);

		const opened = press(state, SENT.enter);
		assert.ok(opened[1].startsWith(" ◉ 修复 checkout 失败的测试 · wf-4c1a9b7e2d30 · running"), opened[1]);
		assert.ok(opened.includes(" 1 steps (8)   2 log (4)   3 items (3)   4 artifacts (2)   5 inbox (2)"));

		assert.ok(press(state, SENT.escape)[1].startsWith(" Workflow runs · this workspace"));
		assert.deepEqual(state.answers, []);

		press(state, SENT.escape);
		assert.deepEqual(state.answers, [undefined]);
		// What is closed ignores a key.
		press(state, "w");
		assert.deepEqual(state.answers, [undefined]);
	});

	it("asks for y before it stops a run, and any other key cancels without doing anything", () => {
		const fake = fakeSource();
		const state = rig(fake.source);

		const asked = press(state, "s");
		assert.equal(overTheRule(asked), " stop 修复 checkout 失败的测试? y to confirm, any other key cancels");
		assert.deepEqual(fake.calls, []);

		assert.equal(
			overTheRule(press(state, "n")),
			" ↑↓ select  enter open  s stop  p pause  r resume  w panel  ? help  escape/ctrl+c close",
		);
		assert.deepEqual(fake.calls, []);

		press(state, "s", "y");
		assert.deepEqual(fake.calls, [`stop ${IDS.checkout}`]);
		assert.equal(
			overTheRule(press(state)),
			" ↑↓ select  enter open  s stop  p pause  r resume  w panel  ? help  escape/ctrl+c close",
		);
	});

	it("toggles the live panel and pauses the run, and says what it did in place of the hints", () => {
		const fake = fakeSource();
		const state = rig(fake.source);

		assert.equal(overTheRule(press(state, "w")), " live panel hidden");
		assert.equal(overTheRule(press(state, "w")), " live panel shown");
		press(state, "p");
		assert.deepEqual(fake.calls, ["panel false", "panel true", `pause ${IDS.checkout}`]);
	});

	it("puts the table of keys in place of the body behind help, where only the help key and cancel reach it", () => {
		const fake = fakeSource();
		const state = rig(fake.source);

		const help = press(state, "?");
		assert.equal(help[3], " List                Move, open           ↑↓ · pageUp/pageDown · enter");
		assert.equal(help[4], " List                Stop, resume         s, then y · r");
		assert.equal(help[6], " Both                Panel, help          w · ?");
		assert.equal(help[7], " Both                Close, back          escape/ctrl+c");
		assert.equal(help.length, 16);

		press(state, "w", "?");
		assert.deepEqual(fake.calls, []);
		assert.ok(press(state)[1].startsWith(" Workflow runs · this workspace"));

		press(state, "?", SENT.escape);
		assert.ok(press(state)[1].startsWith(" Workflow runs · this workspace"));
	});

	it("opens the transcript of the agent of the marked step, with the last messages the source keeps", () => {
		const fake = fakeSource();
		const state = rig(fake.source);

		press(state, SENT.enter);
		press(state, "t");
		const shownLines = press(state);

		// The last 20 messages of the session of that agent, oldest first.
		assert.deepEqual(fake.calls, [`transcript ${IDS.checkout} fixer 20`]);
		assert.equal(fake.state.messages.length, 4);
		assert.ok(
			shownLines.some((line) => line.includes("Make the coupon test pass without touching the retry path")),
			shownLines.join("\n"),
		);
		// Cancel leaves the transcript for the section it stands in.
		press(state, SENT.escape);
		assert.ok(press(state).includes(" 1 steps (8)   2 log (4)   3 items (3)   4 artifacts (2)   5 inbox (2)"));
	});

	it("switches section with a digit and with the arrows, and keeps the height", () => {
		const state = rig(fakeSource().source);

		press(state, SENT.enter);
		const steps = press(state);
		press(state, "3");
		const items = press(state);
		assert.equal(items.length, steps.length);
		assert.ok(
			items.some((line) => line.startsWith(" [risk]")),
			items.join("\n"),
		);

		press(state, SENT.left);
		assert.ok(press(state).some((line) => /^\s+\d\d:\d\d:\d\d\s/.test(line)));
		press(state, SENT.right, SENT.right);
		assert.ok(press(state).some((line) => line.startsWith("      kind      title")));
	});

	it("paints through a painter as it does plain, and at 120, 80, and 60 columns no line is wider than the width", () => {
		const source = fakeSource().source;
		const plain = rig(source);
		const colored = rig(source, { painter: ESCAPES });

		for (const width of [120, 80, 60]) {
			for (const keys of [[], [SENT.enter], ["2"], ["3"], ["4"], ["5"], ["t"]]) {
				for (const state of [plain, colored]) {
					press(state, ...keys);
					const lines = state.view.render(width) as string[];
					assert.ok(
						lines.every((line) => visibleWidth(line) <= width),
						`${keys.join("")} at ${width}`,
					);
					if (state === colored) {
						assert.ok(lines[1].includes("\x1b[38;5;"), "the painter of the view colors the frame");
					}
				}
				assert.deepEqual(shown(press(colored)), press(plain));
			}
		}
	});

	it("hands out the frame it holds while nothing changed, and lays it out again when the revision moved", () => {
		const fake = fakeSource();
		const state = rig(fake.source);

		press(state, SENT.enter);
		press(state, "t");
		assert.deepEqual(fake.calls, [`transcript ${IDS.checkout} fixer 20`]);

		const held = state.view.render(120) as string[];
		assert.equal(state.view.render(120), held, "the same array is handed out while nothing changed");
		assert.deepEqual(fake.calls, [`transcript ${IDS.checkout} fixer 20`]);

		fake.state.revision += 1;
		assert.notEqual(state.view.render(120), held);
		assert.deepEqual(fake.calls, [`transcript ${IDS.checkout} fixer 20`, `transcript ${IDS.checkout} fixer 20`]);
	});

	it("asks for no frame on a tick over a workspace at rest, and for one when a run changed or the second passed over one that goes", () => {
		const settled = fakeSource({
			runs: [
				summary(IDS.review, "Review each changed file", "completed", 200_000, {
					phases: [4, 4],
					asks: [9, 9],
					elapsed: 168_000,
					cost: 0.31,
				}),
			],
		});
		const atRest = rig(settled.source);
		const frames = atRest.frames;

		settled.state.now += 5_000;
		atRest.view.tick();
		assert.equal(atRest.frames, frames, "a second that moves nothing asks for nothing");

		settled.state.revision += 1;
		atRest.view.tick();
		assert.equal(atRest.frames, frames + 1, "a run that changed asks for a frame");

		const going = fakeSource();
		const live = rig(going.source);
		const drawn = live.frames;
		going.state.now += 1_000;
		live.view.tick();
		assert.equal(live.frames, drawn + 1, "the time of a run that goes asks for a frame");
	});
});

describe("MonitorView run control", () => {
	const statusOf = (lines: readonly string[]): string => lines.at(-2) ?? "";
	const HINTS = " ↑↓ select  enter open  s stop  p pause  r resume  w panel  ? help  escape/ctrl+c close";

	it("pauses the running ask of the agent of the marked step, whether the step runs or waits for its provider", () => {
		const running = fakeSource();
		const going = rig(running.source);
		press(going, SENT.enter);
		press(going, "p");
		assert.deepEqual(running.calls, [`pause ${IDS.checkout} fixer`]);

		const waiting = fakeSource({
			snapshots: {
				[IDS.checkout]: snapshot({
					steps: [
						step(15, "ask", "waiting-provider", {
							agent: "fixer",
							label: "Make the coupon test pass without touching the retry path",
							startedAt: NOW - 64_000,
							activity: "bash npm test -- coupon",
						}),
					],
				}),
			},
		});
		const held = rig(waiting.source);
		press(held, SENT.enter);
		press(held, "p");
		assert.deepEqual(waiting.calls, [`pause ${IDS.checkout} fixer`]);
	});

	it("resumes the run while the ask of the marked step is held, by the step or by its agent", () => {
		const byStep = fakeSource({
			snapshots: {
				[IDS.checkout]: snapshot({
					steps: [step(15, "ask", "paused", { agent: "fixer", label: "Make the coupon test pass", startedAt: NOW - 64_000 })],
				}),
			},
		});
		const paused = rig(byStep.source);
		press(paused, SENT.enter);
		press(paused, "p");
		assert.deepEqual(byStep.calls, [`resume ${IDS.checkout}`]);

		// A step that runs while the run holds its agent counts as held too, and resumes the run.
		const byAgent = fakeSource({
			snapshots: {
				[IDS.checkout]: snapshot({
					steps: [step(15, "ask", "running", { agent: "fixer", label: "Make the coupon test pass", startedAt: NOW - 64_000 })],
					agents: [{ name: "fixer", asksDone: 5, state: "paused" }],
				}),
			},
		});
		const agentHeld = rig(byAgent.source);
		press(agentHeld, SENT.enter);
		press(agentHeld, "p");
		assert.deepEqual(byAgent.calls, [`resume ${IDS.checkout}`]);
	});

	it("pauses or resumes the whole run when the marked step has no agent, on the detail and on the list", () => {
		const bare = {
			steps: [step(1, "run", "running", { label: "npm test", startedAt: NOW - 20_000, endedAt: NOW - 8_000 })],
			agents: [],
		};
		const running = fakeSource({ snapshots: { [IDS.checkout]: snapshot(bare) } });
		const whole = rig(running.source);
		press(whole, SENT.enter);
		press(whole, "p");
		assert.deepEqual(running.calls, [`pause ${IDS.checkout}`]);

		const held = fakeSource({
			runs: [
				summary(IDS.checkout, "修复 checkout 失败的测试", "paused", 192_000, {
					phases: [3, 5],
					asks: [11, 14],
					elapsed: 192_000,
					cost: 0.42,
				}),
			],
			snapshots: { [IDS.checkout]: snapshot({ ...bare, run: { ...snapshot().run, status: "paused" } }) },
		});
		const paused = rig(held.source);
		press(paused, SENT.enter);
		press(paused, "p");
		assert.deepEqual(held.calls, [`resume ${IDS.checkout}`]);

		// On the list the same key acts on the marked run, and one that settled does neither.
		const settled = fakeSource({
			runs: [
				summary(IDS.review, "Review each changed file", "completed", 200_000, {
					phases: [4, 4],
					asks: [9, 9],
					elapsed: 168_000,
					cost: 0.31,
				}),
			],
		});
		press(rig(settled.source), "p");
		assert.deepEqual(settled.calls, []);
	});

	it("stops the run of the detail once y confirms, and s leaves a run that has settled alone", () => {
		const fake = fakeSource();
		const state = rig(fake.source);

		press(state, SENT.enter);
		assert.equal(statusOf(press(state, "s")), " stop 修复 checkout 失败的测试? y to confirm, any other key cancels");
		assert.deepEqual(fake.calls, []);

		press(state, "y");
		assert.deepEqual(fake.calls, [`stop ${IDS.checkout}`]);

		const settled = fakeSource({
			runs: [
				summary(IDS.review, "Review each changed file", "completed", 200_000, {
					phases: [4, 4],
					asks: [9, 9],
					elapsed: 168_000,
					cost: 0.31,
				}),
			],
		});
		assert.equal(statusOf(press(rig(settled.source), "s")), HINTS);
		assert.deepEqual(settled.calls, []);
	});

	it("resumes a stopped run with r, refuses an errored one with a notice, sends a paused one to p, and knows no r on the detail", () => {
		const numbers: { phases: [number, number]; asks: [number, number]; elapsed: number; cost: number } = {
			phases: [3, 5],
			asks: [11, 14],
			elapsed: 192_000,
			cost: 0.42,
		};
		const stopped = fakeSource({
			runs: [summary(IDS.checkout, "修复 checkout 失败的测试", "stopped", 192_000, numbers, { stopReason: "user" })],
		});
		press(rig(stopped.source), "r");
		assert.deepEqual(stopped.calls, [`resume ${IDS.checkout}`]);

		const errored = fakeSource({
			runs: [
				summary(IDS.checkout, "修复 checkout 失败的测试", "errored", 192_000, numbers),
				summary(IDS.review, "Review each changed file", "completed", 200_000, {
					phases: [4, 4],
					asks: [9, 9],
					elapsed: 168_000,
					cost: 0.31,
				}),
			],
		});
		const state = rig(errored.source);
		assert.equal(statusOf(press(state, "r")), " An errored run cannot be resumed: amend it with a new script, or start another.");
		assert.deepEqual(errored.calls, []);

		// The notice stands in for the hints until the next key moves the marker.
		assert.equal(statusOf(press(state, SENT.down)), HINTS);
		// A run that is done or still going is not resumed either.
		press(state, "r");
		assert.deepEqual(errored.calls, []);

		const held = fakeSource({
			runs: [
				summary(IDS.checkout, "修复 checkout 失败的测试", "paused", 192_000, numbers),
				summary(IDS.review, "Review each changed file", "completed", 200_000, {
					phases: [4, 4],
					asks: [9, 9],
					elapsed: 168_000,
					cost: 0.31,
				}),
			],
		});
		const paused = rig(held.source);
		// A paused run is refused with a notice too: it continues with p, and r is for one that stopped.
		assert.equal(statusOf(press(paused, "r")), " A paused run continues with p; r resumes a run that stopped.");
		assert.deepEqual(held.calls, []);
		// The notice stands in for the hints until the next key moves the marker.
		assert.equal(statusOf(press(paused, SENT.down)), HINTS);
		// And on the detail of the paused run the monitor knows no r at all.
		press(paused, SENT.up, SENT.enter, "r");
		assert.deepEqual(held.calls, []);
	});
});

describe("MonitorView mouse", () => {
	it("the wheel moves the marker over the list, and scrolls a transcript that has no marker", () => {
		const state = rig(fakeSource().source);

		assert.deepEqual(state.view.handleMouse(mouse("wheel", 0, 0, { wheelDelta: 1 })), { handled: true });
		const moved = press(state);
		assert.ok(moved[5]?.startsWith(" ▸ ?"), moved[5]);
		assert.ok(moved[4]?.startsWith("   ◉"), moved[4]);

		assert.deepEqual(state.view.handleMouse(mouse("wheel", 0, 0, { wheelDelta: -1 })), { handled: true });
		assert.deepEqual(state.view.handleMouse(mouse("wheel", 0, 0, { wheelDelta: -1 })), { handled: true });
		assert.ok(press(state)[4]?.startsWith(" ▸ ◉"));

		// A transcript has no marker, so the wheel scrolls it by lines, away from the tail and back onto it.
		const scrolled = fakeSource();
		scrolled.state.messages = Array.from({ length: 30 }, (_, index) => ({ role: "assistant", text: `message ${index}` }));
		const reading = rig(scrolled.source);
		press(reading, SENT.enter);
		press(reading, "t");
		assert.ok(press(reading).some((line) => line === " ↑ 22 above"));

		assert.deepEqual(reading.view.handleMouse(mouse("wheel", 0, 0, { wheelDelta: -3 })), { handled: true });
		const risen = press(reading);
		assert.ok(
			risen.some((line) => line === " ↑ 19 above"),
			risen.join("\n"),
		);
		assert.ok(risen.some((line) => line === " ↓ 4 more"));

		assert.deepEqual(reading.view.handleMouse(mouse("wheel", 0, 0, { wheelDelta: 10 })), { handled: true });
		const tail = press(reading);
		assert.ok(tail.some((line) => line === " ↑ 22 above"));
		assert.ok(!tail.some((line) => line.startsWith(" ↓ ")));
		// A click in a transcript marks no row: it has no marker to move.
		assert.equal(reading.view.handleMouse(mouse("click", 20, 13)), undefined);
	});

	it("a left click marks the row it lands on, on the list and on the steps of the detail", () => {
		const listed = rig(fakeSource().source);

		assert.deepEqual(listed.view.handleMouse(mouse("click", 20, 6)), { handled: true });
		const rows = press(listed);
		assert.ok(rows[6]?.startsWith(" ▸ ◉"), rows[6]);
		assert.ok(rows[6]?.includes("迁移配置到新格式"), rows[6]);
		assert.ok(rows[4]?.startsWith("   ◉"), rows[4]);
		// The row the marker is on takes no second click.
		assert.equal(listed.view.handleMouse(mouse("click", 20, 6)), undefined);

		const fake = fakeSource();
		const detail = rig(fake.source);
		press(detail, SENT.enter);

		assert.deepEqual(detail.view.handleMouse(mouse("click", 20, 13)), { handled: true });
		const steps = press(detail);
		assert.ok(steps[13]?.startsWith(" ▸ ◉"), steps[13]);
		assert.ok(steps[13]?.includes("reviewer"), steps[13]);
		// The step the click marked is the one the keys act on: `p` pauses that agent's ask.
		press(detail, "p");
		assert.deepEqual(fake.calls, [`pause ${IDS.checkout} reviewer`]);
	});

	it("a left click on a tab switches the section, and a click between the tabs does nothing", () => {
		const state = rig(fakeSource().source);
		press(state, SENT.enter);

		// The tabs start at 1, 15, 27, 41, and 59 columns: the third is the items, and the gap before it is dead.
		assert.deepEqual(state.view.handleMouse(mouse("click", 30, 10)), { handled: true });
		assert.ok(press(state).some((line) => line.startsWith(" [risk]")));

		assert.equal(state.view.handleMouse(mouse("click", 13, 10)), undefined);
		assert.ok(press(state).some((line) => line.startsWith(" [risk]")));

		assert.deepEqual(state.view.handleMouse(mouse("click", 80, 10)), { handled: true });
		assert.ok(press(state).some((line) => line.includes("fixer asks")));
	});

	it("ignores a click on no row, a press, another button, and every mouse on a closed monitor", () => {
		const fake = fakeSource();
		const state = rig(fake.source);

		// The header stands over the window, so no row is under the click; a press is not a click.
		assert.equal(state.view.handleMouse(mouse("click", 20, 3)), undefined);
		assert.equal(state.view.handleMouse(mouse("press", 20, 6)), undefined);
		assert.equal(state.view.handleMouse(mouse("click", 20, 6, { button: "right" })), undefined);
		assert.ok(press(state)[4]?.startsWith(" ▸ ◉"));
		assert.deepEqual(fake.calls, []);

		press(state, SENT.escape);
		assert.deepEqual(state.answers, [undefined]);
		assert.equal(state.view.handleMouse(mouse("wheel", 0, 0, { wheelDelta: 1 })), undefined);
		assert.equal(state.view.handleMouse(mouse("click", 20, 6)), undefined);
	});
});

describe("MonitorView actions", () => {
	it("m on a marked step closes with a steer for its agent, and does nothing for a step without one", () => {
		const fake = fakeSource();
		const state = rig(fake.source);

		press(state, SENT.enter);
		press(state, "m");
		assert.deepEqual(state.answers, [
			{
				kind: "steer",
				runId: IDS.checkout,
				runName: "修复 checkout 失败的测试",
				agent: "fixer",
				text: "Steer fixer in 修复 checkout 失败的测试: ",
			},
		]);
		// What is closed takes no key and no mouse.
		press(state, "p");
		assert.deepEqual(fake.calls, []);
		assert.equal(state.view.handleMouse(mouse("click", 20, 6)), undefined);

		const bare = fakeSource({
			snapshots: { [IDS.checkout]: snapshot({ steps: [step(1, "run", "running", { label: "npm test" })], agents: [] }) },
		});
		const plain = rig(bare.source);
		press(plain, SENT.enter);
		press(plain, "m");
		assert.deepEqual(plain.answers, []);
	});

	it("confirm on the inbox drafts a reply to a question and a fill for a waiting hole", () => {
		const asked = rig(fakeSource().source);
		press(asked, SENT.enter, "5");
		press(asked, SENT.enter);
		assert.deepEqual(asked.answers, [
			{
				kind: "reply",
				runId: IDS.checkout,
				questionId: "q-8f2c1a",
				agent: "fixer",
				text: "Reply to q-8f2c1a (fixer asks: Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?): ",
			},
		]);

		const filling = rig(fakeSource().source);
		press(filling, SENT.enter, "5");
		press(filling, SENT.down);
		press(filling, SENT.enter);
		assert.deepEqual(filling.answers, [
			{
				kind: "fill",
				runId: IDS.checkout,
				holeId: "hole#3d9a1b7c",
				path: DRAFT,
				line: 27,
				text: `Fill hole#3d9a1b7c at ${DRAFT}:27: `,
			},
		]);
	});
});

describe("monitorFactory", () => {
	/** A theme written by hand: it marks every token a painter asks for, as the marked painter does. */
	const THEME = {
		fg: (token: string, value: string) => `<${token}>${value}</>`,
		bold: (value: string) => `<b>${value}</b>`,
	} as unknown as Theme;

	it("mounts a monitor on what pi hands in, which paints with the theme and follows the runs until it is disposed", () => {
		const fake = fakeSource();
		const answers: (MonitorAction | undefined)[] = [];
		let frames = 0;
		const mounted = monitorFactory(fake.source)(
			{ terminal: { rows: 40 }, requestRender: () => (frames += 1) },
			THEME,
			fakeKeys(),
			(action) => answers.push(action),
		);

		assert.ok(mounted instanceof MonitorView);

		// Disposed whatever is found, or the timer of the monitor keeps the test runner alive.
		try {
			assert.equal(fake.watchers, 1);

			const lines = mounted.render(120) as string[];
			assert.ok(lines[1].startsWith("<text> </><b><accent>Workflow runs</></b><dim> · </><muted>this workspace</>"), lines[1]);

			// A run that changed asks pi for a frame.
			fake.announce();
			assert.equal(frames, 1);
		} finally {
			mounted.dispose();
		}

		assert.equal(fake.watchers, 0);
		fake.announce();
		assert.equal(frames, 1);
	});
});
