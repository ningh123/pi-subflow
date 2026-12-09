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
	dropLastCharacter,
	hintLine,
	type KeySource,
	keyText,
	modelPickerBody,
	modelRow,
	optionLines,
	painterOf,
	pickerView,
	scriptBody,
	scrollWindow,
	summaryBody,
	type ThinkingLevels,
	thinkingBody,
	thinkingView,
	topKeeping,
	typedText,
	wrapSpans,
} from "../tui/confirm.ts";
import { clipSpans, type Painter, type Span, span, spanText, type Token } from "../tui/format.ts";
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
		models: [],
		thinking: "high",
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
	backspace: "\x7f",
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
	"tui.editor.deleteCharBackward": ["backspace"],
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
	/** Every model the user picked, in order; `undefined` is the entry that keeps what the run names. */
	overrides: (string | undefined)[];
	/** Every thinking level the user picked, in order; `undefined` is the entry that keeps what the definitions and the session name. */
	thinkingPicks: (string | undefined)[];
}

function rig(
	options: {
		plan?: PlanView;
		rows?: number;
		painter?: Painter;
		keys?: KeySource;
		signal?: AbortSignal;
		models?: readonly string[];
		thinkingLevels?: ThinkingLevels;
	} = {},
): Rig {
	const state: Rig = {
		dialog: undefined as unknown as ConfirmDialog,
		terminal: { rows: options.rows ?? 40 },
		answers: [],
		frames: 0,
		highlights: [],
		overrides: [],
		thinkingPicks: [],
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
			...(options.models === undefined ? {} : { models: options.models }),
			...(options.thinkingLevels === undefined ? {} : { thinkingLevels: options.thinkingLevels }),
			onModelOverride: (model) => {
				state.overrides.push(model);
			},
			onThinkingOverride: (level) => {
				state.thinkingPicks.push(level);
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
			" Tools       read, bash, edit, write, grep, find, ls · MCP off",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			" Model       zai-coding-cn/glm-5.3 · high",
			" Warning     the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it",
			"",
		]);
	});

	it("names the model of the session as such, and the model alone where nothing names a level", () => {
		const lines = texts(summaryBody(plan({ model: "", thinking: "" }), 120));
		assert.equal(lines[16], " Model       the model of the session");
		// A model the user picked over what the run names is the model in effect.
		assert.equal(texts(summaryBody(plan({ modelOverride: "openai/gpt-5" }), 120))[16], " Model       openai/gpt-5 · high");
	});

	it("marks the row of the model when told to: the marker where the padding was, the value in its column, the row in accent", () => {
		const plain = summaryBody(plan(), 120);
		const markedSummary = summaryBody(plan(), 120, "model");
		// The same lines, as many and where: the summary keeps its height wherever the marker stands.
		assert.equal(markedSummary.length, plain.length);
		assert.deepEqual(texts(markedSummary).slice(0, 16), texts(plain).slice(0, 16));
		assert.deepEqual(texts(markedSummary).slice(17), texts(plain).slice(17));
		assert.equal(texts(markedSummary)[16], "▸ Model      zai-coding-cn/glm-5.3 · high");
		assert.deepEqual(marked(markedSummary, 16), [
			"accent:▸ Model      ",
			"accent:zai-coding-cn/glm-5.3",
			"accent: · ",
			"accent:high",
		]);
		// The rest of the summary keeps its tokens: the rail of the graph is where it was.
		assert.deepEqual(marked(markedSummary, 2).slice(0, 2), ["text: ", "borderMuted:┌ "]);
		assert.equal(modelRow(plan(), 120), 16);
	});

	it("keeps the lines of a row of the model that wraps, marked or not, and clips the marker inline where the label has no space to give", () => {
		const long = plan({ model: "acme/a-model-id-long-enough-that-the-row-wraps-at-sixty-columns", warnings: [] });
		for (const width of [120, 60, 47, 40]) {
			const plain = summaryBody(long, width);
			const markedSummary = summaryBody(long, width, "model");
			// The row of the model is the last fact: its lines run from its row to the blank line that closes the summary.
			const at = modelRow(long, width);
			const rows = plain.length - 1 - at;
			assert.equal(markedSummary.length, plain.length, `${width} columns`);
			assert.deepEqual(texts(markedSummary).slice(0, at), texts(plain).slice(0, at), `${width} columns`);
			assert.deepEqual(texts(markedSummary).slice(at + rows), texts(plain).slice(at + rows), `${width} columns`);
			for (const line of markedSummary.slice(at, at + rows)) {
				assert.ok(
					line.every((piece) => piece.token === "accent"),
					`${width} columns: ${JSON.stringify(spanText(line))}`,
				);
				assert.ok(visibleWidth(spanText(line)) <= width, `${width} columns: ${JSON.stringify(spanText(line))}`);
			}
			const first = spanText(markedSummary[at] ?? []);
			const whole = spanText(plain[at] ?? []);
			if (width < 48) {
				// Inline, the label has no padding to give up: the marker pushes the row one column right, and the line is clipped.
				assert.equal(
					first,
					spanText(clipSpans([span("text", "▸"), ...(plain[at] ?? [])], width)),
					`${width} columns: ${JSON.stringify(first)}`,
				);
				assert.equal(first.slice(0, 9), "▸ Model: ");
			} else {
				// The marker takes the place of the padding and a space of the label, so the value starts where it does unmarked.
				assert.equal(first.slice(13), whole.slice(13), `${width} columns`);
				assert.equal(first.slice(0, 13), "▸ Model      ");
			}
			assert.deepEqual(texts(markedSummary).slice(at + 1, at + rows), texts(plain).slice(at + 1, at + rows), `${width} columns`);
		}
		assert.equal(modelRow(plan(), 120), 16);
		// At 40 columns the label goes inline and the tools and the budgets wrap: the row is nine lines further down the head.
		assert.equal(modelRow(plan(), 40), 9 + 10);
		// Without the graph the facts start right after the source line: the seven lines before the row of the model follow it.
		assert.equal(modelRow(plan({ phases: [], warnings: [] }), 120), 2 + 7);
	});

	it("names the agent definitions the run reads, each with where it was read from, between the tools and the budgets", () => {
		const definitions = [
			{ name: "reviewer", scope: "project" as const },
			{ name: "implementer", scope: "user" as const },
		];
		const lines = texts(summaryBody(plan({ definitions }), 120));
		assert.deepEqual(lines.slice(14, 17), [
			" Tools       read, bash, edit, write, grep, find, ls · MCP off",
			" Agents      reviewer (project), implementer (user)",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
		]);
		// The label is muted and the value is text, like every other fact.
		assert.deepEqual(marked(summaryBody(plan({ definitions }), 120), 15), [
			"muted: Agents      ",
			"text:reviewer (project), implementer (user)",
		]);
		// The dialog is a line taller for it.
		assert.equal(
			dialogHeight(plan({ definitions }), { width: 120, rows: 40 }),
			dialogHeight(plan(), { width: 120, rows: 40 }) + 1,
		);
	});

	it("lists the models the script and the definitions name, and marks the ones the user picked over", () => {
		const models = [
			{ source: "script" as const, model: "openai/gpt-5" },
			{ source: "definition" as const, name: "reviewer", model: "anthropic/claude-opus-4-1" },
		];
		const at = (lines: readonly string[]): number => lines.findIndex((line) => line.startsWith(" Models      "));
		const named = texts(summaryBody(plan({ models }), 120));
		assert.deepEqual(named.slice(at(named), at(named) + 2), [
			" Models      openai/gpt-5 · named by the script",
			"             anthropic/claude-opus-4-1 · named by the definition reviewer",
		]);
		// The row of a model is muted where it says who names it, and a model the user picked over is a warning.
		assert.deepEqual(marked(summaryBody(plan({ models }), 120), at(named)), [
			"muted: Models      ",
			"text:openai/gpt-5",
			"dim: · ",
			"muted:named by the script",
		]);
		const chosen = texts(summaryBody(plan({ models, modelOverride: "openai/gpt-5" }), 120));
		assert.deepEqual(chosen.slice(at(chosen), at(chosen) + 2), [
			" Models      openai/gpt-5 · named by the script · overridden",
			"             anthropic/claude-opus-4-1 · named by the definition reviewer · overridden",
		]);
		// The models named come after the budgets, and the row of the model in effect closes on them and says what the run runs on.
		assert.equal(chosen[at(chosen) - 1], " Budgets     30m timeout · tool calls unlimited · $2.00 max cost");
		assert.deepEqual(chosen.slice(at(chosen) + 2, at(chosen) + 4), [
			" Model       openai/gpt-5 · high",
			" Warning     the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it",
		]);
		// A script that names no model has no such fact: the row of the model alone says what the run runs on.
		assert.equal(
			texts(summaryBody(plan(), 120)).some((line) => line.includes(" Models ")),
			false,
		);
		assert.equal(texts(summaryBody(plan(), 120))[16], " Model       zai-coding-cn/glm-5.3 · high");
	});

	it("lists the thinking levels the definitions name, and marks them overridden under a pick; a definition that names none has no line", () => {
		const definitions = [
			{ name: "reviewer", scope: "project" as const, thinking: "max" },
			{ name: "writer", scope: "user" as const },
		];
		const at = (lines: readonly string[]): number => lines.findIndex((line) => line.startsWith(" Thinking    "));
		const named = texts(summaryBody(plan({ definitions }), 120));
		assert.deepEqual(named.slice(at(named), at(named) + 2), [
			" Thinking    max · named by the definition reviewer",
			" Model       zai-coding-cn/glm-5.3 · high",
		]);
		assert.deepEqual(marked(summaryBody(plan({ definitions }), 120), at(named)), [
			"muted: Thinking    ",
			"text:max",
			"dim: · ",
			"muted:named by the definition reviewer",
		]);
		const chosen = texts(summaryBody(plan({ definitions, thinkingOverride: "high" }), 120));
		assert.equal(chosen[at(chosen)], " Thinking    max · named by the definition reviewer · overridden");
		// No definition names one: no line, and the level of the run is on the row of the model alone, right after the budgets.
		const unnamed = texts(summaryBody(plan({ definitions: [definitions[1] ?? { name: "x", scope: "user" as const }] }), 120));
		assert.equal(
			unnamed.some((line) => line.includes("Thinking")),
			false,
		);
		const model = unnamed.findIndex((line) => line.startsWith(" Model "));
		assert.deepEqual(unnamed.slice(model - 1, model + 1), [
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			" Model       zai-coding-cn/glm-5.3 · high",
		]);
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
		assert.deepEqual(lines.slice(14, 16), [
			" Tools       read, bash, edit, write, grep, find, ls · MCP off",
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
		assert.deepEqual(marked(lines, 15), [
			"muted: Budgets     ",
			"text:30m timeout",
			"dim: · ",
			"muted:tool calls unlimited",
			"dim: · ",
			"text:$2.00 max cost",
		]);
		// The row of the model is a fact like the others: its label muted, the model and the level in text.
		assert.deepEqual(marked(lines, 16), ["muted: Model       ", "text:zai-coding-cn/glm-5.3", "dim: · ", "text:high"]);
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
		assert.deepEqual(texts(summaryBody(plan(), 80)).slice(14), [
			" Tools       read, bash, edit, write, grep, find, ls · MCP off",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			" Model       zai-coding-cn/glm-5.3 · high",
			" Warning     the loop Check that the tests still pass → 修复剩余失败 has no",
			"             fixed bound; only the budgets stop it",
			"",
		]);
		assert.deepEqual(texts(summaryBody(plan(), 60)).slice(14), [
			" Tools       read, bash, edit, write, grep, find, ls · MCP",
			"             off",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max",
			"             cost",
			" Model       zai-coding-cn/glm-5.3 · high",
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
			" Tools: read, bash, edit, write, grep,",
			"        find, ls · MCP off",
			" Budgets: 30m timeout · tool calls",
			"          unlimited · $2.00 max cost",
			" Model: zai-coding-cn/glm-5.3 · high",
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
		/** The line of the budgets of the plan, and nothing else: the summary ends in the row of the model and a blank line. */
		const budgetLine = (value: PlanView["budgets"], width = 120): Span[] =>
			summaryBody(plan({ budgets: value, warnings: [] }), width).find((line) => spanText(line).startsWith(" Budgets")) ?? [];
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
		// The four rows of the budgets come before the row of the model and the blank line that closes the summary.
		const budgets = texts(lines).findIndex((line) => line.startsWith(" Budgets     "));
		assert.deepEqual(texts(lines).slice(budgets, budgets + 5), [
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			"             scout: 10m per ask · 200 tool calls per ask",
			"             reviewer: 40 tool calls per ask",
			"             writer: 30m per ask",
			" Model       zai-coding-cn/glm-5.3 · high",
		]);
		// Each row is a value in text with dim separators, starting under the value of the first row as the commands do.
		assert.deepEqual(marked(lines, budgets + 1), [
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
		const budget = limited.findIndex((line) => spanText(line).startsWith(" Budgets"));
		assert.deepEqual(marked(limited, budget), ["muted: Budgets     ", "warning:none of the run"]);
	});

	it("says whether MCP is on beside the tools, and says none when a subagent has no tools", () => {
		const lines = texts(summaryBody(plan({ model: "", mcp: true, tools: [] }), 120));
		assert.equal(lines[14], " Tools       none · MCP on");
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
		// The model the run uses is the row of the model of the summary, which cleans it the same way, marked or not.
		const model = (marked?: "model"): string =>
			texts(summaryBody(dirty, 120, marked)).find((line) => /^ ?▸? Model {6}/.test(line)) ?? "";
		assert.equal(model(), " Model       glm -5.3 · high");
		assert.equal(model("model"), "▸ Model      glm -5.3 · high");
		assert.deepEqual(texts(summaryBody(dirty, 120)).slice(10, 17), [
			" Commands    npm test --silent",
			"             git status",
			" Concurrency 8 asks at a time",
			" Tools       read, write bash · MCP off",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			" Model       glm -5.3 · high",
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
		assert.equal(dialogHeight(plan(), { width: 60, rows: 40 }), 31);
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

describe("modelPickerBody", () => {
	const MODELS = ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "acme/fast"];

	it("says what the pick means, names the thinking level first, keeps what the run names, lists the models of the session, and marks the row told", () => {
		const body = modelPickerBody(plan(), MODELS, "", "high", 3, 120);
		assert.deepEqual(texts(body), [
			" Model for every subagent",
			" Every subagent runs on the model you pick, whatever the script and the definitions name.",
			"",
			"   Thinking  high",
			"   Keep zai-coding-cn/glm-5.3",
			"   anthropic/claude-sonnet-4-5",
			" ▸ openai/gpt-5",
			"   acme/fast",
			"",
		]);
		// The title is accent and bold, the sentence muted, and the marker of the row accent.
		assert.deepEqual(marked(body, 0), ["text: ", "accent:Model for every subagent*"]);
		assert.deepEqual(marked(body, 1), [
			"muted: Every subagent runs on the model you pick, whatever the script and the definitions name.",
		]);
		assert.deepEqual(marked(body, 6), ["text: ", "accent:▸ ", "text:openai/gpt-5"]);
		assert.deepEqual(marked(body, 5), ["text:   ", "text:anthropic/claude-sonnet-4-5"]);
		// With no level to name, the row says only what it opens.
		assert.equal(texts(modelPickerBody(plan({ thinking: "" }), MODELS, "", "", 1, 120))[3], "   Thinking");
	});

	it("names the models of the script and the definitions on the row that keeps, and the model of the session when there is none", () => {
		const models = [
			{ source: "script" as const, model: "openai/gpt-5" },
			{ source: "definition" as const, name: "reviewer", model: "anthropic/claude-opus-4-1" },
		];
		assert.equal(
			spanText(modelPickerBody(plan({ models }), MODELS, "", "high", 1, 120)[4] ?? []),
			" ▸ Keep openai/gpt-5, anthropic/claude-opus-4-1",
		);
		assert.equal(
			spanText(modelPickerBody(plan({ model: "" }), MODELS, "", "high", 1, 120)[4] ?? []),
			" ▸ Keep the model of the session",
		);
	});

	it("clips a long row to the width, and says so where the session offers no model", () => {
		const long = ["acme/a-model-whose-id-goes-on-for-longer-than-a-narrow-terminal-has-columns"];
		const narrow = modelPickerBody(plan(), long, "", "high", 2, 40);
		assert.equal(visibleWidth(spanText(narrow[5] ?? [])), 40);
		assert.ok(spanText(narrow[5] ?? []).endsWith("…"));
		assert.deepEqual(texts(modelPickerBody(plan(), [], "", "high", 0, 120)), [
			" Model for every subagent",
			" Every subagent runs on the model you pick, whatever the script and the definitions name.",
			"",
			" ▸ Thinking  high",
			"   Keep zai-coding-cn/glm-5.3",
			" No other model is listed for this session.",
			"",
		]);
	});

	it("replaces the sentence with what was typed for a filter, lists only the models that match it, and keeps the thinking row", () => {
		const body = modelPickerBody(plan(), MODELS, "gpt", "high", 0, 120);
		assert.deepEqual(texts(body), [" Model for every subagent", " Filter  gpt", "", " ▸ Thinking  high", "   openai/gpt-5", ""]);
		assert.deepEqual(marked(body, 1), ["text: ", "muted:Filter  ", "accent:gpt"]);
		// Every token of the filter has to match, and the best match comes first.
		assert.deepEqual(texts(modelPickerBody(plan(), MODELS, "claude 4", "high", 1, 120)).slice(3, 6), [
			"   Thinking  high",
			" ▸ anthropic/claude-sonnet-4-5",
			"",
		]);
		// A filter leaves the row that keeps out of the list, so what the marker is on is a model that was typed for.
		const every = texts(modelPickerBody(plan(), MODELS, "a", "high", 0, 120));
		assert.equal(
			every.some((line) => line.includes("Keep")),
			false,
		);
		assert.equal(every.length, 3 + 1 + 3 + 1);
	});

	it("says so where the filter matches no model, and keeps the thinking row over the notice", () => {
		assert.deepEqual(texts(modelPickerBody(plan(), MODELS, "zzz", "high", 0, 120)), [
			" Model for every subagent",
			" Filter  zzz",
			"",
			" ▸ Thinking  high",
			" No model matches this filter.",
			"",
		]);
	});
});

describe("pickerView", () => {
	const MODELS = ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "acme/fast"];

	it("names the thinking level first without a filter, then the row that keeps, then the models in the order the session lists them", () => {
		const view = pickerView(plan(), MODELS, "", "high");
		assert.deepEqual(
			view.entries.map((entry) => entry.kind),
			["thinking", "keep", "model", "model", "model"],
		);
		assert.deepEqual(
			view.entries.map((entry) => [entry.label, entry.detail]),
			[["Thinking", "high"], ["Keep zai-coding-cn/glm-5.3", undefined], ...MODELS.map((model) => [model, undefined])],
		);
		assert.equal(view.entries[0]?.value, undefined);
		assert.equal(view.entries[1]?.value, undefined);
		assert.equal(view.entries[2]?.value, "anthropic/claude-sonnet-4-5");
		assert.deepEqual(view.notice, undefined);
	});

	it("orders what a filter matches by how well it matches, names no row that keeps, and never leaves the thinking row out", () => {
		assert.deepEqual(
			pickerView(plan(), MODELS, "claude", "high").entries.map((entry) => entry.kind),
			["thinking", "model"],
		);
		// Tokens are separated by a space or a slash, and every token has to match.
		assert.deepEqual(
			pickerView(plan(), MODELS, "acme fast", "high").entries.map((entry) => entry.value),
			[undefined, "acme/fast"],
		);
		const narrowed = pickerView(plan(), MODELS, "gpt", "low");
		assert.deepEqual(
			narrowed.entries.map((entry) => [entry.label, entry.detail]),
			[
				["Thinking", "low"],
				["openai/gpt-5", undefined],
			],
		);
		const none = pickerView(plan(), MODELS, "zzz", "high");
		assert.deepEqual(
			none.entries.map((entry) => entry.kind),
			["thinking"],
		);
		assert.equal(none.notice, "No model matches this filter.");
	});

	it("counts the lines of the body as the body has them, a filter or a notice included", () => {
		const cases: [readonly string[], string][] = [
			[[], ""],
			[MODELS, ""],
			[MODELS, "gpt"],
			[MODELS, "zzz"],
		];
		for (const [models, query] of cases) {
			assert.equal(
				pickerView(plan(), models, query, "high").lines,
				modelPickerBody(plan(), models, query, "high", 0, 120).length,
				`${query || "no filter"} over ${models.length} models`,
			);
		}
		const many = Array.from({ length: 40 }, (_, index) => `acme/m${index}`);
		assert.equal(pickerView(plan(), many, "", "high").lines, 46);
		const narrowed = pickerView(plan(), many, "acme/m1", "high");
		assert.equal(narrowed.entries.length, 14);
		assert.equal(narrowed.lines, 3 + 14 + 1);
	});
});

describe("thinkingView", () => {
	const LEVELS = ["off", "minimal", "low", "medium", "high"];

	it("lists the entry that keeps first, then the levels in the order of the ladder, and counts the lines of the body", () => {
		const view = thinkingView(LEVELS, "");
		assert.deepEqual(
			view.entries.map((entry) => [entry.kind, entry.label, entry.value]),
			[
				["keep", "default", undefined],
				["level", "off", "off"],
				["level", "minimal", "minimal"],
				["level", "low", "low"],
				["level", "medium", "medium"],
				["level", "high", "high"],
			],
		);
		assert.equal(view.lines, 3 + 6 + 1);
		assert.equal(view.lines, thinkingBody("acme/m", LEVELS, "", undefined, 0, 120).length);
	});

	it("narrows the levels to those that match a filter and keeps the entry that keeps, and says so where none matches", () => {
		const view = thinkingView(LEVELS, "lo");
		assert.deepEqual(
			view.entries.map((entry) => entry.label),
			["default", "low"],
		);
		assert.equal(view.notice, undefined);
		const none = thinkingView(LEVELS, "zzz");
		assert.deepEqual(
			none.entries.map((entry) => entry.label),
			["default"],
		);
		assert.equal(none.notice, "No level matches this filter.");
	});

	it("draws the model the levels are for, the sentence, the note of a clamped pick in warning, the rows, and a blank line", () => {
		const body = thinkingBody("openai/gpt-5", LEVELS, "", "max is not a level of openai/gpt-5 · runs at high", 5, 120);
		assert.deepEqual(texts(body), [
			" Thinking for every subagent · openai/gpt-5",
			" Every subagent thinks at the level you pick, whatever the definitions name.",
			" max is not a level of openai/gpt-5 · runs at high",
			"",
			"   default",
			"   off",
			"   minimal",
			"   low",
			"   medium",
			" ▸ high",
			"",
		]);
		assert.deepEqual(marked(body, 0), ["text: ", "accent:Thinking for every subagent · openai/gpt-5*"]);
		assert.deepEqual(marked(body, 2), ["warning: max is not a level of openai/gpt-5 · runs at high"]);
		assert.deepEqual(marked(body, 9), ["text: ", "accent:▸ ", "text:high"]);
		// A filter replaces the sentence, and the model of the session is named as such.
		const filtered = thinkingBody("", LEVELS, "hi", undefined, 0, 120);
		assert.equal(spanText(filtered[0] ?? []), " Thinking for every subagent · the model of the session");
		assert.equal(spanText(filtered[1] ?? []), " Filter  hi");
		assert.equal(filtered.length, 3 + 2 + 1);
	});
});

describe("optionLines", () => {
	it("draws the three options with the marker on the one selected, in accent; the row of the model is none of them", () => {
		const options = ["Approve and start", "Reject", "View script"];
		for (const selected of [0, 1, 2, 3]) {
			assert.deepEqual(
				texts(optionLines(selected)),
				options.map((option, index) => (index + 1 === selected ? ` ▸ ${option}` : `   ${option}`)),
			);
		}
		// The marker and its row are one span in accent, as the row of the model is marked in the summary.
		assert.deepEqual(marked(optionLines(1), 0), ["text: ", "accent:▸ Approve and start"]);
		assert.deepEqual(marked(optionLines(2), 1), ["text: ", "accent:▸ Reject"]);
		// The row of the model is the first the marker walks: no option is marked while it is there.
		assert.deepEqual(
			texts(optionLines(0)),
			options.map((option) => `   ${option}`),
		);
	});
});

describe("typedText", () => {
	it("takes the printable keys a user types, a pasted run of them included", () => {
		for (const typed of ["g", "G", "5", " ", "/", "-", "anthropic"]) {
			assert.equal(typedText(typed), typed, JSON.stringify(typed));
		}
		assert.equal(typedText("claude 4"), "claude 4");
	});

	it("takes no control key, no terminal sequence, and nothing at all", () => {
		for (const key of ["", "\r", "\n", "\t", "\x7f", "\x1b", "\x1b[A", "\x03", "a\x1b[B"]) {
			assert.equal(typedText(key), undefined, JSON.stringify(key));
		}
	});
});

describe("dropLastCharacter", () => {
	it("drops the last character of a filter, and the whole of one that is more than one UTF-16 unit", () => {
		assert.equal(dropLastCharacter("gpt"), "gp");
		assert.equal(dropLastCharacter("g"), "");
		assert.equal(dropLastCharacter(""), "");
		assert.equal(dropLastCharacter("修复"), "修");
		assert.equal(dropLastCharacter("a🚧"), "a");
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

	it("says that confirm changes the model on the row of the model, whatever is still below: the picker opens from it and nothing starts", () => {
		const onModel = (below: number): string => spanText(hintLine(fakeKeys(), { below, width: 120, script: false, model: true }));
		assert.equal(onModel(0), " ↑↓ navigate  enter change model  escape/ctrl+c reject  ctrl+o script");
		assert.equal(onModel(2), " 2 lines below  ↑↓ navigate  enter change model  escape/ctrl+c reject  ctrl+o script");
		// The keys only where the line does not fit, as for every other hint.
		assert.equal(spanText(hintLine(fakeKeys(), { below: 0, width: 60, script: false, model: true })), " ↑↓/enter/escape/ctrl+o");
	});

	it("in the models view says how to filter, how to pick, and how to go back, with what is below in warning", () => {
		const models = (below: number): string => spanText(hintLine(fakeKeys(), { below, width: 120, script: false, models: true }));
		assert.equal(models(0), " ↑↓ navigate  type filter  enter pick  escape/ctrl+c back");
		assert.equal(models(4), " 4 lines below  ↑↓ navigate  type filter  enter pick  escape/ctrl+c back");
		// With a filter typed, cancel clears it rather than leaving the view.
		assert.equal(
			spanText(hintLine(fakeKeys(), { below: 0, width: 120, script: false, models: true, filter: true })),
			" ↑↓ navigate  type filter  enter pick  escape/ctrl+c clear",
		);
		// The keys are those of the bindings the user configured, read like every other hint.
		assert.deepEqual(
			marked([hintLine(fakeKeys({ "tui.select.cancel": ["ctrl+x"] }), { below: 0, width: 120, script: false, models: true })], 0),
			[
				"text: ",
				"dim:↑↓",
				"muted: navigate",
				"text:  ",
				"dim:type",
				"muted: filter",
				"text:  ",
				"dim:enter",
				"muted: pick",
				"text:  ",
				"dim:ctrl+x",
				"muted: back",
			],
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

describe("topKeeping", () => {
	it("leaves the top where the line is in the window already", () => {
		assert.equal(topKeeping(19, 0, 6, 3), 0);
		assert.equal(topKeeping(19, 13, 6, 16), 13);
		assert.equal(topKeeping(19, Number.POSITIVE_INFINITY, 6, 18), Number.POSITIVE_INFINITY);
	});

	it("goes up to a line above the window, which becomes the first line of it", () => {
		assert.equal(topKeeping(19, 10, 6, 4), 4);
		assert.equal(topKeeping(19, 10, 6, 0), 0);
		// The window that follows shows the line first, under the marker of what is above it.
		assert.deepEqual(scrollWindow(19, topKeeping(19, 10, 6, 4), 6), { start: 4, end: 8, above: 4, below: 11 });
	});

	it("goes down to a line below the window, which becomes the last line of it over the marker of what is still below", () => {
		// Six lines: the marker of what is above, four lines of the body, the marker of what is below.
		assert.equal(topKeeping(19, 0, 6, 16), 13);
		assert.deepEqual(scrollWindow(19, topKeeping(19, 0, 6, 16), 6), { start: 13, end: 17, above: 13, below: 2 });
		// The last line of the body has nothing below it, so the window ends on it.
		assert.equal(topKeeping(19, 0, 6, 18), 15);
		// A window of six lines cannot start below its fourteenth line of nineteen, and that window holds the last one.
		assert.deepEqual(scrollWindow(19, topKeeping(19, 0, 6, 18), 6), { start: 14, end: 19, above: 14, below: 0 });
		// A window of three lines keeps the line between its two markers; a shorter one has no marker below to make room for.
		assert.equal(topKeeping(19, 0, 3, 18), 18);
		assert.equal(topKeeping(19, 0, 2, 18), 18);
		assert.equal(topKeeping(19, 0, 1, 18), 18);
		// Never above the first line.
		assert.equal(topKeeping(19, 0, 30, 18), 0);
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
		// 18 rows: a window of ten lines over a summary of nineteen, the options, the hints.
		assert.equal(lines.length, 18);
		assert.equal(lines[2], ` draft ${DRAFT}`);
		assert.equal(lines[9], " └ ○ 汇总并产出最终报告               asks 1");
		assert.equal(lines[10], "");
		assert.equal(lines[11], " ↓ 10 more");
		assert.equal(lines[12], " ▸ Approve and start");
		assert.equal(lines.at(-2), " 10 lines below  ↑↓ navigate  enter show the rest  escape/ctrl+c reject  ctrl+o script");
		// A page is the window without its two markers: eight lines.
		state.dialog.handleInput("\x1b[6~");
		const paged = shown(state.dialog.render(120));
		assert.equal(paged[2], " ↑ 8 above");
		assert.equal(paged[3], "");
		assert.equal(paged[4], " Will run    4 subagents · 14 asks · 3 commands");
		assert.equal(paged[8], " Concurrency 8 asks at a time");
		assert.equal(paged[9], " Tools       read, bash, edit, write, grep, find, ls · MCP off");
		assert.equal(paged[10], " Budgets     30m timeout · tool calls unlimited · $2.00 max cost");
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
		assert.equal(lines[4], "             npx tsc --noEmit");
		assert.equal(lines[8], " Budgets     30m timeout · tool calls unlimited · $2.00 max cost");
		assert.equal(lines[9], " Model       zai-coding-cn/glm-5.3 · high");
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

	it("moves the marker with up and down and stops at both ends, over the row of the model and the three options", () => {
		const state = rig();
		// The row of the model closes the settings, the warning follows, a blank line, then the three options.
		const rows = (): string[] => shown(state.dialog.render(120)).slice(18, 24);
		const warning =
			" Warning     the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it";
		assert.deepEqual(rows(), [
			" Model       zai-coding-cn/glm-5.3 · high",
			warning,
			"",
			" ▸ Approve and start",
			"   Reject",
			"   View script",
		]);
		for (let down = 0; down < 5; down += 1) state.dialog.handleInput("\x1b[B");
		assert.deepEqual(rows(), [
			" Model       zai-coding-cn/glm-5.3 · high",
			warning,
			"",
			"   Approve and start",
			"   Reject",
			" ▸ View script",
		]);
		for (let up = 0; up < 5; up += 1) state.dialog.handleInput("\x1b[A");
		assert.deepEqual(rows(), [
			"▸ Model      zai-coding-cn/glm-5.3 · high",
			warning,
			"",
			"   Approve and start",
			"   Reject",
			"   View script",
		]);
		state.dialog.handleInput("\x1b[B");
		assert.deepEqual(rows(), [
			" Model       zai-coding-cn/glm-5.3 · high",
			warning,
			"",
			" ▸ Approve and start",
			"   Reject",
			"   View script",
		]);
	});

	it("marks the row of the model among the facts when the marker goes up to it, and says what confirm does there", () => {
		const state = rig();
		const before = shown(state.dialog.render(120));
		state.dialog.handleInput("\x1b[A");
		const after = shown(state.dialog.render(120));
		// The frame does not move: the row keeps its line, and only it and the option that approves change.
		assert.equal(after.length, before.length);
		assert.deepEqual(after.slice(0, 18), before.slice(0, 18));
		assert.equal(after[18], "▸ Model      zai-coding-cn/glm-5.3 · high");
		assert.deepEqual(after.slice(19, 21), before.slice(19, 21));
		assert.equal(after[21], "   Approve and start");
		assert.deepEqual(after.slice(22, 25), before.slice(22, 25));
		assert.equal(before.at(-2), " ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o script");
		assert.equal(after.at(-2), " ↑↓ navigate  enter change model  escape/ctrl+c reject  ctrl+o script");
		// The row is accent whole, like a marked option, and nothing else of the facts changes token.
		const painted = rig({ painter: MARKED });
		painted.dialog.handleInput("\x1b[A");
		assert.equal(
			painted.dialog.render(120)[18],
			"<accent>▸ Model      </><accent>zai-coding-cn/glm-5.3</><accent> · </><accent>high</>",
		);
		assert.equal(
			painted.dialog.render(120)[17],
			"<muted> Budgets     </><text>30m timeout</><dim> · </><muted>tool calls unlimited</><dim> · </><text>$2.00 max cost</>",
		);
		// Back down, the row is a fact again and the frame is the one it opened with.
		state.dialog.handleInput("\x1b[B");
		assert.deepEqual(shown(state.dialog.render(120)), before);
	});

	it("shows the row of the model when the marker reaches it in a summary that does not fit: the window scrolls down to it", () => {
		const state = rig({ rows: 20 });
		const before = shown(state.dialog.render(120));
		assert.equal(before[11], " ↓ 10 more");
		state.dialog.handleInput("\x1b[A");
		const after = shown(state.dialog.render(120));
		// The row becomes the last line of the body in the window, over the marker of the warning that is still below it.
		assert.equal(after[2], " ↑ 9 above");
		assert.equal(after[3], " Will run    4 subagents · 14 asks · 3 commands");
		assert.equal(after[9], " Budgets     30m timeout · tool calls unlimited · $2.00 max cost");
		assert.equal(after[10], "▸ Model      zai-coding-cn/glm-5.3 · high");
		assert.equal(after[11], " ↓ 2 more");
		assert.equal(after[12], "   Approve and start");
		assert.equal(after.at(-2), " 2 lines below  ↑↓ navigate  enter change model  escape/ctrl+c reject  ctrl+o script");
		// Down from the row the window stays where it went, and a confirm on the row that approves shows the rest first.
		state.dialog.handleInput("\x1b[B");
		assert.deepEqual(shown(state.dialog.render(120)).slice(2, 12), [
			" ↑ 9 above",
			" Will run    4 subagents · 14 asks · 3 commands",
			" Commands    npm test",
			"             npx tsc --noEmit",
			"             git status --porcelain",
			" Concurrency 8 asks at a time",
			" Tools       read, bash, edit, write, grep, find, ls · MCP off",
			" Budgets     30m timeout · tool calls unlimited · $2.00 max cost",
			" Model       zai-coding-cn/glm-5.3 · high",
			" ↓ 2 more",
		]);
		state.dialog.handleInput("\r");
		assert.deepEqual(state.answers, []);
		assert.equal(shown(state.dialog.render(120))[2], " ↑ 10 above");
		// Back up onto the row, the window finds it again wherever it was scrolled to.
		state.dialog.handleInput("\x1b[A");
		assert.equal(shown(state.dialog.render(120))[9], "▸ Model      zai-coding-cn/glm-5.3 · high");
		// From there the page keys scroll the body as anywhere else: the row may leave the window, and the marker stays on it.
		state.dialog.handleInput("\x1b[5~");
		const paged = shown(state.dialog.render(120));
		assert.equal(paged[2], " ↑ 2 above");
		assert.equal(paged[3], " ┌ ○ 调研每个改动文件                 asks 6 · commands 1");
		assert.equal(paged[11], " ↓ 9 more");
		assert.equal(
			paged.some((line) => line.startsWith("▸")),
			false,
		);
		assert.equal(paged.at(-2), " 9 lines below  ↑↓ navigate  enter change model  escape/ctrl+c reject  ctrl+o script");
		// Confirm still opens the picker from the row, and leaving the picker brings the row back into the window.
		state.dialog.handleInput("\r");
		assert.equal(shown(state.dialog.render(120))[2], " Model for every subagent");
		state.dialog.handleInput("\x1b");
		const back = shown(state.dialog.render(120));
		assert.equal(back[2], " ↑ 9 above");
		assert.equal(back[10], "▸ Model      zai-coding-cn/glm-5.3 · high");
		assert.equal(back[11], " ↓ 2 more");
	});

	it("goes up to the row of the model when the body was scrolled past it", () => {
		const warnings = Array.from({ length: 6 }, (_, index) => `warning ${index + 1}`);
		const state = rig({ rows: 16, plan: plan({ warnings }) });
		// 14 rows: a window of six lines over a summary of 24. The rest was shown, which leaves the row of the model above the window.
		state.dialog.render(120);
		state.dialog.handleInput("\r");
		assert.equal(shown(state.dialog.render(120))[2], " ↑ 19 above");
		state.dialog.handleInput("\x1b[A");
		const up = shown(state.dialog.render(120));
		// The row becomes the first line of the body in the window, under the marker of what is above it.
		assert.equal(up[2], " ↑ 16 above");
		assert.equal(up[3], "▸ Model      zai-coding-cn/glm-5.3 · high");
		assert.equal(up[4], " Warning     warning 1");
		assert.equal(up[7], " ↓ 4 more");
		assert.equal(up.at(-2), " 4 lines below  ↑↓ navigate  enter change model  escape/ctrl+c reject  ctrl+o script");
	});

	it("takes the marker down to Approve and start when the script view opens from the row of the model, which the script does not show, and keeps it there", () => {
		const state = rig();
		state.dialog.handleInput("\x1b[A");
		state.dialog.handleInput("\x0f");
		const script = shown(state.dialog.render(120));
		assert.equal(script[2], " │ await phase('调研每个改动文件');");
		assert.deepEqual(script.slice(21, 24), [" ▸ Approve and start", "   Reject", "   View script"]);
		assert.equal(script.at(-2), " ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o summary");
		// Confirm on the row that approves returns to the summary with the marker there, and nothing starts.
		state.dialog.handleInput("\r");
		const summary = shown(state.dialog.render(120));
		assert.equal(summary[2], ` draft ${DRAFT}`);
		assert.equal(summary[18], " Model       zai-coding-cn/glm-5.3 · high");
		assert.equal(summary[21], " ▸ Approve and start");
		assert.deepEqual(state.answers, []);
		// In the script view the marker stops on the row that approves: there is no row of the model to go up to.
		state.dialog.handleInput("\x0f");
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
		// The window is the nineteen lines of the summary; the options follow it on the same rows.
		assert.deepEqual(
			script.slice(6, 21),
			Array.from({ length: 15 }, () => ""),
		);
		assert.deepEqual(script.slice(21, 24), shown(summary).slice(21, 24));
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

describe("ConfirmDialog: the picker of models", () => {
	const MODELS = ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "acme/fast"];
	const DOWN = "\x1b[B";
	const UP = "\x1b[A";
	const ENTER = "\r";
	const ESCAPE = "\x1b";
	const BACKSPACE = "\x7f";
	/** The ladder of pi, as `clampThinkingLevel` walks it. */
	const LADDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	/** The levels each model of the test supports, as pi would decide them from the registry; the empty id is the model of the session. */
	const SUPPORTED: Record<string, readonly string[]> = {
		"": LADDER,
		"zai-coding-cn/glm-5.3": LADDER,
		"acme/fast": LADDER,
		"openai/gpt-5": ["off", "low", "medium", "high"],
		"anthropic/claude-sonnet-4-5": ["off"],
	};
	/** How pi clamps a level to a model: itself when it supports it, else the nearest level up the ladder, else down. */
	const LEVELS: ThinkingLevels = {
		levels: (model) => SUPPORTED[model] ?? LADDER,
		clamp: (model, level) => {
			const supported = SUPPORTED[model] ?? LADDER;
			if (supported.includes(level)) return level;
			const at = LADDER.indexOf(level);
			for (let up = at; up < LADDER.length; up += 1) if (supported.includes(LADDER[up] ?? "")) return LADDER[up] ?? "off";
			for (let down = at - 1; down >= 0; down -= 1) if (supported.includes(LADDER[down] ?? "")) return LADDER[down] ?? "off";
			return supported[0] ?? "off";
		},
	};
	/**
	 * The row of the model as the summary shows it: a fact among the settings, marked while the marker of the dialog is on it.
	 * Empty in a picker, which shows no such row and none of the options.
	 */
	const modelRow = (lines: readonly string[]): string => lines.find((line) => /^(?: |▸) Model {6}/.test(line)) ?? "";
	/** Whether a frame shows any of the options: the summary and the script view do, and a picker, a screen of its own, does not. */
	const showsOptions = (lines: readonly string[]): boolean =>
		lines.some((line) => / (?:Approve and start|Reject|View script)$/.test(line));
	/**
	 * The lines of the body window of a dialog, without the blank lines the window is padded with; the body ends in one blank line.
	 * The window ends where the options start, and in a picker, which has none, where the blank line before the hints does.
	 */
	const body = (lines: readonly string[]): string[] => {
		const options = lines.findIndex((line) => / (?:Approve and start|Reject|View script)$/.test(line));
		const kept = lines
			.slice(2, options === -1 ? lines.length - 3 : options)
			.filter((line, index, all) => line !== "" || all.slice(index).some((later) => later !== ""));
		return [...kept, ""];
	};
	/** A rig whose session offers `models` and the levels of `LEVELS`, with the marker moved one press up onto the row of the model. */
	function onModelRow(
		options: {
			plan?: PlanView;
			rows?: number;
			models?: readonly string[];
			signal?: AbortSignal;
			thinkingLevels?: ThinkingLevels;
		} = {},
	): Rig {
		// A test that names `thinkingLevels` gets exactly what it named, `undefined` included; the others get the levels of the session.
		const thinkingLevels = "thinkingLevels" in options ? options.thinkingLevels : LEVELS;
		const state = rig({
			...options,
			models: options.models ?? MODELS,
			...(thinkingLevels === undefined ? {} : { thinkingLevels }),
		});
		state.dialog.render(120);
		state.dialog.handleInput(UP);
		return state;
	}
	/** A rig opened on the picker: the marker one press up, on the row of the model, and confirm on it. */
	function picker(options: { plan?: PlanView; rows?: number; models?: readonly string[]; signal?: AbortSignal } = {}): Rig {
		const state = onModelRow(options);
		state.dialog.handleInput(ENTER);
		return state;
	}
	/** A rig opened on the view of levels of the model in effect. */
	function levels(options: { plan?: PlanView; rows?: number; models?: readonly string[] } = {}): Rig {
		const state = picker(options);
		state.dialog.handleInput(UP);
		state.dialog.handleInput(ENTER);
		return state;
	}
	const type = (state: Rig, text: string): void => {
		for (const letter of text) state.dialog.handleInput(letter);
	};

	it("opens with one press up from Approve and start and a confirm on the row of the model, and nothing is picked by opening it", () => {
		const state = picker();
		const lines = shown(state.dialog.render(120));
		assert.equal(lines.length, dialogHeight(plan(), { width: 120, rows: 40 }));
		assert.deepEqual(body(lines), [
			" Model for every subagent",
			" Every subagent runs on the model you pick, whatever the script and the definitions name.",
			"",
			"   Thinking  high",
			" ▸ Keep zai-coding-cn/glm-5.3",
			"   anthropic/claude-sonnet-4-5",
			"   openai/gpt-5",
			"   acme/fast",
			"",
		]);
		// A picker is a screen of its own: it shows none of the options, and its window takes the lines they had, padded to their rows.
		assert.equal(showsOptions(lines), false);
		assert.equal(modelRow(lines), "");
		assert.deepEqual(
			lines.slice(11, 24),
			Array.from({ length: 13 }, () => ""),
		);
		assert.equal(lines.at(-2), " ↑↓ navigate  type filter  enter pick  escape/ctrl+c back");
		assert.deepEqual(state.overrides, []);
		assert.deepEqual(state.thinkingPicks, []);
		assert.deepEqual(state.answers, []);
		// The marker of the options stays on the row of the model, so leaving the picker returns to it.
		state.dialog.handleInput(ESCAPE);
		const summary = shown(state.dialog.render(120));
		assert.equal(summary[2], ` draft ${DRAFT}`);
		assert.equal(modelRow(summary), "▸ Model      zai-coding-cn/glm-5.3 · high");
		assert.equal(summary[21], "   Approve and start");
	});

	it("moves its own marker with up and down within the rows, over the thinking row at the top, and takes no key that is not text", () => {
		const state = picker();
		state.dialog.handleInput(UP);
		assert.equal(shown(state.dialog.render(120))[5], " ▸ Thinking  high");
		for (let down = 0; down < 6; down += 1) state.dialog.handleInput(DOWN);
		const lines = shown(state.dialog.render(120));
		assert.equal(lines[5], "   Thinking  high");
		assert.equal(lines[9], " ▸ acme/fast");
		// The rows of the picker go down to the blank line before the hints, and the options are nowhere in the frame.
		assert.equal(lines[10], "");
		assert.equal(lines[23], "");
		assert.equal(showsOptions(lines), false);
		assert.equal(lines.at(-2), " ↑↓ navigate  type filter  enter pick  escape/ctrl+c back");
		// A key that is neither a binding nor text changes nothing, so a stray one does not edit the filter.
		const frames = state.frames;
		state.dialog.handleInput("\t");
		assert.equal(state.frames, frames);
		assert.equal(shown(state.dialog.render(120))[9], " ▸ acme/fast");
		// Backspace on an empty filter asks for a frame: there is nothing to take off. The key of the script view
		// leaves the picker like cancel does, with nothing picked.
		state.dialog.handleInput(BACKSPACE);
		assert.equal(state.frames, frames + 1);
		state.dialog.handleInput("\x0f");
		assert.equal(state.frames, frames + 2);
		assert.equal(shown(state.dialog.render(120))[2], ` draft ${DRAFT}`);
		assert.deepEqual(state.overrides, []);
	});

	it("names the thinking level on the first row of the picker, which one press up from the row that keeps reaches, and opens the levels on confirm", () => {
		const state = picker();
		state.dialog.handleInput(UP);
		state.dialog.handleInput(ENTER);
		const lines = shown(state.dialog.render(120));
		assert.deepEqual(body(lines), [
			" Thinking for every subagent · zai-coding-cn/glm-5.3",
			" Every subagent thinks at the level you pick, whatever the definitions name.",
			"",
			" ▸ default",
			"   off",
			"   minimal",
			"   low",
			"   medium",
			"   high",
			"   xhigh",
			"   max",
			"",
		]);
		// The title is accent and bold, and the options are as little in the frame as in the picker.
		assert.equal(showsOptions(lines), false);
		assert.equal(lines.at(-2), " ↑↓ navigate  type filter  enter pick  escape/ctrl+c back");
		assert.deepEqual(state.thinkingPicks, []);
		assert.deepEqual(state.answers, []);
	});

	it("picks a level: the owner hears it, the picker comes back with the level on its first row, and the row of the model says it beside the model", () => {
		const state = levels();
		for (let down = 0; down < 5; down += 1) state.dialog.handleInput(DOWN);
		assert.equal(shown(state.dialog.render(120))[10], " ▸ high");
		state.dialog.handleInput(ENTER);
		// Back in the picker of models, on the row that keeps: the level is on the thinking row, and the marker is below it.
		const picked = shown(state.dialog.render(120));
		assert.equal(picked[2], " Model for every subagent");
		assert.equal(picked[5], "   Thinking  high");
		assert.equal(picked[6], " ▸ Keep zai-coding-cn/glm-5.3");
		assert.deepEqual(state.thinkingPicks, ["high"]);
		// Escape leaves the picker with the pick kept, and the row of the model says the level.
		state.dialog.handleInput(ESCAPE);
		const summary = shown(state.dialog.render(120));
		assert.equal(summary[2], ` draft ${DRAFT}`);
		assert.equal(modelRow(summary), "▸ Model      zai-coding-cn/glm-5.3 · high");
		// Approving from there starts the run, and both picks were heard once.
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.answers, ["approved"]);
		assert.deepEqual(state.thinkingPicks, ["high"]);
	});

	it("keeps what the definitions and the session name on the entry that keeps, and the row of the model follows the run again", () => {
		const state = levels({ plan: plan({ thinking: "low" }) });
		// The view of levels opens on the entry that keeps, as the user chose nothing yet.
		assert.equal(shown(state.dialog.render(120))[2], " Thinking for every subagent · zai-coding-cn/glm-5.3");
		assert.equal(shown(state.dialog.render(120))[5], " ▸ default");
		for (let down = 0; down < 8; down += 1) state.dialog.handleInput(DOWN);
		assert.equal(shown(state.dialog.render(120))[12], " ▸ max");
		state.dialog.handleInput(ENTER);
		assert.equal(shown(state.dialog.render(120))[5], "   Thinking  max");
		state.dialog.handleInput(UP);
		state.dialog.handleInput(ENTER);
		// The view opens on the level the run has, max, and the entry that keeps takes it back to low.
		assert.equal(shown(state.dialog.render(120))[12], " ▸ max");
		for (let up = 0; up < 10; up += 1) state.dialog.handleInput(UP);
		assert.equal(shown(state.dialog.render(120))[5], " ▸ default");
		state.dialog.handleInput(ENTER);
		assert.equal(shown(state.dialog.render(120))[5], "   Thinking  low");
		assert.deepEqual(state.thinkingPicks, ["max", undefined]);
		// The summary says the level of the run again on the row of the model.
		state.dialog.handleInput(ESCAPE);
		assert.equal(modelRow(shown(state.dialog.render(120))), "▸ Model      zai-coding-cn/glm-5.3 · low");
	});

	it("clamps the level to the model picked, says so in the view of levels, and keeps the pick as it was chosen", () => {
		const state = levels();
		for (let down = 0; down < 7; down += 1) state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.thinkingPicks, ["max"]);
		// A model that tops out at high runs at high: the row of the model says the level in effect, not the pick.
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.equal(modelRow(shown(state.dialog.render(120))), "▸ Model      openai/gpt-5 · high");
		// The view of levels says what became of the pick, lists the levels of the model in effect, and marks the one it runs at.
		// The picker opens on the model picked, two rows under the thinking row.
		state.dialog.handleInput(UP);
		state.dialog.handleInput(ENTER);
		assert.equal(shown(state.dialog.render(120))[8], " ▸ openai/gpt-5");
		for (let up = 0; up < 3; up += 1) state.dialog.handleInput(UP);
		state.dialog.handleInput(ENTER);
		const view = shown(state.dialog.render(120));
		assert.deepEqual(body(view), [
			" Thinking for every subagent · openai/gpt-5",
			" Every subagent thinks at the level you pick, whatever the definitions name.",
			" max is not a level of openai/gpt-5 · runs at high",
			"",
			"   default",
			"   off",
			"   low",
			"   medium",
			" ▸ high",
			"",
		]);
		// Back in the picker, a model that supports max runs at the pick again.
		state.dialog.handleInput(ESCAPE);
		for (let down = 0; down < 3; down += 1) state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.equal(modelRow(shown(state.dialog.render(120))), "▸ Model      acme/fast · max");
		assert.deepEqual(state.thinkingPicks, ["max"]);
	});

	it("never hides the thinking row behind a filter, and a filter in the levels narrows the levels but keeps the entry that keeps", () => {
		const state = picker();
		type(state, "gpt");
		let lines = shown(state.dialog.render(120));
		assert.deepEqual(body(lines), [" Model for every subagent", " Filter  gpt", "", "   Thinking  high", " ▸ openai/gpt-5", ""]);
		// One press up reaches the thinking row over the filtered list; confirm opens the levels of the model in effect.
		state.dialog.handleInput(UP);
		state.dialog.handleInput(ENTER);
		lines = shown(state.dialog.render(120));
		assert.equal(lines[2], " Thinking for every subagent · zai-coding-cn/glm-5.3");
		type(state, "hi");
		lines = shown(state.dialog.render(120));
		// `hi` reaches high and xhigh alike, as the filter of pi matches letters in order.
		assert.deepEqual(body(lines), [
			" Thinking for every subagent · zai-coding-cn/glm-5.3",
			" Filter  hi",
			"",
			" ▸ default",
			"   high",
			"   xhigh",
			"",
		]);
		assert.equal(lines.at(-2), " ↑↓ navigate  type filter  enter pick  escape/ctrl+c clear");
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.thinkingPicks, ["high"]);
		// The filter went with the view: the picker is whole again.
		assert.equal(
			shown(state.dialog.render(120))[3],
			" Every subagent runs on the model you pick, whatever the script and the definitions name.",
		);
	});

	it("goes back from the levels on cancel to the picker, and from the picker to the summary, with nothing changed", () => {
		const state = levels();
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ESCAPE);
		const back = shown(state.dialog.render(120));
		assert.equal(back[2], " Model for every subagent");
		assert.equal(back[6], " ▸ Keep zai-coding-cn/glm-5.3");
		assert.deepEqual(state.thinkingPicks, []);
		state.dialog.handleInput(ESCAPE);
		assert.equal(shown(state.dialog.render(120))[2], ` draft ${DRAFT}`);
		assert.deepEqual(state.answers, []);
		assert.deepEqual(state.overrides, []);
	});

	it("opens no view of levels where the session offers none, and the row says only what it would open", () => {
		const state = onModelRow({ thinkingLevels: undefined });
		state.dialog.handleInput(ENTER);
		state.dialog.handleInput(UP);
		const lines = shown(state.dialog.render(120));
		assert.equal(lines[5], " ▸ Thinking  high");
		state.dialog.handleInput(ENTER);
		assert.equal(shown(state.dialog.render(120))[2], " Model for every subagent");
		assert.deepEqual(state.thinkingPicks, []);
	});

	it("narrows the rows to the models that match what the user types, best match first, and picks the marked one", () => {
		const state = picker();
		type(state, "gpt");
		const lines = shown(state.dialog.render(120));
		assert.deepEqual(body(lines), [" Model for every subagent", " Filter  gpt", "", "   Thinking  high", " ▸ openai/gpt-5", ""]);
		// The row that keeps goes with the filter: the marker is on a model that was typed for.
		assert.equal(
			lines.some((line) => line.includes("Keep")),
			false,
		);
		assert.equal(lines.at(-2), " ↑↓ navigate  type filter  enter pick  escape/ctrl+c clear");
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.overrides, ["openai/gpt-5"]);
		// The model in effect tops out at high, which is the level of the run: the row says it as it runs.
		assert.equal(modelRow(shown(state.dialog.render(120))), "▸ Model      openai/gpt-5 · high");
		assert.equal(shown(state.dialog.render(120))[2], ` draft ${DRAFT}`);
	});

	it("types a filter of several tokens and of a slash, and backspace takes its last character off", () => {
		const state = picker({ models: [...MODELS, "openai/gpt-5-mini"] });
		type(state, "openai gpt");
		const modelsShown = (lines: readonly string[]): string[] => body(lines).filter((line) => line.includes("openai/"));
		assert.deepEqual(modelsShown(shown(state.dialog.render(120))), [" ▸ openai/gpt-5", "   openai/gpt-5-mini"]);
		type(state, "mini");
		assert.deepEqual(body(shown(state.dialog.render(120))), [
			" Model for every subagent",
			" Filter  openai gptmini",
			"",
			"   Thinking  high",
			" ▸ openai/gpt-5-mini",
			"",
		]);
		state.dialog.handleInput(BACKSPACE);
		assert.equal(shown(state.dialog.render(120))[3], " Filter  openai gptmin");
		state.dialog.handleInput(BACKSPACE);
		state.dialog.handleInput(BACKSPACE);
		state.dialog.handleInput(BACKSPACE);
		assert.equal(shown(state.dialog.render(120))[3], " Filter  openai gpt");
		assert.deepEqual(modelsShown(shown(state.dialog.render(120))), [" ▸ openai/gpt-5", "   openai/gpt-5-mini"]);
	});

	it("says so where the filter matches no model, picks nothing on confirm, and clears the filter on cancel", () => {
		const state = picker();
		type(state, "zzz");
		assert.deepEqual(body(shown(state.dialog.render(120))), [
			" Model for every subagent",
			" Filter  zzz",
			"",
			" ▸ Thinking  high",
			" No model matches this filter.",
			"",
		]);
		state.dialog.handleInput(ENTER);
		// The thinking row is under the marker, so confirm opens the levels rather than picking a model.
		assert.equal(shown(state.dialog.render(120))[2], " Thinking for every subagent · zai-coding-cn/glm-5.3");
		state.dialog.handleInput(ESCAPE);
		assert.deepEqual(state.overrides, []);
		// Back in the picker, whole again: the filter went with the view, and the marker is on the row that keeps.
		assert.equal(
			shown(state.dialog.render(120))[3],
			" Every subagent runs on the model you pick, whatever the script and the definitions name.",
		);
		assert.equal(shown(state.dialog.render(120))[5], "   Thinking  high");
		assert.equal(shown(state.dialog.render(120))[6], " ▸ Keep zai-coding-cn/glm-5.3");
		state.dialog.handleInput(ESCAPE);
		assert.equal(shown(state.dialog.render(120))[2], ` draft ${DRAFT}`);
		assert.deepEqual(state.answers, []);
	});

	it("picks on confirm: the owner hears the model, the row of the model says every subagent runs on it, and the height is the one it opened with", () => {
		const state = picker();
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.overrides, ["openai/gpt-5"]);
		const lines = shown(state.dialog.render(120));
		assert.equal(lines[2], ` draft ${DRAFT}`);
		assert.equal(modelRow(lines), "▸ Model      openai/gpt-5 · high");
		assert.equal(lines.at(-2), " ↑↓ navigate  enter change model  escape/ctrl+c reject  ctrl+o script");
		assert.equal(lines.length, dialogHeight(plan(), { width: 120, rows: 40 }));
		// One press down is the row that approves.
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.answers, ["approved"]);
		assert.deepEqual(state.overrides, ["openai/gpt-5"]);
	});

	it("goes back on cancel with nothing picked and the summary as it was; cancel from the summary still rejects", () => {
		const state = rig({ models: MODELS, thinkingLevels: LEVELS });
		const before = shown(state.dialog.render(120));
		state.dialog.handleInput(UP);
		state.dialog.handleInput(ENTER);
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ESCAPE);
		assert.deepEqual(state.overrides, []);
		assert.deepEqual(state.answers, []);
		// The marker stays on the row of the model, where the picker was opened: the summary is as it was but for the mark on that row.
		const after = shown(state.dialog.render(120));
		assert.deepEqual(after.slice(0, 18), before.slice(0, 18));
		assert.equal(after[18], "▸ Model      zai-coding-cn/glm-5.3 · high");
		assert.deepEqual(after.slice(19, 21), before.slice(19, 21));
		assert.equal(after[21], "   Approve and start");
		assert.deepEqual(after.slice(22, 25), before.slice(22, 25));
		assert.equal(after.at(-2), " ↑↓ navigate  enter change model  escape/ctrl+c reject  ctrl+o script");
		assert.equal(after.at(-1), before.at(-1));
		state.dialog.handleInput(ESCAPE);
		assert.deepEqual(state.answers, ["rejected"]);
		assert.deepEqual(state.overrides, []);
	});

	it("opens again on the model that was picked, and keeps what the run names again on the row that keeps", () => {
		const state = picker();
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.overrides, ["openai/gpt-5"]);
		state.dialog.handleInput(ENTER);
		const lines = shown(state.dialog.render(120));
		assert.equal(lines[5], "   Thinking  high");
		assert.equal(lines[6], "   Keep zai-coding-cn/glm-5.3");
		assert.equal(lines[7], "   anthropic/claude-sonnet-4-5");
		assert.equal(lines[8], " ▸ openai/gpt-5");
		state.dialog.handleInput(UP);
		state.dialog.handleInput(UP);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.overrides, ["openai/gpt-5", undefined]);
		assert.equal(modelRow(shown(state.dialog.render(120))), "▸ Model      zai-coding-cn/glm-5.3 · high");
	});

	it("names the models of the script and the definitions on the row that keeps", () => {
		const models = [
			{ source: "script" as const, model: "openai/gpt-5" },
			{ source: "definition" as const, name: "reviewer", model: "anthropic/claude-opus-4-1" },
		];
		const state = picker({ plan: plan({ models }) });
		assert.equal(shown(state.dialog.render(120))[6], " ▸ Keep openai/gpt-5, anthropic/claude-opus-4-1");
	});

	it("lists the row that keeps alone where the session offers no model, and the marker moves between it and the thinking row only", () => {
		const state = picker({ models: [] });
		const lines = shown(state.dialog.render(120));
		assert.deepEqual(body(lines), [
			" Model for every subagent",
			" Every subagent runs on the model you pick, whatever the script and the definitions name.",
			"",
			"   Thinking  high",
			" ▸ Keep zai-coding-cn/glm-5.3",
			" No other model is listed for this session.",
			"",
		]);
		state.dialog.handleInput(DOWN);
		assert.equal(shown(state.dialog.render(120))[6], " ▸ Keep zai-coding-cn/glm-5.3");
		state.dialog.handleInput(UP);
		assert.equal(shown(state.dialog.render(120))[5], " ▸ Thinking  high");
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.overrides, [undefined]);
		assert.equal(shown(state.dialog.render(120))[2], ` draft ${DRAFT}`);
	});

	it("follows its marker when the list is longer than the window, and pages like any body", () => {
		const many = Array.from({ length: 40 }, (_, index) => `acme/m${index + 1}`);
		const state = picker({ models: many, rows: 16 });
		assert.equal(state.dialog.render(120).length, 14);
		// 14 rows: a window of nine lines in the picker, which has the three lines of the options too, over a list of 46.
		const window = (lines: readonly string[]): string[] => lines.slice(2, 11);
		// The window starts at the top, where the marker on the row that keeps is in view under the title and the sentence.
		assert.deepEqual(window(shown(state.dialog.render(120))), [
			" Model for every subagent",
			" Every subagent runs on the model you pick, whatever the script and the definitions name.",
			"",
			"   Thinking  high",
			" ▸ Keep zai-coding-cn/glm-5.3",
			"   acme/m1",
			"   acme/m2",
			"   acme/m3",
			" ↓ 38 more",
		]);
		for (let down = 0; down < 10; down += 1) state.dialog.handleInput(DOWN);
		// The marked row becomes the last line of the body in the window, over the marker of what is below it.
		assert.deepEqual(window(shown(state.dialog.render(120))), [
			" ↑ 8 above",
			"   acme/m4",
			"   acme/m5",
			"   acme/m6",
			"   acme/m7",
			"   acme/m8",
			"   acme/m9",
			" ▸ acme/m10",
			" ↓ 31 more",
		]);
		for (let up = 0; up < 10; up += 1) state.dialog.handleInput(UP);
		// A marker that goes above the window takes the top line, as every body of the dialog does.
		assert.deepEqual(window(shown(state.dialog.render(120))), [
			" ↑ 4 above",
			" ▸ Keep zai-coding-cn/glm-5.3",
			"   acme/m1",
			"   acme/m2",
			"   acme/m3",
			"   acme/m4",
			"   acme/m5",
			"   acme/m6",
			" ↓ 35 more",
		]);
		// The page keys scroll the list without moving the marker.
		// A page is seven lines here: the window without its two markers.
		state.dialog.handleInput("\x1b[5~");
		assert.deepEqual(window(shown(state.dialog.render(120))), [
			" Model for every subagent",
			" Every subagent runs on the model you pick, whatever the script and the definitions name.",
			"",
			"   Thinking  high",
			" ▸ Keep zai-coding-cn/glm-5.3",
			"   acme/m1",
			"   acme/m2",
			"   acme/m3",
			" ↓ 38 more",
		]);
		state.dialog.handleInput("\x1b[6~");
		assert.deepEqual(window(shown(state.dialog.render(120))), [
			" ↑ 7 above",
			"   acme/m3",
			"   acme/m4",
			"   acme/m5",
			"   acme/m6",
			"   acme/m7",
			"   acme/m8",
			"   acme/m9",
			" ↓ 32 more",
		]);
	});

	it("narrows a long list by what is typed, so the model wanted is a few keys away", () => {
		const many = Array.from({ length: 40 }, (_, index) => `acme/m${index + 1}`);
		const state = picker({ models: many, rows: 16 });
		type(state, "m37");
		const lines = shown(state.dialog.render(120));
		// One match under the title and the filter: it fits the window from the top, and the rest of the window stays blank.
		assert.deepEqual(lines.slice(2, 11), [
			" Model for every subagent",
			" Filter  m37",
			"",
			"   Thinking  high",
			" ▸ acme/m37",
			"",
			"",
			"",
			"",
		]);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.overrides, ["acme/m37"]);
		assert.equal(modelRow(shown(state.dialog.render(120))), "▸ Model      acme/m37 · high");
	});

	it("keeps the height it opened with where a pick makes a row of the summary wrap", () => {
		const long = ["acme/a-model-id-long-enough-that-the-model-row-wraps-at-sixty-columns"];
		const state = onModelRow({ models: long });
		const before = state.dialog.render(60);
		assert.equal(modelRow(shown(before)), "▸ Model      zai-coding-cn/glm-5.3 · high");
		state.dialog.handleInput(ENTER);
		state.dialog.handleInput(DOWN);
		state.dialog.handleInput(ENTER);
		const after = shown(state.dialog.render(60));
		assert.equal(after.length, before.length);
		assert.ok(modelRow(after).startsWith("▸ Model      acme/a-model-id-long-enough"), modelRow(after));
		assert.equal(after.at(-2)?.startsWith(" "), true);
	});

	it("closes as a rejection from the picker when the call is aborted, and picks nothing then", () => {
		const controller = new AbortController();
		const state = picker({ signal: controller.signal });
		state.dialog.handleInput(DOWN);
		controller.abort();
		assert.deepEqual(state.answers, ["rejected"]);
		assert.deepEqual(state.overrides, []);
		state.dialog.handleInput(ENTER);
		assert.deepEqual(state.overrides, []);
		assert.deepEqual(state.answers, ["rejected"]);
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

	it("hands the models of the session to the picker, and the picks of the user to its owner", () => {
		const picks: (string | undefined)[] = [];
		const dialog = confirmDialogFactory({
			plan: plan(),
			highlight: (code) => code.split("\n"),
			models: ["openai/gpt-5"],
			onModelOverride: (model) => picks.push(model),
		})({ terminal: { rows: 40 }, requestRender() {} }, piDarkTheme(), fakeKeys(), () => {});
		dialog.render(120);
		dialog.handleInput("\x1b[A");
		dialog.handleInput("\r");
		assert.equal(shown(dialog.render(120))[5], "   Thinking  high");
		assert.equal(shown(dialog.render(120))[7], "   openai/gpt-5");
		for (const letter of "gpt") dialog.handleInput(letter);
		dialog.handleInput("\r");
		assert.deepEqual(picks, ["openai/gpt-5"]);
	});
});
