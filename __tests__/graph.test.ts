import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { type Span, spanText } from "../tui/format.ts";
import { graphLine, graphRows } from "../tui/graph.ts";
import type { PhaseStatus, PhaseView } from "../tui/view.ts";

/** A phase of a chain, with everything a view carries. */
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

/** The fixture of the display fixture: five phases, the fourth loops back to the third. */
const LOOP: PhaseView[] = [
	phase("调研每个改动文件", 0, "done", { asks: { done: 6, total: 6 }, commands: { done: 1, total: 1 } }),
	phase("实现修复", 1, "done", { asks: { done: 3, total: 3 }, commands: { done: 1, total: 1 } }),
	phase("Check that the tests still pass", 2, "done", { commands: { done: 1, total: 1 }, rounds: 3 }),
	phase("修复剩余失败", 3, "active", { asks: { done: 2, total: 4 }, failed: 1, rounds: 2, successors: [2, 4] }),
	phase("汇总并产出最终报告", 4, "pending", { asks: { done: 0, total: 1 }, rounds: 0 }),
];

/** The same phases without the back-edge. */
const LINEAR: PhaseView[] = LOOP.map((entry) => ({ ...entry, successors: entry.index === 4 ? [] : [entry.index + 1] }));

/** The same phases with names too long for one line, one of them with an emoji. */
const LONG: PhaseView[] = [
	{ ...LOOP[0], name: "调研每个改动文件及其调用方，确认影响范围" },
	{ ...LOOP[1], name: "实现修复：把重试次数改为读取配置 🔧" },
	{ ...LOOP[2], name: "Check that the tests still pass after the retry change" },
	...LOOP.slice(3),
];

/** Twelve phases in a chain: nine done, one active, two pending. */
const MANY: PhaseView[] = [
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
].map((name, index) => phase(name, index, index < 9 ? "done" : index === 9 ? "active" : "pending"));

/** Thirty phases in a chain: twenty-seven done, one active, two pending. */
const THIRTY: PhaseView[] = Array.from({ length: 30 }, (_, index) =>
	phase(index === 27 ? "收尾" : `阶段 ${index + 1}`, index, index < 27 ? "done" : index === 27 ? "active" : "pending"),
);

const line = (phases: readonly PhaseView[], width: number): string => spanText(graphLine(phases, width));
const rows = (phases: readonly PhaseView[], width: number, planned = false): string[] =>
	graphRows(phases, width, { planned }).map((row) => spanText(row));

/** Every span of a line, as `token:text`. */
const marked = (spans: readonly Span[]): string[] => spans.map((piece) => `${piece.token}:${piece.text}`);

/** A node of the one-line graph as text: the glyph, the name, and the mark of a back-edge. */
const node = (glyph: string, name: string, back = false): string => `${glyph} ${name}${back ? " ↺" : ""}`;
const joined = (...nodes: string[]): string => nodes.join(" → ");

describe("graphLine", () => {
	it("prints every sample line of the display mockups at its width", () => {
		const samples: [readonly PhaseView[], number, string][] = [
			[
				LOOP,
				118,
				"✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告",
			],
			[LOOP, 78, "✓ 调研每个… → ✓ 实现修复 → ✓ Check tha… → ◉ 修复剩余… ↺ → ○ 汇总并产…"],
			[LOOP, 58, "✓3 → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告"],
			[LOOP, 40, "✓3 → ◉ 修复剩余… ↺ → ○ 汇总并产…"],
			[LOOP, 24, "✓✓✓◉○"],
			[LONG, 118, "✓ 调研每个改动文… → ✓ 实现修复：把重… → ✓ Check that the … → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终…"],
			[LONG, 78, "✓ 调研每个… → ✓ 实现修复… → ✓ Check tha… → ◉ 修复剩余… ↺ → ○ 汇总并产…"],
			[LONG, 58, "✓3 → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告"],
			[MANY, 118, "✓9 → ◉ 运行完整测试 → ○2"],
			[MANY, 58, "✓9 → ◉ 运行完整测试 → ○2"],
			[MANY, 24, "✓9 → ◉ 运行完整测试 → ○2"],
		];
		for (const [phases, width, expected] of samples) {
			assert.equal(line(phases, width), expected, `${width} columns`);
			assert.ok(visibleWidth(expected) <= width, `${width} columns`);
		}
	});

	it("gives up the ends of long names, then folds the runs, and keeps only the glyphs last", () => {
		// Every rung of the ladder in order, each with the width it takes.
		const rungs: [number, string][] = [
			[
				109,
				joined(
					node("✓", "调研每个改动文件"),
					node("✓", "实现修复"),
					node("✓", "Check that the tests still pass"),
					node("◉", "修复剩余失败", true),
					node("○", "汇总并产出最终报告"),
				),
			],
			[
				91,
				joined(
					node("✓", "调研每个改动文件"),
					node("✓", "实现修复"),
					node("✓", "Check that the …"),
					node("◉", "修复剩余失败", true),
					node("○", "汇总并产出最终…"),
				),
			],
			[
				69,
				joined(
					node("✓", "调研每个…"),
					node("✓", "实现修复"),
					node("✓", "Check tha…"),
					node("◉", "修复剩余…", true),
					node("○", "汇总并产…"),
				),
			],
			[
				61,
				joined(
					node("✓", "调研每…"),
					node("✓", "实现修复"),
					node("✓", "Check t…"),
					node("◉", "修复剩…", true),
					node("○", "汇总并…"),
				),
			],
			[44, joined("✓3", node("◉", "修复剩余失败", true), node("○", "汇总并产出最终报告"))],
			[41, joined("✓3", node("◉", "修复剩余失败", true), node("○", "汇总并产出最终…"))],
			[32, joined("✓3", node("◉", "修复剩余…", true), node("○", "汇总并产…"))],
			[28, joined("✓3", node("◉", "修复剩…", true), node("○", "汇总并…"))],
			[5, "✓✓✓◉○"],
		];
		for (const [from, expected] of rungs) {
			assert.equal(visibleWidth(expected), from, `the rung is ${from} columns wide`);
			assert.equal(line(LOOP, from), expected, `${from} columns`);
		}
		// At every width the first rung of the ladder that fits wins. The rungs are not neighbors:
		// at 90 columns the 91-column one no longer fits, so the 69-column one is taken.
		for (let width = 5; width <= 120; width += 1) {
			const expected = rungs.find(([from]) => from <= width)?.[1];
			assert.equal(line(LOOP, width), expected, `${width} columns`);
		}
		assert.equal(line(LOOP, 90), rungs[2][1]);
		assert.equal(line(LOOP, 27), "✓✓✓◉○");
	});

	it("folds runs of finished phases, done or cached alike, and runs of pending ones", () => {
		const mixed = [
			phase("调研每个改动文件", 0, "done", { successors: [1] }),
			phase("实现修复", 1, "cached", { successors: [2] }),
			phase("更新文档", 2, "pending", { successors: [3] }),
			phase("清理调试输出", 3, "pending", { successors: [4] }),
			phase("运行完整测试", 4, "active"),
		];
		assert.equal(line(mixed, 60), "✓ 调研每… → ✓ 实现修复 → ○ 更新文档 → ○ 清理调… → ◉ 运行完…");
		assert.equal(line(mixed, 30), "✓2 → ○2 → ◉ 运行完整测试");
		const finished = [phase("one", 0, "done", { successors: [1] }), phase("two", 1, "cached")];
		assert.deepEqual(marked(graphLine(finished, 2)), ["success:✓2"]);
		const cached = [phase("one", 0, "cached", { successors: [1] }), phase("two", 1, "cached")];
		assert.deepEqual(marked(graphLine(cached, 2)), ["muted:✓2"]);
	});

	it("keeps the name of an active, a failed, or a lone phase, so a run is split around it", () => {
		const split = [
			phase("one", 0, "done", { successors: [1] }),
			phase("two", 1, "done", { successors: [2] }),
			phase("fix", 2, "failed", { successors: [3] }),
			phase("four", 3, "done", { successors: [4] }),
			phase("last", 4, "done"),
		];
		assert.equal(line(split, 20), "✓2 → ✗ fix → ✓2");
		const lone = [
			phase("one", 0, "pending", { successors: [1] }),
			phase("two", 1, "pending", { successors: [2] }),
			phase("live", 2, "active"),
		];
		assert.equal(line(lone, 20), "○2 → ◉ live");
		assert.equal(line([phase("one", 0, "pending")], 40), "○ one");
	});

	it("marks a back-edge after the name of its phase, on a folded run too, and the arrow still leads right", () => {
		const selfLoop = [
			phase("one", 0, "done", { successors: [1] }),
			phase("two", 1, "done", { successors: [2, 0] }),
			phase("three", 2, "pending"),
		];
		assert.equal(line(selfLoop, 40), "✓ one → ✓ two ↺ → ○ three");
		assert.equal(line(selfLoop, 20), "✓2 ↺ → ○ three");
		assert.equal(line(LINEAR, 118).includes("↺"), false);
		// A loop a phase closes on itself is marked like any other back-edge.
		const itself = [phase("loop", 0, "active", { successors: [0, 1] }), phase("next", 1, "pending")];
		assert.equal(line(itself, 40), "◉ loop ↺ → ○ next");
		assert.equal(line(LINEAR, 58), "✓3 → ◉ 修复剩余失败 → ○ 汇总并产出最终报告");
	});

	it("draws each state in its token", () => {
		assert.deepEqual(marked(graphLine(LOOP, 118)), [
			"success:✓",
			"text: ",
			"muted:调研每个改动文件",
			"dim: → ",
			"success:✓",
			"text: ",
			"muted:实现修复",
			"dim: → ",
			"success:✓",
			"text: ",
			"muted:Check that the tests still pass",
			"dim: → ",
			"accent:◉",
			"text: ",
			"accent:修复剩余失败",
			"muted: ↺",
			"dim: → ",
			"dim:○",
			"text: ",
			"dim:汇总并产出最终报告",
		]);
		const failed = [phase("one", 0, "failed", { successors: [1] }), phase("two", 1, "cached")];
		assert.deepEqual(marked(graphLine(failed, 40)), [
			"error:✗",
			"text: ",
			"error:one",
			"dim: → ",
			"muted:✓",
			"text: ",
			"muted:two",
		]);
		assert.deepEqual(marked(graphLine(LOOP, 24)), ["success:✓", "success:✓", "success:✓", "accent:◉", "dim:○"]);
	});

	it("draws the name of a done phase in text in a detail view, and in muted otherwise", () => {
		const detail = marked(graphLine(LOOP, 118, { detail: true }));
		assert.deepEqual(detail.slice(0, 3), ["success:✓", "text: ", "text:调研每个改动文件"]);
		assert.deepEqual(detail.slice(16, 20), ["dim: → ", "dim:○", "text: ", "dim:汇总并产出最终报告"]);
	});

	it("folds a run that starts cached and ends done into a done one", () => {
		const doneLast = [phase("one", 0, "cached", { successors: [1] }), phase("two", 1, "done")];
		assert.deepEqual(marked(graphLine(doneLast, 2)), ["success:✓2"]);
	});

	it("keeps a CJK name and a name with an emoji whole when it clips", () => {
		assert.equal(
			line(LONG, 118),
			"✓ 调研每个改动文… → ✓ 实现修复：把重… → ✓ Check that the … → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终…",
		);
		const emoji = [phase("🔧 修复测试并验证", 0, "active")];
		assert.equal(line(emoji, 20), "◉ 🔧 修复测试并验证");
		assert.equal(line(emoji, 10), "◉ 🔧 修复…");
		assert.equal(line(emoji, 6), "◉");
	});

	it("cleans a name to one line before it measures it", () => {
		const dirty = [phase("调研\n\u001b[31m每个改动文件", 0, "done")];
		assert.equal(line(dirty, 40), "✓ 调研 每个改动文件");
	});

	it("renders one phase on one line and nothing for none", () => {
		assert.equal(line([phase("修复 checkout", 0, "active")], 40), "◉ 修复 checkout");
		assert.deepEqual(graphLine([], 40), []);
		assert.deepEqual(graphLine([], 0), []);
		assert.deepEqual(graphLine([], -1), []);
	});

	it("ends twelve phases and thirty in a folded line, and in a strip only when nothing else fits", () => {
		assert.equal(line(THIRTY, 120), "✓27 → ◉ 收尾 → ○2");
		assert.equal(visibleWidth("✓27 → ◉ 收尾 → ○2"), 17);
		assert.equal(line(THIRTY, 17), "✓27 → ◉ 收尾 → ○2");
		assert.equal(line(THIRTY, 16), `${"✓".repeat(15)}…`);
		assert.equal(line(THIRTY, 5), `${"✓".repeat(4)}…`);
		assert.equal(line(THIRTY, 1), "…");
		assert.equal(line(THIRTY, 0), "");
		assert.equal(line(MANY, 15), `${"✓".repeat(9)}◉○○`);
		assert.equal(line(MANY, 12), `${"✓".repeat(9)}◉○○`);
		assert.equal(line(MANY, 11), `${"✓".repeat(9)}◉…`);
	});

	it("never wraps and never exceeds the width", () => {
		for (const phases of [LOOP, LINEAR, LONG, MANY, THIRTY, [phase("🔧", 0, "active")]]) {
			for (let width = 0; width <= 120; width += 1) {
				const text = line(phases, width);
				assert.ok(visibleWidth(text) <= width, `${width} columns: ${text}`);
				assert.equal(text.includes("\n"), false);
			}
		}
		assert.deepEqual(graphLine(LOOP, -1), []);
	});

	it("changes nothing in the phases it reads", () => {
		const before = JSON.stringify(LOOP);
		graphLine(LOOP, 40);
		graphRows(LOOP, 58, { planned: true });
		assert.equal(JSON.stringify(LOOP), before);
	});
});

describe("graphRows", () => {
	it("prints the sample rows of the display mockups", () => {
		assert.deepEqual(rows(LOOP, 118), [
			"┌ ✓ 调研每个改动文件                 asks 6/6 · commands 1/1",
			"├ ✓ 实现修复                         asks 3/3 · commands 1/1",
			"├ ✓ Check that the tests still pass  commands 1/1 · 3 rounds",
			"├ ◉ 修复剩余失败                     asks 2/4 · 1 failed · 2 rounds",
			"│ ↺ Check that the tests still pass",
			"└ ○ 汇总并产出最终报告               asks 0/1",
		]);
	});

	it("shows totals only in a planned graph, the form of the confirmation dialog", () => {
		assert.deepEqual(rows(LOOP, 117, true), [
			"┌ ✓ 调研每个改动文件                 asks 6 · commands 1",
			"├ ✓ 实现修复                         asks 3 · commands 1",
			"├ ✓ Check that the tests still pass  commands 1",
			"├ ◉ 修复剩余失败                     asks 4",
			"│ ↺ Check that the tests still pass",
			"└ ○ 汇总并产出最终报告               asks 1",
		]);
	});

	it("narrows the name column so the counts fit, and clips a wide character never in half", () => {
		assert.deepEqual(rows(LOOP, 58), [
			"┌ ✓ 调研每个改动文件        asks 6/6 · commands 1/1",
			"├ ✓ 实现修复                asks 3/3 · commands 1/1",
			"├ ✓ Check that the tests …  commands 1/1 · 3 rounds",
			"├ ◉ 修复剩余失败            asks 2/4 · 1 failed · 2 rounds",
			"│ ↺ Check that the tests still pass",
			"└ ○ 汇总并产出最终报告      asks 0/1",
		]);
	});

	it("drops the counts before a name is clipped below 12 columns", () => {
		// With counts of 30 columns the names keep 12 at 48 columns; one less drops the counts and every name is whole.
		const narrow = rows(LOOP, 48);
		assert.deepEqual(narrow, [
			`┌ ✓ 调研每个改…   asks 6/6 · commands 1/1`,
			`├ ✓ 实现修复      asks 3/3 · commands 1/1`,
			"├ ✓ Check that …  commands 1/1 · 3 rounds",
			"├ ◉ 修复剩余失败  asks 2/4 · 1 failed · 2 rounds",
			"│ ↺ Check that the tests still pass",
			"└ ○ 汇总并产出…   asks 0/1",
		]);
		assert.equal(visibleWidth(narrow[0]), 41);
		assert.equal(visibleWidth(narrow[3]), 48);
		for (const row of narrow) {
			assert.ok(visibleWidth(row) <= 48, row);
		}
		assert.deepEqual(rows(LOOP, 47), [
			"┌ ✓ 调研每个改动文件",
			"├ ✓ 实现修复",
			"├ ✓ Check that the tests still pass",
			"├ ◉ 修复剩余失败",
			"│ ↺ Check that the tests still pass",
			"└ ○ 汇总并产出最终报告",
		]);
	});

	it("keeps the counts beside short names, where no name needs protecting", () => {
		const short = [
			phase("导出", 0, "done", { asks: { done: 2, total: 2 }, successors: [1] }),
			phase("校验", 1, "active", { commands: { done: 0, total: 1 } }),
		];
		assert.deepEqual(rows(short, 22), ["┌ ✓ 导出  asks 2/2", "└ ◉ 校验  commands 0/1"]);
		assert.deepEqual(rows(short, 29), ["┌ ✓ 导出  asks 2/2", "└ ◉ 校验  commands 0/1"]);
		// Without room for the counts they go, and the names are left alone.
		assert.deepEqual(rows(short, 21), ["┌ ✓ 导出", "└ ◉ 校验"]);
	});

	it("annotates every edge that does not lead to the next row", () => {
		const skips = [
			phase("a", 0, "done", { successors: [1, 3] }),
			phase("b", 1, "active", { successors: [2, 0] }),
			phase("c", 2, "pending", { successors: [3] }),
			phase("d", 3, "pending"),
		];
		assert.deepEqual(rows(skips, 40), ["┌ ✓ a", "│ → d", "├ ◉ b", "│ ↺ a", "├ ○ c", "└ ○ d"]);
		assert.deepEqual(marked(graphRows(skips, 40)[1]), ["borderMuted:│ ", "dim:→ d"]);
		assert.deepEqual(marked(graphRows(skips, 40)[3]), ["borderMuted:│ ", "muted:↺ a"]);
		// An edge to a phase that does not exist is not drawn.
		assert.deepEqual(rows([phase("a", 0, "done", { successors: [7] })], 40), ["─ ✓ a"]);
	});

	it("annotates a loop a phase closes on itself", () => {
		const selfLoop = [phase("fix", 0, "active", { successors: [0, 1] }), phase("verify", 1, "pending")];
		assert.deepEqual(rows(selfLoop, 40), ["┌ ◉ fix", "│ ↺ fix", "└ ○ verify"]);
	});

	it("ends no row in blank columns: a phase without counts is not padded", () => {
		const mixed = [
			phase("fix", 0, "done", { asks: { done: 1, total: 1 }, successors: [1] }),
			phase("a much longer name", 1, "done", { successors: [2] }),
			phase("a longer name still", 2, "done", { commands: { done: 0, total: 1 } }),
		];
		// The name column is as wide as the longest name; the row of the phase without counts ends at its own name.
		const column = visibleWidth("a longer name still");
		assert.deepEqual(rows(mixed, 80), [
			`┌ ✓ fix${" ".repeat(column - visibleWidth("fix") + 2)}asks 1/1`,
			"├ ✓ a much longer name",
			`└ ✓ a longer name still  commands 0/1`,
		]);
	});

	it("uses a dash for a single phase and no rows for none", () => {
		assert.deepEqual(rows([phase("收尾", 0, "active")], 40), ["─ ◉ 收尾"]);
		assert.deepEqual(graphRows([], 40), []);
		assert.deepEqual(graphRows([], 0), []);
	});

	it("draws the rail, the states, and the failures in their tokens", () => {
		const markedRows = graphRows(LOOP, 118).map(marked);
		assert.deepEqual(markedRows[0], [
			"borderMuted:┌ ",
			"success:✓",
			"text: ",
			`text:${"调研每个改动文件"}${" ".repeat(15)}`,
			"text:  ",
			"muted:asks 6/6",
			"dim: · ",
			"muted:commands 1/1",
		]);
		assert.deepEqual(markedRows[3].slice(0, 4), ["borderMuted:├ ", "accent:◉", "text: ", `accent:修复剩余失败${" ".repeat(19)}`]);
		assert.deepEqual(markedRows[3].slice(4), [
			"text:  ",
			"muted:asks 2/4",
			"dim: · ",
			"error:1 failed",
			"dim: · ",
			"muted:2 rounds",
		]);
		assert.deepEqual(markedRows[4], ["borderMuted:│ ", "muted:↺ Check that the tests still pass"]);
		assert.deepEqual(markedRows[5].slice(0, 4), ["borderMuted:└ ", "dim:○", "text: ", `dim:汇总并产出最终报告${" ".repeat(13)}`]);
		// A cached name steps back like a done one outside a detail view.
		const cached = graphRows([phase("old", 0, "cached", { asks: { done: 1, total: 1 } })], 40).map(marked);
		assert.deepEqual(cached[0], ["borderMuted:─ ", "muted:✓", "text: ", "muted:old", "text:  ", "muted:asks 1/1"]);
	});

	it("never exceeds the width", () => {
		for (const phases of [LOOP, LONG, MANY, THIRTY, [phase("🔧", 0, "failed")]]) {
			for (const planned of [false, true]) {
				for (let width = 0; width <= 120; width += 1) {
					for (const row of graphRows(phases, width, { planned })) {
						const text = spanText(row);
						assert.ok(visibleWidth(text) <= width, `${width} columns: ${text}`);
					}
				}
			}
		}
	});

	it("shows the rounds only when a phase repeated and the failures only when there are some", () => {
		const plain = [phase("a", 0, "done", { asks: { done: 1, total: 1 } })];
		assert.deepEqual(rows(plain, 40), ["─ ✓ a  asks 1/1"]);
		const repeated = [phase("a", 0, "done", { asks: { done: 1, total: 1 }, rounds: 4, failed: 3 })];
		assert.deepEqual(rows(repeated, 40), ["─ ✓ a  asks 1/1 · 3 failed · 4 rounds"]);
	});
});
