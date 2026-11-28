import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Theme } from "@earendil-works/pi-coding-agent";
import { type KeyId, replaceControlCharacters, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
	ConfirmDialog,
	type ConfirmResult,
	clipTail,
	confirmDialogFactory,
	dialogHeight,
	hintLine,
	type KeySource,
	keyText,
	optionLines,
	painterOf,
	scriptBody,
	scrollWindow,
	summaryBody,
	wrapSpans,
} from "../tui/confirm.ts";
import { type Painter, type Span, span, spanText, type Token } from "../tui/format.ts";
import type { PhaseView, PlanView } from "../tui/view.ts";

/** The draft of the fixture, as the display mockups print it. */
const DRAFT = "~/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/fix-checkout-7f3a.workflow.ts";

/** The instruction of the fourth line of the script, longer than any width a test uses. */
const LONG_ASK = `await ask(scout, ${"'a very long instruction. '".repeat(8)}});`;

/** The script of the fixture: four lines, an empty one among them. */
const SCRIPT = ["await phase('调研每个改动文件');", "const scout = agent('scout');", "", LONG_ASK];

/** The five phases of the fixture: the fourth loops back to the third. */
function phase(index: number, name: string, asks: number, commands: number, successors: number[]): PhaseView {
	return {
		index,
		name,
		state: "pending",
		asks: { done: 0, total: asks },
		commands: { done: 0, total: commands },
		failed: 0,
		rounds: 0,
		successors,
	};
}

const PHASES: PhaseView[] = [
	phase(0, "调研每个改动文件", 6, 1, [1]),
	phase(1, "实现修复", 3, 1, [2]),
	phase(2, "Check that the tests still pass", 0, 1, [3]),
	phase(3, "修复剩余失败", 4, 0, [2, 4]),
	phase(4, "汇总并产出最终报告", 1, 0, []),
];

/** What the new run will do: the numbers of every display mockup. */
function plan(extra: Partial<PlanView> = {}): PlanView {
	return {
		name: "修复 checkout 失败的测试",
		source: { kind: "script", label: DRAFT },
		script: { text: SCRIPT.join("\n"), path: DRAFT },
		phases: PHASES,
		agents: 4,
		asks: 14,
		commands: 3,
		commandSet: ["npm test", "npx tsc --noEmit", "git status --porcelain"],
		model: "zai-coding-cn/glm-5.3",
		maxConcurrency: 8,
		tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
		mcp: false,
		budgets: { timeout: { used: 0, limit: 1_800_000 }, toolCalls: { used: 0, limit: undefined }, cost: { used: 0, limit: 2 } },
		definitions: [],
		warnings: ["the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it"],
		...extra,
	};
}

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
const SENT: Partial<Record<KeyId, string>> = {
	up: "\x1b[A",
	down: "\x1b[B",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	enter: "\r",
	escape: "\x1b",
	"ctrl+c": "\x03",
	"ctrl+o": "\x0f",
	"ctrl+t": "\x14",
	"ctrl+x": "\x18",
};

/** The keys pi binds by default to the bindings the dialog matches. */
const DEFAULT_KEYS: Record<string, KeyId[]> = {
	"tui.select.up": ["up"],
	"tui.select.down": ["down"],
	"tui.select.pageUp": ["pageUp"],
	"tui.select.pageDown": ["pageDown"],
	"tui.select.confirm": ["enter"],
	"tui.select.cancel": ["escape", "ctrl+c"],
	"app.tools.expand": ["ctrl+o"],
};

/**
 * A keybinding manager written by hand: the keys a binding has, and a match when the terminal
 * sent one of them. `bindings` replaces the keys of a binding, as the configuration of a user would.
 */
function fakeKeys(bindings: Record<string, KeyId[]> = {}): KeySource {
	const table = { ...DEFAULT_KEYS, ...bindings };
	return {
		getKeys: (keybinding) => table[keybinding] ?? [],
		matches: (data, keybinding) => (table[keybinding] ?? []).some((key) => SENT[key] === data),
	};
}

/** The text of the lines of a layout. */
const texts = (lines: readonly (readonly Span[])[]): string[] => lines.map((line) => spanText(line));

/** Every span of one line of a layout, as `token:text`, with a star for a bold span. */
function marked(lines: readonly (readonly Span[])[], index: number): string[] {
	return (lines[index] ?? []).map((piece) => `${piece.token}:${piece.text}${piece.bold ? "*" : ""}`);
}

/** The lines a dialog painted, without their escape codes. */
const shown = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

/** A dialog on a rig the test moves by hand: no clock, no terminal, no store. */
interface Rig {
	dialog: ConfirmDialog;
	/** The rows of the terminal, which a test changes to resize it. */
	terminal: { rows: number };
	/** What the dialog answered pi, in order. */
	answers: ConfirmResult[];
	/** The frames the dialog asked for after a key. */
	frames: number;
	/** Every call of the highlighter: the code and the language. */
	highlights: [string, string][];
}

function rig(options: { plan?: PlanView; rows?: number; painter?: Painter; keys?: KeySource; signal?: AbortSignal } = {}): Rig {
	const state: Rig = {
		dialog: undefined as unknown as ConfirmDialog,
		terminal: { rows: options.rows ?? 40 },
		answers: [],
		frames: 0,
		highlights: [],
	};
	state.dialog = new ConfirmDialog(
		options.painter ?? PLAIN,
		options.plan ?? plan(),
		options.keys ?? fakeKeys(),
		{
			rows: () => state.terminal.rows,
			// The first word of every line comes back in red, as a highlighter colors a keyword.
			highlight: (code, lang) => {
				state.highlights.push([code, lang]);
				return code.split("\n").map((line) => line.replace(/^\S+/, (word) => `\x1b[31m${word}\x1b[39m`));
			},
			requestRender: () => {
				state.frames += 1;
			},
		},
		(result) => state.answers.push(result),
		options.signal,
	);
	return state;
}

describe("summaryBody", () => {
	it("lays the summary out as the mockup of the document, at 120 columns", () => {
		assert.deepEqual(texts(summaryBody(plan(), 120)), [
			` draft ${DRAFT}`,
			"",
			" ┌ ○ 调研每个改动文件                 asks 6 · commands 1",
			" ├ ○ 实现修复                         asks 3 · commands 1",
			" ├ ○ Check that the tests still pass  commands 1",
			" ├ ○ 修复剩余失败                     asks 4",
			" │ ↺ Check that the tests still pass",
			" └ ○ 汇总并产出最终报告               asks 1",
			"",
			" Will run    4 subagents · 14 asks · 3 commands",
			" Commands    npm test",
			"             npx tsc --noEmit",
			"             git status --porcelain",
			" Concurrency 8 asks at a time",
			" Model       zai-coding-cn/glm-5.3 · MCP off",
			" Tools       read, bash, edit, write, grep, find, ls",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			" Warning     the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it",
			"",
		]);
	});

	it("names the agent definitions the run reads, each with where it was read from, between the tools and the budgets", () => {
		const definitions = [
			{ name: "reviewer", scope: "project" as const },
			{ name: "implementer", scope: "user" as const },
		];
		const lines = texts(summaryBody(plan({ definitions }), 120));
		assert.deepEqual(lines.slice(15, 18), [
			" Tools       read, bash, edit, write, grep, find, ls",
			" Agents      reviewer (project), implementer (user)",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
		]);
		// The label is muted and the value is text, like every other fact.
		assert.deepEqual(marked(summaryBody(plan({ definitions }), 120), 16), [
			"muted: Agents      ",
			"text:reviewer (project), implementer (user)",
		]);
		// The dialog is a line taller for it.
		assert.equal(
			dialogHeight(plan({ definitions }), { width: 120, rows: 40 }),
			dialogHeight(plan(), { width: 120, rows: 40 }) + 1,
		);
	});

	it("wraps a long list of agents under itself, and goes inline below 48 columns", () => {
		const definitions = [
			{ name: "reviewer", scope: "project" as const },
			{ name: "implementer", scope: "user" as const },
			{ name: "tester", scope: "user" as const },
		];
		const lines = texts(summaryBody(plan({ definitions, warnings: [] }), 60));
		const at = lines.findIndex((line) => line.startsWith(" Agents      "));
		assert.deepEqual(lines.slice(at, at + 2), [
			" Agents      reviewer (project), implementer (user), tester",
			"             (user)",
		]);
		const inline = texts(summaryBody(plan({ definitions, warnings: [] }), 47));
		const here = inline.findIndex((line) => line.startsWith(" Agents: "));
		assert.deepEqual(inline.slice(here, here + 2), [
			" Agents: reviewer (project), implementer",
			"         (user), tester (user)",
		]);
	});

	it("has no line of agents when the run reads no definition", () => {
		const lines = texts(summaryBody(plan(), 120));
		assert.equal(
			lines.some((line) => line.includes("Agents")),
			false,
		);
		assert.deepEqual(lines.slice(15, 17), [
			" Tools       read, bash, edit, write, grep, find, ls",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
		]);
	});

	it("draws the label in muted, the separators in dim, the values in text, and the warning in warning", () => {
		const lines = summaryBody(plan(), 120);
		assert.deepEqual(marked(lines, 9), [
			"muted: Will run    ",
			"text:4 subagents",
			"dim: · ",
			"text:14 asks",
			"dim: · ",
			"text:3 commands",
		]);
		assert.deepEqual(marked(lines, 10), ["muted: Commands    ", "text:npm test"]);
		assert.deepEqual(marked(lines, 11), ["text:             ", "text:npx tsc --noEmit"]);
		assert.deepEqual(marked(lines, 16), [
			"muted: Budgets     ",
			"text:30m timeout",
			"dim: · ",
			"muted:tool calls unlimited",
			"dim: · ",
			"text:$2.00 max cost",
		]);
		assert.deepEqual(marked(lines, 17), [
			"muted: Warning     ",
			"warning:the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it",
		]);
	});

	it("wraps a value under itself at 80 columns and at 60, and never past the width", () => {
		for (const width of [80, 60, 40]) {
			for (const line of summaryBody(plan(), width)) {
				assert.ok(visibleWidth(spanText(line)) <= width, `${width} columns: ${JSON.stringify(spanText(line))}`);
			}
		}
		assert.deepEqual(texts(summaryBody(plan(), 80)).slice(17), [
			" Warning     the loop Check that the tests still pass → 修复剩余失败 has no",
			"             fixed bound; only the budgets stop it",
			"",
		]);
		assert.deepEqual(texts(summaryBody(plan(), 60)).slice(16), [
			" Budgets     30m timeout · tool calls unlimited · $2.00 max",
			"             cost",
			" Warning     the loop Check that the tests still pass → 修复",
			"             剩余失败 has no fixed bound; only the budgets",
			"             stop it",
			"",
		]);
	});

	it("puts the label inline below 48 columns and wraps the value under where it started", () => {
		const lines = texts(summaryBody(plan({ warnings: [] }), 40));
		assert.deepEqual(lines.slice(9), [
			" Will run: 4 subagents · 14 asks · 3",
			"           commands",
			" Commands: npm test",
			"           npx tsc --noEmit",
			"           git status --porcelain",
			" Concurrency: 8 asks at a time",
			" Model: zai-coding-cn/glm-5.3 · MCP off",
			" Tools: read, bash, edit, write, grep,",
			"        find, ls",
			" Budgets: 30m timeout · tool calls",
			"          unlimited · $2.00 max cost",
			"",
		]);
	});

	it("never folds the command set: one row per command, and a long command wraps under itself", () => {
		const lines = texts(
			summaryBody(
				plan({ commands: 2, commandSet: ["npm test -- --runInBand", "npx tsc --noEmit --strict --skipLibCheck false"] }),
				44,
			),
		);
		assert.deepEqual(lines.slice(9, 15), [
			" Will run: 4 subagents · 14 asks · 2",
			"           commands",
			" Commands: npm test -- --runInBand",
			"           npx tsc --noEmit --strict",
			"           --skipLibCheck false",
			" Concurrency: 8 asks at a time",
		]);
	});

	it("leaves the commands out of the counts when the run makes none, and counts one in the singular", () => {
		const none = texts(summaryBody(plan({ agents: 1, asks: 1, commands: 0, commandSet: [] }), 120));
		assert.equal(none[9], " Will run    1 subagent · 1 ask");
		assert.equal(none[10], " Concurrency 8 asks at a time");
		const one = texts(summaryBody(plan({ commands: 1, commandSet: ["ls"], maxConcurrency: 1 }), 120));
		assert.deepEqual(one.slice(9, 12), [
			" Will run    4 subagents · 14 asks · 1 command",
			" Commands    ls",
			" Concurrency 1 ask at a time",
		]);
	});

	it("reads a limit a subagent has, says what is unlimited, and warns when nothing limits the run", () => {
		const budgets = (timeout?: number, toolCalls?: number, cost?: number): PlanView["budgets"] => ({
			timeout: { used: 0, limit: timeout },
			toolCalls: { used: 0, limit: toolCalls },
			cost: { used: 0, limit: cost },
		});
		/** The line of the budgets of the plan, and nothing else. */
		const budgetLine = (value: PlanView["budgets"], width = 120): Span[] => {
			const lines = summaryBody(plan({ budgets: value, warnings: [] }), width);
			return lines[lines.length - 2] ?? [];
		};
		assert.deepEqual(marked([budgetLine(budgets(undefined, 200, undefined))], 0), [
			"muted: Budgets     ",
			"muted:no timeout",
			"dim: · ",
			"text:200 tool calls per ask",
			"dim: · ",
			"muted:no cost limit",
		]);
		assert.equal(
			spanText(budgetLine(budgets(600_000, 1, 0.004))),
			" Budgets     10m timeout · 1 tool call per ask · $0.004 max cost",
		);
		assert.deepEqual(marked([budgetLine(budgets(61_000, undefined, 2))], 0).slice(0, 3), [
			"muted: Budgets     ",
			"text:1m timeout",
			"dim: · ",
		]);
		assert.deepEqual(marked([budgetLine(budgets(30_000))], 0).slice(0, 2), ["muted: Budgets     ", "text:<1m timeout"]);
		assert.deepEqual(marked([budgetLine(budgets())], 0), ["muted: Budgets     ", "warning:none"]);
	});

	it("lists under the budgets each subagent that sets a limit of its own: 10m per ask, 200 tool calls per ask", () => {
		const agentLimits = [
			{ name: "scout", timeoutMs: 600_000, maxToolCalls: 200 },
			{ name: "reviewer", maxToolCalls: 40 },
			{ name: "writer", timeoutMs: 1_800_000 },
		];
		const lines = summaryBody(plan({ agentLimits, warnings: [] }), 120);
		// The summary ends with a blank line, which the four rows of the budgets come before.
		assert.deepEqual(texts(lines).slice(-5, -1), [
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			"             scout: 10m per ask · 200 tool calls per ask",
			"             reviewer: 40 tool calls per ask",
			"             writer: 30m per ask",
		]);
		// Each row is a value in text with dim separators, starting under the value of the first row as the commands do.
		assert.deepEqual(marked(lines, lines.length - 4), [
			"text:             ",
			"text:scout: ",
			"text:10m per ask",
			"dim: · ",
			"text:200 tool calls per ask",
		]);
		// Below 48 columns the label goes inline, and every row starts under the first value and wraps there.
		const narrow = texts(summaryBody(plan({ agentLimits, warnings: [] }), 47));
		const at = narrow.findIndex((line) => line.startsWith(" Budgets: "));
		assert.deepEqual(narrow.slice(at, at + 6), [
			" Budgets: 30m timeout · tool calls unlimited ·",
			"          $2.00 max cost",
			"          scout: 10m per ask · 200 tool calls",
			"          per ask",
			"          reviewer: 40 tool calls per ask",
			"          writer: 30m per ask",
		]);
		// The dialog is a line taller for each of them.
		assert.equal(
			dialogHeight(plan({ agentLimits }), { width: 120, rows: 40 }),
			dialogHeight(plan(), { width: 120, rows: 40 }) + 3,
		);
		// Where the run sets no limit and a subagent does, the warning says that it is the run that has none.
		const unbounded = {
			timeout: { used: 0, limit: undefined },
			toolCalls: { used: 0, limit: undefined },
			cost: { used: 0, limit: undefined },
		};
		const limited = summaryBody(plan({ budgets: unbounded, agentLimits, warnings: [] }), 120);
		assert.deepEqual(marked(limited, limited.length - 5), ["muted: Budgets     ", "warning:none of the run"]);
	});

	it("names the session model, says whether MCP is on, and says none when a subagent has no tools", () => {
		const lines = texts(summaryBody(plan({ model: "", mcp: true, tools: [] }), 120));
		assert.equal(lines[14], " Model       session model · MCP on");
		assert.equal(lines[15], " Tools       none");
	});

	it("names the source by its kind, and keeps the tail of a path that is too long", () => {
		assert.equal(texts(summaryBody(plan({ source: { kind: "saved", label: "修复 checkout" } }), 120))[0], " saved 修复 checkout");
		assert.equal(
			texts(summaryBody(plan({ source: { kind: "path", label: "src/fix.workflow.ts" } }), 120))[0],
			" script src/fix.workflow.ts",
		);
		assert.equal(
			texts(summaryBody(plan({ source: { kind: "delegate", label: "/runs/wf-1/effective.ts" } }), 120))[0],
			" script /runs/wf-1/effective.ts",
		);
		assert.equal(texts(summaryBody(plan(), 48))[0], " draft …low/drafts/fix-checkout-7f3a.workflow.ts");
	});

	it("draws no graph row without a phase, and one rail row for a single phase", () => {
		assert.deepEqual(texts(summaryBody(plan({ phases: [] }), 120)).slice(0, 3), [
			` draft ${DRAFT}`,
			"",
			" Will run    4 subagents · 14 asks · 3 commands",
		]);
		assert.equal(texts(summaryBody(plan({ phases: [phase(0, "汇总", 1, 0, [])] }), 120))[2], " ─ ○ 汇总  asks 1");
	});

	it("cleans what the model wrote: one line, no escape sequence, no control character", () => {
		const dirty = plan({
			commandSet: ["npm\u0007 test\t--silent", "git\u001b[31m status"],
			tools: ["read", "write\r\nbash"],
			warnings: ["a loop \u001b[2mhas no bound\u202e"],
			model: "glm\u000b-5.3",
		});
		for (const piece of summaryBody(dirty, 120).flat()) {
			assert.equal(stripTerminalSequences(piece.text), piece.text);
			assert.equal(replaceControlCharacters(piece.text), piece.text);
		}
		assert.deepEqual(texts(summaryBody(dirty, 120)).slice(10, 17), [
			" Commands    npm test --silent",
			"             git status",
			" Concurrency 8 asks at a time",
			" Model       glm -5.3 · MCP off",
			" Tools       read, write bash",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			" Warning     a loop has no bound",
		]);
	});

	it("keeps a CJK name and a name with an emoji whole while it clips", () => {
		const wide = plan({ phases: [phase(0, "🚧 修复 checkout 失败的测试并验证", 1, 0, []), phase(1, "普通阶段", 2, 0, [])] });
		for (const width of [120, 80, 60, 30]) {
			for (const line of summaryBody(wide, width)) {
				const text = spanText(line);
				assert.ok(visibleWidth(text) <= width, `${width} columns: ${JSON.stringify(text)}`);
				assert.equal(text.includes("\uFFFD"), false);
			}
		}
		assert.deepEqual(texts(summaryBody(wide, 120)).slice(2, 4), [
			" ┌ ○ 🚧 修复 checkout 失败的测试并验证  asks 1",
			" └ ○ 普通阶段                           asks 2",
		]);
		assert.deepEqual(texts(summaryBody(wide, 30)).slice(2, 4), [
			" ┌ ○ 🚧 修复 checkout…  asks 1",
			" └ ○ 普通阶段           asks 2",
		]);
	});
});

describe("dialogHeight", () => {
	it("is the height of the whole summary, with eight lines of frame around its body", () => {
		assert.equal(summaryBody(plan(), 120).length, 19);
		assert.equal(dialogHeight(plan(), { width: 120, rows: 40 }), 27);
		assert.equal(dialogHeight(plan(), { width: 60, rows: 40 }), 30);
	});

	it("is never less than 14 and never more than rows - 2", () => {
		assert.equal(dialogHeight(plan(), { width: 120, rows: 20 }), 18);
		assert.equal(dialogHeight(plan(), { width: 120, rows: 17 }), 15);
		assert.equal(dialogHeight(plan(), { width: 120, rows: 16 }), 14);
		// A plan with little to say is still 18 lines of its own, and drops to 14 only where the terminal asks for it.
		const small = plan({ phases: [phase(0, "汇总", 1, 0, [])], commandSet: [], warnings: [] });
		assert.equal(dialogHeight(small, { width: 120, rows: 40 }), 18);
		assert.equal(dialogHeight(small, { width: 120, rows: 16 }), 14);
	});

	it("lets the upper bound win where the terminal has fewer than 16 rows, and reads rows that are not a number as 16", () => {
		assert.equal(dialogHeight(plan(), { width: 120, rows: 10 }), 8);
		assert.equal(dialogHeight(plan(), { width: 120, rows: Number.NaN }), 14);
	});
});

describe("scriptBody", () => {
	it("puts every line behind the gutter, clips a long line, and leaves an empty line as the gutter alone", () => {
		const lines = scriptBody(ESCAPES, ["const a = 1;", "", "x".repeat(50)], 20);
		assert.deepEqual(shown(lines), [" │ const a = 1;", " │ ", " │ xxxxxxxxxxxxxxxx…"]);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 20, JSON.stringify(line));
		}
		assert.ok(lines[0]?.includes("\x1b[38;5;11m│ \x1b[39m"));
	});

	it("keeps the colors a highlighter put in, and closes them before the ellipsis", () => {
		const lines = scriptBody(PLAIN, ["\x1b[31mawait phase\x1b[39m('调研每个改动文件');"], 16);
		assert.equal(lines[0], " │ \x1b[31mawait phase\x1b[39m(\x1b[0m…\x1b[0m");
		assert.equal(visibleWidth(lines[0] ?? ""), 16);
	});
});

describe("optionLines", () => {
	it("lists the three options with the marker in accent on the selected one", () => {
		assert.deepEqual(texts(optionLines(0)), [" ▸ Approve and start", "   Reject", "   View script"]);
		assert.deepEqual(marked(optionLines(1), 1), ["text: ", "accent:▸ Reject"]);
		assert.deepEqual(marked(optionLines(2), 0), ["text:   Approve and start"]);
	});
});

describe("hintLine", () => {
	const line = (keys: KeySource, below = 0, width = 120, script = false): string =>
		spanText(hintLine(keys, { below, width, script }));

	it("names the keys of each binding as pi prints them", () => {
		assert.equal(line(fakeKeys()), " ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o script");
		assert.deepEqual(marked([hintLine(fakeKeys(), { below: 0, width: 120, script: false })], 0), [
			"text: ",
			"dim:↑↓",
			"muted: navigate",
			"text:  ",
			"dim:enter",
			"muted: select",
			"text:  ",
			"dim:escape/ctrl+c",
			"muted: reject",
			"text:  ",
			"dim:ctrl+o",
			"muted: script",
		]);
	});

	it("reads the keys the user configured, and leaves out a binding that has none", () => {
		const rebound = fakeKeys({ "app.tools.expand": ["ctrl+t"], "tui.select.cancel": ["ctrl+x"] });
		assert.equal(line(rebound), " ↑↓ navigate  enter select  ctrl+x reject  ctrl+t script");
		assert.equal(line(fakeKeys({ "app.tools.expand": [] })), " ↑↓ navigate  enter select  escape/ctrl+c reject");
		const letters = fakeKeys({ "tui.select.up": ["ctrl+k"], "tui.select.down": ["ctrl+j"] });
		assert.equal(line(letters), " ctrl+k/ctrl+j navigate  enter select  escape/ctrl+c reject  ctrl+o script");
		assert.equal(keyText(fakeKeys({ "tui.select.pageUp": ["pageUp", "shift+up"] }), "tui.select.pageUp"), "pageUp/shift+up");
	});

	it("starts with how many lines are below, in warning, and describes confirm as showing the rest", () => {
		assert.equal(line(fakeKeys(), 6), " 6 lines below  ↑↓ navigate  enter show the rest  escape/ctrl+c reject  ctrl+o script");
		assert.equal(line(fakeKeys(), 1), " 1 line below  ↑↓ navigate  enter show the rest  escape/ctrl+c reject  ctrl+o script");
		assert.deepEqual(marked([hintLine(fakeKeys(), { below: 6, width: 120, script: false })], 0).slice(0, 5), [
			"text: ",
			"warning:6 lines below",
			"text:  ",
			"dim:↑↓",
			"muted: navigate",
		]);
	});

	it("describes expand as returning to the summary in the script view", () => {
		assert.equal(
			line(fakeKeys(), 6, 120, true),
			" 6 lines below  ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o summary",
		);
	});

	it("drops the descriptions when the line does not fit, and clips what is left", () => {
		assert.equal(line(fakeKeys(), 0, 63), " ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o script");
		assert.equal(line(fakeKeys(), 0, 62), " ↑↓/enter/escape/ctrl+o");
		assert.equal(line(fakeKeys(), 6, 40), " 6 lines below  ↑↓/enter/escape/ctrl+o");
		assert.equal(line(fakeKeys(), 0, 22), " ↑↓/enter/escape/ctrl…");
	});
});

describe("wrapSpans", () => {
	it("wraps at word boundaries, a long word by its characters, and CJK text anywhere", () => {
		const spans = [
			span("text", "the loop 修复剩余失败 has no fixed bound"),
			span("dim", " · "),
			span("text", "only the budgets stop it"),
		];
		assert.deepEqual(texts(wrapSpans(spans, 20)), [
			"the loop 修复剩余失",
			"败 has no fixed",
			"bound · only the",
			"budgets stop it",
		]);
		assert.deepEqual(texts(wrapSpans([span("text", "abcdefghij klmnopqrstuv")], 8)), ["abcdefgh", "ij", "klmnopqr", "stuv"]);
	});

	it("gives every line the tokens of the spans that reach it, and never a line wider than the width", () => {
		const lines = wrapSpans(
			[span("warning", "a warning that is long enough to wrap"), span("dim", " · "), span("error", "1 failed")],
			24,
		);
		assert.deepEqual(
			lines.map((wrapped) => wrapped.map((piece) => `${piece.token}:${piece.text}`)),
			[["warning:a warning that is long"], ["warning:enough to wrap", "dim: · ", "error:1"], ["error:failed"]],
		);
		for (const wrapped of lines) {
			assert.ok(visibleWidth(spanText(wrapped)) <= 24);
		}
	});

	it("returns one empty line for an empty line", () => {
		assert.deepEqual(wrapSpans([], 10), [[]]);
		assert.deepEqual(wrapSpans([span("text", "")], 10), [[]]);
	});
});

describe("clipTail", () => {
	it("keeps a text that fits, and the end of one that does not behind an ellipsis", () => {
		assert.equal(clipTail("drafts/fix.workflow.ts", 40), "drafts/fix.workflow.ts");
		assert.equal(clipTail("/Users/ning/x/drafts/fix.workflow.ts", 23), "…drafts/fix.workflow.ts");
		assert.equal(clipTail("/Users/ning/x/drafts/fix.workflow.ts", 1), "…");
		assert.equal(clipTail("/Users/ning/x/drafts/fix.workflow.ts", 0), "");
	});

	it("never splits a wide character, even a column short", () => {
		assert.equal(clipTail("调研每个改动文件的路径", 8), "…的路径");
		assert.equal(clipTail("修复", 2), "…");
	});
});

describe("scrollWindow", () => {
	it("shows the whole body when it fits, so nothing is left out", () => {
		assert.deepEqual(scrollWindow(5, 0, 10), { start: 0, end: 5, above: 0, below: 0 });
		assert.deepEqual(scrollWindow(0, 0, 10), { start: 0, end: 0, above: 0, below: 0 });
	});

	it("gives a line to the marker of what is below", () => {
		assert.deepEqual(scrollWindow(19, 0, 10), { start: 0, end: 9, above: 0, below: 10 });
		assert.deepEqual(scrollWindow(10, 0, 6), { start: 0, end: 5, above: 0, below: 5 });
	});

	it("gives a line to each marker in the middle, and shows the end for a top past it", () => {
		assert.deepEqual(scrollWindow(10, 3, 6), { start: 3, end: 7, above: 3, below: 3 });
		assert.deepEqual(scrollWindow(10, Number.POSITIVE_INFINITY, 6), { start: 5, end: 10, above: 5, below: 0 });
		assert.deepEqual(scrollWindow(10, 9, 6), { start: 5, end: 10, above: 5, below: 0 });
		assert.deepEqual(scrollWindow(10, -4, 6), { start: 0, end: 5, above: 0, below: 5 });
	});

	it("always shows one line, whatever the window", () => {
		assert.deepEqual(scrollWindow(10, 4, 1), { start: 4, end: 5, above: 4, below: 5 });
		assert.deepEqual(scrollWindow(10, 4, 2), { start: 4, end: 5, above: 4, below: 5 });
		assert.deepEqual(scrollWindow(3, 0, 2), { start: 0, end: 1, above: 0, below: 2 });
	});
});

describe("ConfirmDialog", () => {
	it("frames the body with rules, the title, the options, and the hints, as the mockup of the document", () => {
		assert.deepEqual(rig().dialog.render(120), [
			"─".repeat(120),
			" Run workflow: 修复 checkout 失败的测试",
			...texts(summaryBody(plan(), 120)),
			" ▸ Approve and start",
			"   Reject",
			"   View script",
			"",
			" ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o script",
			"─".repeat(120),
		]);
	});

	it("renders at 120, 80, and 60 columns, and no line is wider than the width", () => {
		const state = rig({ painter: ESCAPES });
		for (const width of [120, 80, 60]) {
			const lines = state.dialog.render(width);
			assert.equal(lines.length, dialogHeight(plan(), { width, rows: 40 }));
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `${width} columns: ${JSON.stringify(line)}`);
				assert.equal(line.includes("\n"), false);
			}
			assert.equal(shown(lines)[1], " Run workflow: 修复 checkout 失败的测试");
			assert.equal(shown(lines).at(-1), "─".repeat(width));
		}
		assert.ok(state.dialog.render(120)[1]?.startsWith("\x1b[38;5;5m \x1b[39m\x1b[1m\x1b[38;5;1mRun workflow"));
		assert.ok(state.dialog.render(120)[0]?.startsWith("\x1b[38;5;10m────"));
	});

	it("draws the title in accent and bold, and clips its end at the width", () => {
		assert.equal(
			rig({ painter: MARKED }).dialog.render(120)[1],
			"<text> </><b><accent>Run workflow: 修复 checkout 失败的测试</></b>",
		);
		// The padding is its own span, and the ellipsis stays inside the title with its color.
		assert.equal(rig().dialog.render(30)[1], " Run workflow: 修复 checkout …");
		assert.equal(
			rig({ painter: ESCAPES }).dialog.render(30)[1],
			"\x1b[38;5;5m \x1b[39m\x1b[1m\x1b[38;5;1mRun workflow: 修复 checkout …\x1b[39m\x1b[22m",
		);
	});

	it("keeps a CJK name with an emoji whole, and no line is wider than the width", () => {
		const state = rig({ plan: plan({ name: "🚧 修复 checkout 失败的测试" }), painter: ESCAPES });
		for (const width of [120, 80, 60]) {
			for (const line of state.dialog.render(width)) {
				assert.ok(visibleWidth(line) <= width, `${width} columns: ${JSON.stringify(line)}`);
			}
		}
		assert.equal(shown(state.dialog.render(60))[1], " Run workflow: 🚧 修复 checkout 失败的测试");
	});

	it("hands out the same lines while nothing changed, and new ones after a key", () => {
		const state = rig();
		const first = state.dialog.render(120);
		assert.equal(state.dialog.render(120), first);
		state.dialog.handleInput("\x1b[B");
		const second = state.dialog.render(120);
		assert.notEqual(second, first);
		assert.equal(state.dialog.render(120), second);
		assert.equal(state.frames, 1);
	});

	it("clamps its height to 14 and keeps it while the marker moves, the body scrolls, and the view changes", () => {
		const state = rig({ rows: 16 });
		assert.equal(state.dialog.render(120).length, 14);
		state.dialog.handleInput("\x1b[B");
		state.dialog.handleInput("\x1b[6~");
		state.dialog.handleInput("\x0f");
		assert.equal(state.dialog.render(120).length, 14);
		state.terminal.rows = 30;
		assert.equal(state.dialog.render(120).length, 27);
	});

	it("scrolls the body as one block, marking what it leaves out", () => {
		const state = rig({ rows: 20 });
		const lines = shown(state.dialog.render(120));
		assert.equal(lines.length, 18);
		assert.equal(lines[2], ` draft ${DRAFT}`);
		assert.equal(lines[10], "");
		assert.equal(lines[11], " ↓ 10 more");
		assert.equal(lines[12], " ▸ Approve and start");
		assert.equal(lines.at(-2), " 10 lines below  ↑↓ navigate  enter show the rest  escape/ctrl+c reject  ctrl+o script");
		state.dialog.handleInput("\x1b[6~");
		const paged = shown(state.dialog.render(120));
		assert.equal(paged[2], " ↑ 8 above");
		assert.equal(paged[3], "");
		assert.equal(paged[4], " Will run    4 subagents · 14 asks · 3 commands");
		assert.equal(paged[10], " Tools       read, bash, edit, write, grep, find, ls");
		assert.equal(paged[11], " ↓ 3 more");
		state.dialog.handleInput("\x1b[5~");
		assert.equal(shown(state.dialog.render(120))[2], ` draft ${DRAFT}`);
	});

	it("scrolls to the end on the first confirm while the body is clipped, and approves on the next", () => {
		const state = rig({ rows: 20 });
		state.dialog.render(120);
		state.dialog.handleInput("\r");
		assert.deepEqual(state.answers, []);
		const lines = shown(state.dialog.render(120));
		assert.equal(lines[2], " ↑ 10 above");
		assert.equal(lines[3], " Commands    npm test");
		assert.equal(
			lines[10],
			" Warning     the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it",
		);
		assert.equal(lines[11], "");
		assert.equal(lines.at(-2), " ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o script");
		state.dialog.handleInput("\r");
		assert.deepEqual(state.answers, ["approved"]);
	});

	it("approves at once when the whole summary is on screen", () => {
		const state = rig({ rows: 40 });
		state.dialog.render(120);
		state.dialog.handleInput("\r");
		assert.deepEqual(state.answers, ["approved"]);
	});

	it("approves on no single letter, and such a key changes nothing", () => {
		for (const key of ["y", "Y", "a", "p", "o", " ", "\t", "?", "\x7f", "j", "\n"]) {
			const state = rig();
			const before = state.dialog.render(120);
			state.dialog.handleInput(key);
			assert.deepEqual(state.answers, [], JSON.stringify(key));
			assert.equal(state.dialog.render(120), before, JSON.stringify(key));
			assert.equal(state.frames, 0, JSON.stringify(key));
		}
	});

	it("rejects on cancel, and on confirm over Reject", () => {
		for (const cancel of ["\x1b", "\x03"]) {
			const state = rig();
			state.dialog.render(120);
			state.dialog.handleInput(cancel);
			assert.deepEqual(state.answers, ["rejected"], JSON.stringify(cancel));
		}
		const chosen = rig();
		chosen.dialog.render(120);
		chosen.dialog.handleInput("\x1b[B");
		chosen.dialog.handleInput("\r");
		assert.deepEqual(chosen.answers, ["rejected"]);
	});

	it("moves the marker with up and down and stops at both ends", () => {
		const state = rig();
		state.dialog.handleInput("\x1b[B");
		state.dialog.handleInput("\x1b[B");
		state.dialog.handleInput("\x1b[B");
		assert.deepEqual(shown(state.dialog.render(120)).slice(21, 24), ["   Approve and start", "   Reject", " ▸ View script"]);
		state.dialog.handleInput("\x1b[A");
		state.dialog.handleInput("\x1b[A");
		state.dialog.handleInput("\x1b[A");
		assert.deepEqual(shown(state.dialog.render(120)).slice(21, 24), [" ▸ Approve and start", "   Reject", "   View script"]);
	});

	it("shows the script behind app.tools.expand, at the same height and with the options on the same rows", () => {
		const state = rig();
		const summary = state.dialog.render(120);
		state.dialog.handleInput("\x0f");
		const script = shown(state.dialog.render(120));
		assert.equal(script.length, summary.length);
		assert.deepEqual(script.slice(2, 6), [
			" │ await phase('调研每个改动文件');",
			" │ const scout = agent('scout');",
			" │ ",
			` │ ${LONG_ASK.slice(0, 116)}…`,
		]);
		assert.deepEqual(
			script.slice(6, 21),
			Array.from({ length: 15 }, () => ""),
		);
		assert.deepEqual(script.slice(21, 25), shown(summary).slice(21, 25));
		assert.equal(script.at(-1), "─".repeat(120));
		assert.equal(script.at(-2), " ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o summary");
		assert.deepEqual(state.highlights, [[SCRIPT.join("\n"), "typescript"]]);
	});

	it("hands the highlighter a source whose escapes are gone: a script cannot act on the terminal", () => {
		const hostile = ["const banner = '\x1b]0;pwned\x07';", "await phase('\x1b[31mred\x1b[0m');"].join("\n");
		const state = rig({ plan: plan({ script: { text: hostile, path: DRAFT } }) });
		state.dialog.handleInput("\x0f");
		const lines = state.dialog.render(120);
		// The highlighter saw the source with the sequences gone, not the source as it was written.
		assert.deepEqual(state.highlights, [["const banner = '';\nawait phase('red');", "typescript"]]);
		assert.deepEqual(shown(lines).slice(2, 4), [" │ const banner = '';", " │ await phase('red');"]);
		// Nothing the source embedded reaches the painted lines: no window title, no color of its own.
		for (const line of lines) {
			assert.equal(line.includes("\x07"), false, JSON.stringify(line));
			assert.equal(line.includes("pwned"), false, JSON.stringify(line));
		}
	});

	it("returns from the script behind app.tools.expand and behind confirm on View script", () => {
		const state = rig();
		const summary = state.dialog.render(120);
		state.dialog.handleInput("\x0f");
		state.dialog.handleInput("\x0f");
		assert.deepEqual(shown(state.dialog.render(120)), shown(summary));
		state.dialog.handleInput("\x1b[B");
		state.dialog.handleInput("\x1b[B");
		state.dialog.handleInput("\r");
		assert.equal(shown(state.dialog.render(120))[2], " │ await phase('调研每个改动文件');");
		state.dialog.handleInput("\r");
		// The marker stays where it was: the body is back, and the same option is still selected.
		assert.deepEqual(shown(state.dialog.render(120)).slice(0, 21), shown(summary).slice(0, 21));
	});

	it("paints the script with the colors the highlighter put in, inside the width", () => {
		const state = rig({ painter: ESCAPES });
		state.dialog.handleInput("\x0f");
		const lines = state.dialog.render(60);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 60, JSON.stringify(line));
		}
		assert.ok(lines[2]?.includes("\x1b[38;5;11m│ \x1b[39m\x1b[31mawait\x1b[39m phase('调研每个改动文件');"));
		assert.equal(shown(lines)[2], " │ await phase('调研每个改动文件');");
	});

	it("starts nothing from the script view: confirm on Approve and start goes back to the summary", () => {
		const state = rig({ rows: 20 });
		state.dialog.render(120);
		state.dialog.handleInput("\x0f");
		state.dialog.handleInput("\r");
		assert.deepEqual(state.answers, []);
		const lines = shown(state.dialog.render(120));
		assert.equal(lines[2], ` draft ${DRAFT}`);
		assert.equal(lines.at(-2), " 10 lines below  ↑↓ navigate  enter show the rest  escape/ctrl+c reject  ctrl+o script");
		state.dialog.handleInput("\r");
		state.dialog.handleInput("\r");
		assert.deepEqual(state.answers, ["approved"]);
	});

	it("rejects from the script view on cancel and on confirm over Reject", () => {
		const state = rig();
		state.dialog.handleInput("\x0f");
		state.dialog.handleInput("\x1b");
		assert.deepEqual(state.answers, ["rejected"]);
		const chosen = rig();
		chosen.dialog.handleInput("\x0f");
		chosen.dialog.handleInput("\x1b[B");
		chosen.dialog.handleInput("\r");
		assert.deepEqual(chosen.answers, ["rejected"]);
	});

	it("pages the script on its own, and keeps the scroll of the summary while the script is open", () => {
		const state = rig({ rows: 20 });
		state.dialog.render(120);
		state.dialog.handleInput("\x1b[6~");
		state.dialog.handleInput("\x0f");
		state.dialog.handleInput("\x1b[6~");
		state.dialog.handleInput("\x1b[5~");
		assert.equal(shown(state.dialog.render(120))[2], " │ await phase('调研每个改动文件');");
		state.dialog.handleInput("\x0f");
		assert.equal(shown(state.dialog.render(120))[2], " ↑ 8 above");
	});

	it("pages a long script and marks what it leaves out", () => {
		const code = Array.from({ length: 80 }, (_, index) => `line ${index + 1}`);
		const dialog = new ConfirmDialog(
			PLAIN,
			plan({ script: { text: code.join("\n"), path: DRAFT } }),
			fakeKeys(),
			{ rows: () => 60, highlight: () => code, requestRender: () => {} },
			() => {},
		);
		dialog.handleInput("\x0f");
		const lines = shown(dialog.render(120));
		assert.equal(lines.length, 27);
		assert.equal(lines[2], " │ line 1");
		assert.equal(lines[19], " │ line 18");
		assert.equal(lines[20], " ↓ 62 more");
		assert.equal(lines.at(-2), " 62 lines below  ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o summary");
		dialog.handleInput("\x1b[B");
		dialog.handleInput("\x1b[6~");
		const paged = shown(dialog.render(120));
		assert.equal(paged[2], " ↑ 17 above");
		assert.equal(paged[3], " │ line 18");
		assert.equal(paged[19], " │ line 34");
		assert.equal(paged[20], " ↓ 46 more");
	});

	it("highlights the script once, and again after invalidate, as a theme change asks for", () => {
		const state = rig();
		state.dialog.handleInput("\x0f");
		state.dialog.render(120);
		state.dialog.render(80);
		state.dialog.handleInput("\x1b[B");
		state.dialog.render(80);
		assert.equal(state.highlights.length, 1);
		state.dialog.invalidate();
		state.dialog.render(80);
		assert.equal(state.highlights.length, 2);
	});

	it("drops what it painted on invalidate", () => {
		const state = rig();
		const before = state.dialog.render(120);
		state.dialog.invalidate();
		assert.notEqual(state.dialog.render(120), before);
	});

	it("answers once, and takes no key after it answered", () => {
		const state = rig();
		state.dialog.render(120);
		state.dialog.handleInput("\r");
		state.dialog.handleInput("\r");
		state.dialog.handleInput("\x1b");
		assert.deepEqual(state.answers, ["approved"]);
		assert.equal(state.frames, 0);
	});

	it("closes as a rejection when the call that opened it is aborted, so it can never approve a run after that", () => {
		const controller = new AbortController();
		const state = rig({ signal: controller.signal });
		state.dialog.render(120);
		// The user pressed Esc on the tool call: nothing it asked for may start once its turn is over.
		controller.abort();
		assert.deepEqual(state.answers, ["rejected"]);
		// Enter on Approve and start, which is what the dialog was left on, does nothing any more.
		state.dialog.handleInput("\r");
		state.dialog.handleInput("\x1b");
		assert.deepEqual(state.answers, ["rejected"]);
		assert.equal(state.frames, 0);
	});

	it("closes from any view and any scroll when the call is aborted, and only once", () => {
		const controller = new AbortController();
		const state = rig({ signal: controller.signal, rows: 16 });
		state.dialog.render(80);
		state.dialog.handleInput("\x1b[6~");
		state.dialog.handleInput("\x0f");
		controller.abort();
		controller.abort();
		assert.deepEqual(state.answers, ["rejected"]);
	});

	it("answers a rejection at once when the call was aborted before the dialog was mounted", () => {
		const controller = new AbortController();
		controller.abort();
		// pi mounts nothing of a dialog that answered before its factory returned.
		assert.deepEqual(rig({ signal: controller.signal }).answers, ["rejected"]);
	});

	it("stops listening to the signal once it is disposed of, as pi disposes of it on a reload without an answer", () => {
		const controller = new AbortController();
		const state = rig({ signal: controller.signal });
		state.dialog.render(120);
		state.dialog.dispose();
		controller.abort();
		// A dialog pi already took down must not answer later: pi would restore what the editor held before it.
		assert.deepEqual(state.answers, []);
	});

	it("heeds no signal when the call that opened it gave none", () => {
		const state = rig();
		state.dialog.render(120);
		state.dialog.dispose();
		state.dialog.handleInput("\r");
		assert.deepEqual(state.answers, ["approved"]);
	});

	it("matches keys with the keybindings it was given, not with those of pi", () => {
		const state = rig({ keys: fakeKeys({ "app.tools.expand": ["ctrl+t"], "tui.select.confirm": ["ctrl+x"] }) });
		state.dialog.render(120);
		state.dialog.handleInput("\x0f");
		assert.equal(shown(state.dialog.render(120))[2], ` draft ${DRAFT}`);
		state.dialog.handleInput("\x14");
		assert.equal(shown(state.dialog.render(120))[2], " │ await phase('调研每个改动文件');");
		state.dialog.handleInput("\r");
		assert.deepEqual(state.answers, []);
		state.dialog.handleInput("\x18");
		state.dialog.handleInput("\x18");
		assert.deepEqual(state.answers, ["approved"]);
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

describe("painterOf", () => {
	it("is where the theme of pi becomes the painter every surface takes", () => {
		const theme = piDarkTheme();
		const painter = painterOf(theme);
		assert.equal(painter.fg("error", "✗"), theme.fg("error", "✗"));
		assert.equal(painter.bold("x"), theme.bold("x"));
		assert.notEqual(painter.fg("error", "✗"), painter.fg("success", "✗"));
	});
});

describe("confirmDialogFactory", () => {
	it("reads the rows from the terminal of pi, paints with its theme, and asks its TUI for a frame", () => {
		const terminal = { rows: 20 };
		let frames = 0;
		const highlights: [string, string][] = [];
		const tui = { terminal, requestRender: () => void frames++ };
		const answers: ConfirmResult[] = [];
		const theme = piDarkTheme();
		const dialog = confirmDialogFactory({
			plan: plan(),
			highlight: (code, lang) => {
				highlights.push([code, lang]);
				return code.split("\n").map((line) => theme.fg("syntaxKeyword", line));
			},
		})(tui, theme, fakeKeys(), (result) => answers.push(result));
		const lines = dialog.render(120);
		assert.equal(lines.length, 18);
		// The rule is drawn in the token `border` of the theme, exactly as the theme paints it.
		assert.equal(lines[0], theme.fg("border", "─".repeat(120)));
		assert.equal(shown(lines)[1], " Run workflow: 修复 checkout 失败的测试");
		assert.ok(lines[1]?.includes(theme.fg("accent", "Run workflow: 修复 checkout 失败的测试")));
		dialog.handleInput("\x0f");
		assert.equal(frames, 1);
		assert.deepEqual(highlights, []);
		const script = dialog.render(120);
		assert.deepEqual(highlights, [[SCRIPT.join("\n"), "typescript"]]);
		assert.ok(script[2]?.includes(theme.fg("syntaxKeyword", "await phase('调研每个改动文件');")));
		dialog.handleInput("\x0f");
		dialog.handleInput("\r");
		dialog.handleInput("\r");
		assert.deepEqual(answers, ["approved"]);
	});

	it("hands the signal of the call to the dialog it mounts", () => {
		const controller = new AbortController();
		const answers: ConfirmResult[] = [];
		const dialog = confirmDialogFactory({
			plan: plan(),
			highlight: (code) => code.split("\n"),
			signal: controller.signal,
		})({ terminal: { rows: 20 }, requestRender: () => undefined }, piDarkTheme(), fakeKeys(), (result) => answers.push(result));
		dialog.render(120);
		controller.abort();
		assert.deepEqual(answers, ["rejected"]);
	});
});
