/**
 * The confirmation dialog of a new run: everything the run will do, listed before anything starts — the phases,
 * the command set, the settings of the run (its concurrency, its tools, its budgets, and the model every subagent
 * runs on, which stands among them as the row the marker reaches and confirm changes), every model and thinking level
 * the script and the agent definitions name, and every warning — and three options under it. A picker of models is a
 * screen of its own within the dialog: it shows its rows and none of the options.
 *
 * `summaryBody`, `scriptBody`, `modelPickerBody`, `dialogHeight`, `modelRow`, `optionLines`, and `hintLine` are pure: they take
 * the plan, a size, and the keys and return plain lines, so every rule of the dialog is tested
 * without a TUI. `ConfirmDialog` keeps what changes while the dialog is open — the marker, the
 * view, the scroll — and paints those lines. It reads no clock and starts no timer, and it listens
 * to one thing besides its keys: the signal of the call that opened it, which closes it.
 *
 * The module also holds what the other screens of this slice share with the dialog, because
 * `format.ts` was closed to the slice: the keys of a binding as pi prints them, word wrapping for
 * a line of spans, a path clipped to keep its tail, the markers of a window, the frame of a
 * screen, and the one place where the `Theme` of pi becomes the `Painter` every surface takes.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	fuzzyFilter,
	type Keybinding,
	type KeyId,
	replaceControlCharacters,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	cleanLine,
	clip,
	clipSpans,
	formatUsd,
	joinSpans,
	type Painter,
	paintSpans,
	type Span,
	span,
	spanText,
} from "./format.ts";
import { graphRows } from "./graph.ts";
import { type AgentLimitView, effectiveModel, type PlanView } from "./view.ts";

/** What the dialog answers pi with: the run starts, or nothing runs. */
export type ConfirmResult = "approved" | "rejected";

/**
 * What a screen asks of pi's `KeybindingsManager`: whether a key is a binding, and which keys a
 * binding has. The manager itself satisfies it, and so does a test with a table of sequences.
 */
export interface KeySource {
	matches(data: string, keybinding: Keybinding): boolean;
	getKeys(keybinding: Keybinding): KeyId[];
}

/**
 * What a screen asks of the TUI of pi: how many rows its terminal has, and a way to ask for a
 * frame. The TUI itself satisfies it, and so does a test with a plain object.
 */
export interface TuiSource {
	readonly terminal: { rows: number };
	requestRender(): void;
}

/** The size of a terminal a layout is made for. */
export interface ScreenSize {
	/** Columns. */
	width: number;
	/** Rows. */
	rows: number;
}

/** One column of left padding, as in the dialogs of pi. */
const PAD = " ";

/** The rule that frames a screen top and bottom. */
const RULE = "─";

/** The glyph of the option the marker is on. */
const MARKER = "▸";

/** The column of a label in the summary: its value starts after it. */
const LABEL_COLUMNS = 12;

/** Below this many columns a label goes inline, as `Will run: …`. */
const INLINE_LABEL_COLUMNS = 48;

/** The height of the dialog is never less than this. */
const MINIMUM_HEIGHT = 14;

/** The lines of the dialog that are not its body: two rules, the title, the three option rows, a blank line, and the hints. */
const FRAME_LINES = 8;

/** The gutter of the script view: a rail and a space. */
const GUTTER = "│ ";

const SEPARATOR = " · ";
const HINT_GAP = "  ";

/**
 * The row that names the model every subagent runs on. It closes the facts of the summary, where the settings of
 * the run stand, so that it reads as one of them; and it is the first row the marker walks, so that
 * `tui.select.up` from `Approve and start` reaches it, and confirm on it opens the picker.
 */
const MODEL_ROW = "Model";

/** The options under the facts, in the order the marker moves through them after the row of the model. */
const OPTIONS = ["Approve and start", "Reject", "View script"] as const;

/** The row of the model in the walk of the marker: before the options, on the last row of the facts. */
const MODEL = 0;

/** The row the marker opens on: the one that approves, one press below the row of the model. */
const APPROVE = MODEL + 1;

/** How many rows the marker walks: the row of the model, then the options. */
const ROWS = 1 + OPTIONS.length;

/** What the dialog shows as its body: the summary of the plan, the script, the models to pick from, or the thinking levels. */
type View = "summary" | "script" | "models" | "thinking";

/** The views that are a picker: they show what there is to pick and none of the options. */
const isPicker = (view: View): boolean => view === "models" || view === "thinking";

/** The row of the summary the marker can stand on: the row of the model, the only one of the facts that confirm changes. */
export type MarkedRow = "model";

/** A top line past the end of any body: the window then shows the end. */
const TO_END = Number.POSITIVE_INFINITY;

/** The arrow a key is drawn as, where it has one. */
const ARROWS: Readonly<Record<string, string>> = { up: "↑", down: "↓", left: "←", right: "→" };

/** How the source of the script is named. A delegation runs a script that was written for it. */
const SOURCE_WORD: Record<PlanView["source"]["kind"], string> = {
	script: "draft",
	path: "script",
	saved: "saved",
	delegate: "script",
};

const text = (value: string): Span => span("text", value);
const muted = (value: string): Span => span("muted", value);
const dim = (value: string): Span => span("dim", value);

/** The width in columns of a line of spans. */
export function widthOf(spans: readonly Span[]): number {
	return visibleWidth(spanText(spans));
}

/**
 * The keys of a binding as pi prints them: the keys of one binding joined by `/`, the parts of one
 * key by `+`, and `alt` read as `option` on macOS. Empty when nothing is bound to it.
 */
export function keyText(keys: KeySource, keybinding: Keybinding): string {
	return keys
		.getKeys(keybinding)
		.map((key) =>
			key
				.split("+")
				.map((part) => (process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part))
				.join("+"),
		)
		.join("/");
}

/**
 * The keys of one or more bindings as arrows where every key has one (`↑↓` for the two keys that
 * move a selection), and otherwise as `keyText` writes them.
 */
export function arrowText(keys: KeySource, ...keybindings: readonly Keybinding[]): string {
	const parts = keybindings.flatMap((keybinding) => keys.getKeys(keybinding));
	if (parts.every((part) => part in ARROWS)) {
		return parts.map((part) => ARROWS[part]).join("");
	}
	return keybindings.map((keybinding) => keyText(keys, keybinding)).join("/");
}

/**
 * One key hint: the keys in `dim` and the description in `muted`, which is how the `keyHint` of
 * pi is drawn. Nothing when no key is bound.
 */
export function keyHintSpans(key: string, description: string): Span[] {
	return key === "" ? [] : [dim(key), muted(` ${description}`)];
}

/**
 * A line of spans wrapped to `width` columns: at word boundaries, a long word by its
 * characters, and CJK text anywhere. Every span keeps its token on each line it reaches.
 */
export function wrapSpans(spans: readonly Span[], width: number): Span[][] {
	const source = spanText(spans);
	const pieces = spans.filter((piece) => piece.text !== "");
	const lines: Span[][] = [];
	let cursor = 0;
	for (const line of wrapTextWithAnsi(source, Math.max(1, width))) {
		// pi-tui only inserts breaks and drops the space it breaks at, so every line is a run of the source.
		const start = source.indexOf(line, cursor);
		if (start === -1) {
			lines.push(clipSpans(spans, width));
			break;
		}
		const end = start + line.length;
		const wrapped: Span[] = [];
		let offset = 0;
		for (const piece of pieces) {
			const from = offset;
			offset += piece.text.length;
			if (offset <= start || from >= end) {
				continue;
			}
			const part = piece.text.slice(Math.max(0, start - from), Math.min(piece.text.length, end - from));
			wrapped.push(part === piece.text ? piece : { ...piece, text: part });
		}
		lines.push(wrapped);
		cursor = end;
	}
	return lines;
}

/**
 * A text in at most `width` columns with its end kept: what does not fit is cut from the left
 * behind one `…`. A wide character is never split, so the result may end a column early.
 */
export function clipTail(value: string, width: number): string {
	if (visibleWidth(value) <= width) {
		return value;
	}
	if (width <= 0) {
		return "";
	}
	const room = width - 1;
	return `…${sliceByColumn(value, Math.max(0, visibleWidth(value) - room), room)}`;
}

/** A count with its noun: `1 ask`, `14 asks`. */
function count(amount: number, noun: string): string {
	return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}

/**
 * The line that says where the script came from: `draft`, `script`, or `saved` and what it names.
 * When the line is too long the word stays and only what follows keeps its tail.
 */
function sourceLine(plan: PlanView, width: number): Span[] {
	const word = SOURCE_WORD[plan.source.kind];
	const label = cleanLine(plan.source.label);
	const room = width - PAD.length - visibleWidth(word) - 1;
	return [muted(PAD), muted(`${word} ${visibleWidth(label) <= room ? label : clipTail(label, room)}`)];
}

/**
 * A fact of the summary: its label and its rows, each a line of spans that wraps under itself.
 * The first row stands beside the label and the others under it.
 */
interface Fact {
	label: string;
	rows: readonly (readonly Span[])[];
}

/** A fact of one row. */
const fact = (label: string, value: readonly Span[]): Fact => ({ label, rows: [value] });

/**
 * The row that names the model every subagent runs on, with the thinking level every subagent thinks at beside it:
 * the model of the session as `the model of the session`, the model the user picked once they picked one, and the
 * level as the model in effect supports it (`· high` left out where nothing names one).
 */
function modelFact(plan: PlanView): Fact {
	const model = effectiveModel(plan);
	return fact(
		MODEL_ROW,
		joinSpans(
			[
				[text(model === "" ? "the model of the session" : cleanLine(model))],
				...(plan.thinking === "" ? [] : [[text(cleanLine(plan.thinking))]]),
			],
			dim(SEPARATOR),
		),
	);
}

/** A span of time as a budget is written, in whole minutes: `30m timeout`, `27m left`. Under one minute is `<1m`. */
export function formatMinutes(ms: number): string {
	const whole = Number.isFinite(ms) ? Math.max(0, ms) : 0;
	return whole < 60_000 ? "<1m" : `${Math.round(whole / 60_000)}m`;
}

/**
 * The limits a subagent sets for itself, as one row under the budgets of the run: `scout: 10m per
 * ask · 200 tool calls per ask`. The run has no limit to show for it: the time of the run is not the
 * time of one ask, and a subagent may be held shorter than the rest.
 */
function agentLimitRow(agent: AgentLimitView): Span[] {
	const limits = joinSpans(
		[
			...(agent.timeoutMs === undefined ? [] : [[text(`${formatMinutes(agent.timeoutMs)} per ask`)]]),
			...(agent.maxToolCalls === undefined ? [] : [[text(`${count(agent.maxToolCalls, "tool call")} per ask`)]]),
		],
		dim(SEPARATOR),
	);
	if (limits.length === 0) return [text(`${cleanLine(agent.name)}:`)];
	return [text(`${cleanLine(agent.name)}: `), ...limits];
}

/**
 * The budgets of the plan: each limit the run has and a word for each it has not, then one row for
 * every subagent that sets a limit of its own. No limit anywhere is a warning.
 */
function budgetFact(plan: PlanView): Fact {
	const { timeout, toolCalls, cost } = plan.budgets;
	const own = plan.agentLimits ?? [];
	if (timeout.limit === undefined && toolCalls.limit === undefined && cost.limit === undefined) {
		// A subagent that is held is a limit of the run, so the warning says where none is.
		return {
			label: "Budgets",
			rows: [[span("warning", own.length === 0 ? "none" : "none of the run")], ...own.map(agentLimitRow)],
		};
	}
	const absent = (word: string): Span[] => [muted(word)];
	const run = joinSpans(
		[
			timeout.limit === undefined ? absent("no timeout") : [text(`${formatMinutes(timeout.limit)} timeout`)],
			toolCalls.limit === undefined ? absent("tool calls unlimited") : [text(`${count(toolCalls.limit, "tool call")} per ask`)],
			cost.limit === undefined ? absent("no cost limit") : [text(`${formatUsd(cost.limit)} max cost`)],
		],
		dim(SEPARATOR),
	);
	return { label: "Budgets", rows: [run, ...own.map(agentLimitRow)] };
}

/**
 * The agent definitions the run reads, each with where it was read from: `reviewer (project),
 * implementer (user)`. No fact at all when the run reads none.
 */
function definitionFacts(plan: PlanView): Fact[] {
	if (plan.definitions.length === 0) return [];
	return [
		fact("Agents", [
			text(plan.definitions.map((definition) => `${cleanLine(definition.name)} (${definition.scope})`).join(", ")),
		]),
	];
}

/**
 * The models the script and the agent definitions name, each with where it was named: a subagent that
 * names one runs on it unless the user picked a model for every subagent, which marks the row
 * `overridden`. They come before the `Model` row, which says what the run runs on after them. No fact at all
 * when nobody names one.
 */
function modelFacts(plan: PlanView): Fact[] {
	if (plan.models.length === 0) return [];
	const override = plan.modelOverride;
	return [
		{
			label: "Models",
			rows: plan.models.map((entry) => {
				const named =
					entry.source === "script" ? "named by the script" : `named by the definition ${cleanLine(entry.name ?? "")}`;
				return joinSpans(
					[[text(cleanLine(entry.model))], [muted(named)], ...(override === undefined ? [] : [[span("warning", "overridden")]])],
					dim(SEPARATOR),
				);
			}),
		},
	];
}

/**
 * The thinking levels the agent definitions name, each with the definition that names it: a subagent whose
 * definition names one thinks at it unless the user picked a level for every subagent, which marks the row
 * `overridden`. The level the run uses when a definition names none is on the `Model` row that follows.
 * No fact at all when no definition names one.
 */
function thinkingFacts(plan: PlanView): Fact[] {
	const named = plan.definitions.filter((definition) => definition.thinking !== undefined);
	if (named.length === 0) return [];
	return [
		{
			label: "Thinking",
			rows: named.map((definition) =>
				joinSpans(
					[
						[text(cleanLine(definition.thinking ?? ""))],
						[muted(`named by the definition ${cleanLine(definition.name)}`)],
						...(plan.thinkingOverride === undefined ? [] : [[span("warning", "overridden")]]),
					],
					dim(SEPARATOR),
				),
			),
		},
	];
}

/**
 * What the summary states about the run: the counts, the command set with one row per command, and
 * everything else the user approves. The command set is never folded. The settings of the run stand together —
 * the concurrency, the tools, the budgets — and the row of the model closes them, so that everything that
 * names a model or a level is read before it says what the run runs on.
 */
function factsOf(plan: PlanView): Fact[] {
	const separator = dim(SEPARATOR);
	return [
		fact(
			"Will run",
			joinSpans(
				[
					[text(count(plan.agents, "subagent"))],
					[text(count(plan.asks, "ask"))],
					plan.commands > 0 ? [text(count(plan.commands, "command"))] : [],
				],
				separator,
			),
		),
		{
			label: "Commands",
			rows: plan.commandSet.map((command) => [text(cleanLine(command))]),
		},
		fact("Concurrency", [text(`${plan.maxConcurrency} ${plan.maxConcurrency === 1 ? "ask" : "asks"} at a time`)]),
		// The MCP servers a subagent may reach are tools it has, so they are said beside the tools of the run.
		fact(
			"Tools",
			joinSpans(
				[
					[text(plan.tools.length === 0 ? "none" : plan.tools.map((tool) => cleanLine(tool)).join(", "))],
					[muted(`MCP ${plan.mcp ? "on" : "off"}`)],
				],
				separator,
			),
		),
		...definitionFacts(plan),
		budgetFact(plan),
		...modelFacts(plan),
		...thinkingFacts(plan),
		modelFact(plan),
		...plan.warnings.map((warning) => fact("Warning", [span("warning", cleanLine(warning))])),
	].filter((entry) => entry.rows.length > 0);
}

/**
 * The lines of one fact: the label in a column of twelve in `muted` and the first row beside
 * it; every other row, and every line a row wraps to, starts under that first row. Below
 * `INLINE_LABEL_COLUMNS` the label goes inline (`Will run: …`). Every line is at most `width`.
 *
 * A marked row is the row the marker of the dialog stands on: the glyph takes the place of the padding of the
 * screen, the label gives up a space of its own to it, and the value keeps its column; the whole row is `accent`,
 * as a marked option is. It has the lines of the row unmarked, so the summary keeps its height wherever the marker
 * stands; inline, where the label has no space to give, the marker pushes the row one column right and the line is
 * clipped instead.
 */
function factLines(entry: Fact, width: number, marked = false): Span[][] {
	const inline = width < INLINE_LABEL_COLUMNS;
	const padding = " ".repeat(Math.max(0, LABEL_COLUMNS - visibleWidth(entry.label)));
	const lead = inline ? `${entry.label}: ` : `${entry.label}${padding}`;
	const markedLead = inline ? `${MARKER} ${lead}` : `${MARKER} ${entry.label}${padding.slice(1)}`;
	const room = Math.max(1, width - PAD.length - visibleWidth(lead));
	const indent = text(`${PAD}${" ".repeat(visibleWidth(lead))}`);
	const accent = (piece: Span): Span => ({ ...piece, token: "accent" });
	const lines: Span[][] = [];
	for (const [index, row] of entry.rows.entries()) {
		for (const [position, wrapped] of wrapSpans(row, room).entries()) {
			const first = index === 0 && position === 0;
			if (marked) {
				const head = first ? span("accent", markedLead) : indent;
				lines.push(clipSpans([head, ...wrapped].map(accent), width));
			} else {
				lines.push(clipSpans([first ? muted(`${PAD}${lead}`) : indent, ...wrapped], width));
			}
		}
	}
	return lines.length > 0 ? lines : [[muted(`${PAD}${lead}`)]];
}

/**
 * The summary before its facts: where the script came from, a blank line, the planned graph, and a blank line.
 */
function summaryHead(plan: PlanView, width: number): Span[][] {
	const head: Span[][] = [sourceLine(plan, width), []];
	if (plan.phases.length > 0) {
		head.push(
			...graphRows(plan.phases, width - PAD.length, { planned: true }).map((row) => clipSpans([text(PAD), ...row], width)),
		);
		head.push([]);
	}
	return head;
}

/**
 * The body of the dialog in the summary view, every line there is: where the script came from,
 * the planned graph, and the facts, a blank line between them and one after them. A body that
 * does not fit the height of `dialogHeight` scrolls as one block. `marked` names the row the marker
 * stands on, the row of the model; no row is marked without it.
 */
export function summaryBody(plan: PlanView, width: number, marked?: MarkedRow): Span[][] {
	return [
		...summaryHead(plan, width),
		...factsOf(plan).flatMap((entry) => factLines(entry, width, marked === "model" && entry.label === MODEL_ROW)),
		[],
	];
}

/**
 * The row of the model in the summary at `width`: the line its fact starts on, counted from the first line of
 * the body. It is where the marker stands when it is on that row, so the window of the body has to show it.
 */
export function modelRow(plan: PlanView, width: number): number {
	let index = summaryHead(plan, width).length;
	for (const entry of factsOf(plan)) {
		if (entry.label === MODEL_ROW) break;
		index += factLines(entry, width).length;
	}
	return index;
}

/**
 * The source of the script as a highlighter may see it: it is model-authored, so the terminal
 * sequences go and every other run of control characters becomes one space, line by line — the
 * cleaning of the contract, kept to the lines a script has instead of collapsed to one.
 */
export function cleanScript(source: string): string {
	return source
		.split("\n")
		.map((line) => replaceControlCharacters(stripTerminalSequences(line)))
		.join("\n");
}

/**
 * The body of the dialog in the script view: every line of the script behind a `│` gutter,
 * clipped to the width and never wrapped. `code` is the script as a highlighter left it, so the
 * lines are painted and come back painted; an empty line is the gutter alone.
 */
export function scriptBody(painter: Painter, code: readonly string[], width: number): string[] {
	const gutter = painter.fg("borderMuted", GUTTER);
	return code.map((line) =>
		truncateToWidth(`${PAD}${gutter}${clip(line, width - PAD.length - GUTTER.length)}`, Math.max(1, width), "…"),
	);
}

/** The lines of a picker view before its entries: a title, a sentence or the filter, and a blank line. */
const PICKER_HEAD = 3;

/** What a filter reads as, before the text the user typed. */
const FILTER_LEAD = "Filter  ";

/** The label of the row of the picker that opens the thinking levels, and of the view it opens. */
const THINKING_ROW = "Thinking";

/** The entry of the thinking view that keeps what the definitions and the session name. */
const DEFAULT_LEVEL = "default";

/**
 * How pi decides the thinking levels of a model: the levels it supports, and the nearest of them to a level it
 * does not support, which is the level a subagent runs at when it is given one its model lacks.
 */
export interface ThinkingLevels {
	/** The levels a model supports, in the order of the ladder of pi; the empty id is the model of the session. */
	levels(model: string): readonly string[];
	/** The level a model runs at when given `level`: itself when it supports it, else the nearest one it does. */
	clamp(model: string, level: string): string;
}

/** One row of a picker: the thinking level of the model in effect, the row that keeps what the run names, a model, or a level. */
export interface PickerEntry {
	kind: "thinking" | "keep" | "model" | "level";
	/** What the row says. */
	label: string;
	/** A second column of the row, two spaces after the label: the thinking level every subagent runs at, on the row that opens the levels. */
	detail?: string;
	/** What the row picks: a model, or a thinking level. Absent on the row of the thinking level and on the row that keeps. */
	value?: string;
}

/** What the row that keeps what the run names says: `Keep <model>`, or every model the script and the definitions name. */
export function keepLabel(plan: PlanView): string {
	return plan.models.length > 0
		? `Keep ${plan.models.map((entry) => entry.model).join(", ")}`
		: `Keep ${plan.model === "" ? "the model of the session" : plan.model}`;
}

/** What a picker view shows for a filter: its rows, a notice where there is nothing to list, and its height. */
export interface PickerView {
	/** The rows, in the order the marker moves through them. */
	entries: PickerEntry[];
	/** A line between the head and the rows, in `warning`: the level a pick was clamped from. Absent without one. */
	note?: string;
	/** The one line under the rows when there is nothing to list, or none. */
	notice?: string;
	/** How many lines the body takes, as `modelPickerBody` and `thinkingBody` draw it. */
	lines: number;
}

/**
 * What the picker of models lists for a filter: the row of the thinking level, which stays whatever the
 * filter leaves, then the row that keeps what the run names and every model the session offers that matches
 * the filter, the best match first. A filter leaves the row that keeps out of the list: what the marker is
 * on is then always a model the user typed for, and the row that keeps comes back with the clear of the
 * filter.
 */
export function pickerView(plan: PlanView, models: readonly string[], query: string, level: string): PickerView {
	const matching = fuzzyFilter([...models], query, (model) => model);
	const entries: PickerEntry[] = [
		{ kind: "thinking", label: THINKING_ROW, ...(level === "" ? {} : { detail: level }) },
		...(query === "" ? [{ kind: "keep" as const, label: keepLabel(plan) }] : []),
		...matching.map((model) => ({ kind: "model" as const, label: model, value: model })),
	];
	const notice =
		query !== ""
			? matching.length === 0
				? "No model matches this filter."
				: undefined
			: models.length === 0
				? "No other model is listed for this session."
				: undefined;
	return {
		entries,
		...(notice === undefined ? {} : { notice }),
		lines: PICKER_HEAD + entries.length + (notice === undefined ? 0 : 1) + 1,
	};
}

/**
 * What the view of thinking levels lists: the entry that keeps what the definitions and the session name,
 * which stays whatever the filter leaves, then every level the model in effect supports that matches the
 * filter. `note` is said between the head and the rows when the level the user chose is not one the model
 * supports and runs at another.
 */
export function thinkingView(levels: readonly string[], query: string, note?: string): PickerView {
	const matching = fuzzyFilter([...levels], query, (level) => level);
	const entries: PickerEntry[] = [
		{ kind: "keep", label: DEFAULT_LEVEL },
		...matching.map((level) => ({ kind: "level" as const, label: level, value: level })),
	];
	const notice = matching.length === 0 ? "No level matches this filter." : undefined;
	return {
		entries,
		...(note === undefined ? {} : { note }),
		...(notice === undefined ? {} : { notice }),
		lines: PICKER_HEAD + (note === undefined ? 0 : 1) + entries.length + (notice === undefined ? 0 : 1) + 1,
	};
}

/**
 * The head of a picker view: its title in `accent` and bold, its sentence in `muted` or the filter, its note
 * in `warning` when it has one, and a blank line.
 */
function pickerHead(title: string, sentence: string, query: string, note?: string): Span[][] {
	return [
		[text(PAD), span("accent", title, true)],
		query === "" ? [muted(`${PAD}${sentence}`)] : [text(PAD), muted(FILTER_LEAD), span("accent", cleanLine(query))],
		...(note === undefined ? [] : [[span("warning", `${PAD}${note}`)]]),
		[],
	];
}

/** The rows of a picker view, the marked one in `accent`, then its notice and a blank line. Every line is at most `width`. */
function pickerRows(view: PickerView, marked: number, width: number): Span[][] {
	const body: Span[][] = [];
	for (const [index, entry] of view.entries.entries()) {
		const label = cleanLine(entry.label);
		const detail: Span[] = entry.detail === undefined ? [] : [text(`  ${cleanLine(entry.detail)}`)];
		const lead: Span[] = index === marked ? [text(PAD), span("accent", `${MARKER} `)] : [text(`${PAD}  `)];
		body.push(clipSpans([...lead, text(label), ...detail], width));
	}
	if (view.notice !== undefined) body.push([muted(`${PAD}${view.notice}`)]);
	body.push([]);
	return body;
}

/**
 * The body of the dialog in the models view: what the pick means, then one line per row with the
 * marked one in `accent`, and a blank line. A filter replaces the sentence with what was typed,
 * and says so where nothing matches. Every line is at most `width`.
 */
export function modelPickerBody(
	plan: PlanView,
	models: readonly string[],
	query: string,
	level: string,
	marked: number,
	width: number,
): Span[][] {
	const view = pickerView(plan, models, query, level);
	return [
		...pickerHead(
			"Model for every subagent",
			"Every subagent runs on the model you pick, whatever the script and the definitions name.",
			query,
		),
		...pickerRows(view, marked, width),
	];
}

/**
 * The body of the dialog in the thinking view: for which model the levels are, what the pick means, a
 * line where the level chosen runs at another, then the entry that keeps and one line per level the model
 * supports, the marked one in `accent`, and a blank line. Every line is at most `width`.
 */
export function thinkingBody(
	model: string,
	levels: readonly string[],
	query: string,
	note: string | undefined,
	marked: number,
	width: number,
): Span[][] {
	const view = thinkingView(levels, query, note);
	return [
		...pickerHead(
			`Thinking for every subagent · ${model === "" ? "the model of the session" : model}`,
			"Every subagent thinks at the level you pick, whatever the definitions name.",
			query,
			view.note,
		),
		...pickerRows(view, marked, width),
	];
}

/**
 * The height of the dialog for a plan in a terminal: the height of its whole summary, with the three option
 * rows and the rest of the frame around it, never less than 14 and never more than two rows above the bottom of
 * the terminal. Where the terminal has fewer than 16 rows the upper bound wins, so the dialog always fits it. The
 * other views have the same height, and nothing that changes while the dialog is open moves it: a picker gives the
 * lines of the options to its own window, and a model the user picks changes the summary, not its height.
 */
export function dialogHeight(plan: PlanView, size: ScreenSize): number {
	return clampHeight(FRAME_LINES + summaryBody(plan, size.width).length, MINIMUM_HEIGHT, size.rows);
}

/**
 * The three options with the marker on the selected one: what confirm does, in the order the marker moves
 * through them once it leaves the row of the model. The marker and the row it is on are `accent`. The row of the
 * model is none of them: it stands among the facts, in `summaryBody`.
 */
export function optionLines(selected: number): Span[][] {
	return OPTIONS.map((option, index): Span[] => {
		if (index + 1 === selected) return [text(PAD), span("accent", `${MARKER} ${option}`)];
		return [text(`${PAD}  ${option}`)];
	});
}

/**
 * A line of key hints: each hint is its keys in `dim` and what they do in `muted`, two spaces
 * apart, after an optional lead. When the line does not fit the width the descriptions go and
 * only the first key of each hint stays, joined by `/`; when even those do not fit, it is clipped.
 */
export function hintsLine(hints: readonly (readonly Span[])[], options: { lead?: readonly Span[]; width: number }): Span[] {
	const shown = hints.filter((hint) => hint.length > 0);
	const lead = options.lead !== undefined && options.lead.length > 0 ? [options.lead] : [];
	const full: Span[] = [text(PAD), ...joinSpans([...lead, ...shown], text(HINT_GAP))];
	if (widthOf(full) <= options.width) {
		return clipSpans(full, options.width);
	}
	// A `/` in the keys of a hint separates alternatives, so what precedes the first one is its first key.
	const keysOnly = shown.map((hint) => hint[0]?.text.split("/")[0] ?? "").join("/");
	return clipSpans([text(PAD), ...joinSpans([...lead, [dim(keysOnly)]], text(HINT_GAP))], options.width);
}

/**
 * The hint line of the dialog. While something of the body is out of view below, the line starts
 * with how many lines that are, in `warning`, and in the summary view confirm reads `show the rest`
 * — save on the row of the model, where it reads `change model`: the picker opens from that row whatever
 * is below it, and nothing starts from it. In a picker view a key types a filter, confirm picks the marked
 * row or opens the levels, and cancel clears the filter or goes back: from the levels to the picker, from
 * the picker to the summary.
 */
export function hintLine(
	keys: KeySource,
	options: { below: number; width: number; script: boolean; models?: boolean; filter?: boolean; model?: boolean },
): Span[] {
	const lead = options.below > 0 ? [span("warning", `${count(options.below, "line")} below`)] : [];
	if (options.models === true) {
		return hintsLine(
			[
				keyHintSpans(arrowText(keys, "tui.select.up", "tui.select.down"), "navigate"),
				keyHintSpans("type", "filter"),
				keyHintSpans(keyText(keys, "tui.select.confirm"), "pick"),
				keyHintSpans(keyText(keys, "tui.select.cancel"), options.filter === true ? "clear" : "back"),
			],
			{ width: options.width, lead },
		);
	}
	const confirm = options.model === true ? "change model" : options.below > 0 && !options.script ? "show the rest" : "select";
	return hintsLine(
		[
			keyHintSpans(arrowText(keys, "tui.select.up", "tui.select.down"), "navigate"),
			keyHintSpans(keyText(keys, "tui.select.confirm"), confirm),
			keyHintSpans(keyText(keys, "tui.select.cancel"), "reject"),
			keyHintSpans(keyText(keys, "app.tools.expand"), options.script ? "summary" : "script"),
		],
		{
			width: options.width,
			lead,
		},
	);
}

/**
 * The text of a key the user typed, or `undefined` when the key is not text: a control character,
 * a sequence of them, or nothing at all. A filter is built from these, so a run of printable
 * characters that was pasted is taken whole, and nothing that could act on the terminal is.
 */
export function typedText(data: string): string | undefined {
	if (data === "") return undefined;
	for (const char of data) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return undefined;
	}
	return data;
}

/** A text without its last character, whole where that character takes more than one UTF-16 unit. */
export function dropLastCharacter(text: string): string {
	return Array.from(text).slice(0, -1).join("");
}

/** What a window of lines leaves out above it and below it. */
export interface WindowSpan {
	/** The index of the first line shown. */
	start: number;
	/** The index after the last line shown. */
	end: number;
	/** How many lines are above the window. */
	above: number;
	/** How many lines are below the window. */
	below: number;
}

/**
 * Which lines of a body a window of `height` lines shows when its top line is `top`. A marker
 * takes a line of its own wherever lines are left out, so a window with both shows two lines
 * fewer, and a window of one line shows a line of the body and no marker. A top past the end
 * shows the end of the body.
 */
export function scrollWindow(total: number, top: number, height: number): WindowSpan {
	const first = Math.max(0, Math.min(top, total - (height - 1)));
	const room = Math.max(1, height - (first > 0 ? 1 : 0));
	let end = Math.min(total, first + room);
	// The marker of what is below takes the last line of the window, but never the only line of the body in it.
	if (end < total) {
		end = Math.max(first + 1, end - 1);
	}
	return { start: first, end, above: first, below: total - end };
}

/** The line that marks a cut of a window, `↓ 6 more` or `↑ 3 above`, in `muted`. */
export function markerLine(glyph: "↓" | "↑", amount: number, what: string): Span[] {
	return [text(PAD), muted(`${glyph} ${amount} ${what}`)];
}

/**
 * The top line of a window of `height` lines over a body of `total` lines that keeps its line `line` in view:
 * the top it had where the line is in the window already, the line itself where the marker went or was scrolled
 * above it, and where it is below a top that makes the line the last of the window, over the marker of what is
 * still below it. A window of two lines or one has no marker below to make room for.
 */
export function topKeeping(total: number, top: number, height: number, line: number): number {
	const window = scrollWindow(total, top, height);
	if (line < window.start) return Math.max(0, line);
	if (line < window.end) return top;
	return Math.max(0, line - Math.max(0, height - 3));
}

/** The rule that closes a screen top or bottom, as wide as the screen. */
export function ruleLine(painter: Painter, width: number): string {
	return painter.fg("border", RULE.repeat(Math.max(0, width)));
}

/** A painted line in at most `width` columns: the last call of every renderer. */
export function oneLine(line: string, width: number): string {
	return truncateToWidth(line, Math.max(1, width), "…");
}

/**
 * A line of spans clipped to the width and painted. The cut is made before painting, so the
 * ellipsis keeps the token of the span it ends; the painted line is cut again as the last call.
 */
export function paintLine(spans: readonly Span[], painter: Painter, width: number): string {
	return oneLine(paintSpans(clipSpans(spans, width), painter), width);
}

/**
 * The theme pi hands an extension, as every surface of the extension paints with it. This is the
 * one place where the two meet: a component and a layout take a `Painter`, and only what pi
 * calls directly, such as a factory for `ctx.ui.custom`, sees its `Theme`.
 */
export function painterOf(theme: Theme): Painter {
	return { fg: (token, text) => theme.fg(token, text), bold: (text) => theme.bold(text) };
}

/**
 * A height clamped the way every screen of the extension is: never below `minimum` and never
 * more than two rows above the bottom of a terminal of `rows`. Where the terminal has fewer rows
 * than the minimum and its two margins, the upper bound wins, so the screen always fits.
 */
export function clampHeight(own: number, minimum: number, rows: number): number {
	const whole = Number.isFinite(rows) ? rows : minimum + 2;
	return Math.max(1, Math.min(Math.max(minimum, own), whole - 2));
}

/** What `ConfirmDialog` needs from its owner: the rows of the terminal, a highlighter, a way to ask for a frame, and the models the user may pick. */
export interface ConfirmDialogDeps {
	/** The rows of the terminal. */
	rows(): number;
	/** Highlights the script for the script view, as pi's `highlightCode(text, "typescript")` does. */
	highlight(code: string, lang: string): readonly string[];
	/** Asks for a new frame after a key changed the dialog: `tui.requestRender` of pi. */
	requestRender(): void;
	/** The models the session offers, as `provider/model`, in the order its picker lists them. Absent is none. */
	models?: readonly string[];
	/** How pi decides the thinking levels of a model. Absent, the picker shows the level of the run and opens no view of levels. */
	thinkingLevels?: ThinkingLevels;
	/**
	 * Called when the user picks a model for every subagent of the run, and with `undefined` when they go
	 * back to what the script and the definitions name. It is called as the user picks, so a pick made
	 * before a rejection reaches the owner too: what the run does with it is the owner's to decide.
	 */
	onModelOverride?(model: string | undefined): void;
	/** Called when the user picks a thinking level for every subagent, and with `undefined` when they keep what the definitions and the session name. */
	onThinkingOverride?(level: string | undefined): void;
}

/** A frame the dialog painted, kept until the width, the rows, or the state changes. */
interface Frame {
	width: number;
	rows: number;
	version: number;
	lines: string[];
}

/** Where the window of one view of the body starts, and what it left out in the last frame. */
interface BodyState {
	top: number;
	above: number;
	below: number;
}

/**
 * The confirmation dialog as pi mounts it in the slot of the editor. It paints the summary of the
 * plan between two rules, the three options under it, and the hints; when the summary does not
 * fit, the body scrolls as one block.
 *
 * No single key approves. Confirm on the first option starts the run only when nothing of the
 * summary is left to see below it: a press before that scrolls to the end, and a press in the
 * script view only returns to the summary. Cancel, or confirm on the second option, rejects.
 *
 * The row of the model closes the facts of the summary, among the settings of the run, and the marker walks
 * over it before the options: one press of `tui.select.up` from `Approve and start` reaches it, the window
 * of the body shows it as the marker arrives on it, wherever the body was scrolled to, and confirm on it opens the
 * picker of models. The picker is a body of its own that shows none of the options, and gives their lines to its
 * window: the selection keys move a marker of its own, a typed key narrows the models to those that match it, confirm
 * picks the entry it is on and returns to the summary on the row of the model, which the window shows again and which
 * then says what every subagent will run on, and cancel clears the filter or, with none, returns to the summary with
 * nothing changed. The first row of the
 * picker is the thinking level, which stays whatever the filter leaves; confirm on it opens the levels the
 * model in effect supports, confirm there picks one and returns to the picker, and the row of the model then
 * says the level every subagent thinks at, as the model in effect supports it.
 *
 * The signal of the call that asked for the run closes the dialog as a rejection when it fires:
 * the user aborted the call, and nothing it asked for may start after its turn.
 */
export class ConfirmDialog implements Component {
	private readonly painter: Painter;
	/** The plan as the dialog opened on it: it sets the height, as a model the user picks changes the summary and not the height, and it holds the level of the session, which the run goes back to when the user keeps what it names. */
	private readonly opening: PlanView;
	private plan: PlanView;
	private readonly keys: KeySource;
	private readonly deps: ConfirmDialogDeps;
	private readonly answer: (result: ConfirmResult) => void;
	private readonly signal: AbortSignal | undefined;
	/** The models the session offers, each once, in its order. */
	private readonly models: readonly string[];
	/** The row the marker is on: the row of the model among the facts, or one of the options under them. */
	private selected = APPROVE;
	/** Whether the next frame has to show the row of the model: the marker has just arrived on it, or a picker has just closed on it. */
	private reveal = false;
	private view: View = "summary";
	private readonly body: Record<View, BodyState> = {
		summary: { top: 0, above: 0, below: 0 },
		script: { top: 0, above: 0, below: 0 },
		models: { top: 0, above: 0, below: 0 },
		thinking: { top: 0, above: 0, below: 0 },
	};
	/** The row of the open picker view the marker is on, as an index into its entries. */
	private mark = 0;
	/** What the user typed into the open picker view, which narrows its rows to those that match it. */
	private query = "";
	/** The model the user picked for every subagent; undefined while they kept what the run names. */
	private override: string | undefined;
	/** The thinking level the user picked for every subagent, as they chose it; undefined while they kept what the definitions and the session name. */
	private thinkingOverride: string | undefined;
	private script: readonly string[] | undefined;
	private frame: Frame | undefined;
	/** Counts every change of the state, so a frame painted before one is never handed out after it. */
	private version = 0;
	/** The lines of the body window in the last frame. */
	private window = 1;
	private closed = false;
	private readonly onAbort = (): void => this.close("rejected");

	constructor(
		painter: Painter,
		plan: PlanView,
		keys: KeySource,
		deps: ConfirmDialogDeps,
		done: (result: ConfirmResult) => void,
		signal?: AbortSignal,
	) {
		this.painter = painter;
		this.opening = plan;
		this.plan = plan;
		this.keys = keys;
		this.deps = deps;
		this.answer = done;
		this.signal = signal;
		this.models = [...new Set(deps.models ?? [])];
		this.override = plan.modelOverride;
		this.thinkingOverride = plan.thinkingOverride;
		// The summary says the level in effect off the plan, so the plan carries it clamped from the start.
		this.plan = this.withLevel(plan);
		signal?.addEventListener("abort", this.onAbort);
		// The call may have been aborted between the moment pi mounted nothing and this one.
		if (signal?.aborted === true) this.close("rejected");
	}

	/**
	 * Lets the dialog go, as pi does once it answered and when its runtime is replaced: the signal
	 * of the call reaches nothing from here on, so a dialog pi took down answers nothing later.
	 */
	dispose(): void {
		this.signal?.removeEventListener("abort", this.onAbort);
	}

	/** The lines of the dialog, the same array while the terminal size and the state are the same. */
	render(width: number): readonly string[] {
		const rows = this.deps.rows();
		const frame = this.frame;
		if (frame !== undefined && frame.width === width && frame.rows === rows && frame.version === this.version) {
			return frame.lines;
		}
		const lines = this.paint(width, dialogHeight(this.opening, { width, rows }));
		this.frame = { width, rows, version: this.version, lines };
		return lines;
	}

	/** Drops what was painted, as a theme change asks for: the next frame is painted from the start. */
	invalidate(): void {
		this.frame = undefined;
		this.script = undefined;
	}

	/** The keys of the dialog. The selection keys move the marker, the page keys scroll, confirm chooses, and cancel rejects or leaves the picker. */
	handleInput(data: string): void {
		if (this.closed) {
			return;
		}
		const keys = this.keys;
		if (this.view === "models" || this.view === "thinking") {
			this.handlePickerInput(data);
			return;
		} else if (keys.matches(data, "app.tools.expand")) {
			this.view = this.view === "script" ? "summary" : "script";
			// The row of the model is a row of the summary, which the script view does not show: a marker on it goes down to the option that approves.
			if (this.view === "script") this.selected = Math.max(this.selected, APPROVE);
		} else if (keys.matches(data, "tui.select.up")) {
			// The row of the model is a row of the summary, which the script view does not show: there the marker stops on the option that approves.
			const top = this.view === "script" ? APPROVE : MODEL;
			// The marker arrives on the row of the model from the option that approves: the next frame shows the row.
			if (this.selected === APPROVE && top === MODEL) this.reveal = true;
			this.selected = Math.max(top, this.selected - 1);
		} else if (keys.matches(data, "tui.select.down")) {
			this.selected = Math.min(ROWS - 1, this.selected + 1);
		} else if (keys.matches(data, "tui.select.pageUp")) {
			this.scrollBy(-this.page());
		} else if (keys.matches(data, "tui.select.pageDown")) {
			this.scrollBy(this.page());
		} else if (keys.matches(data, "tui.select.cancel")) {
			this.close("rejected");
			return;
		} else if (keys.matches(data, "tui.select.confirm")) {
			this.confirm();
			if (this.closed) {
				return;
			}
		} else {
			// Any other key does nothing: the dialog can open while the user is typing.
			return;
		}
		this.version += 1;
		this.deps.requestRender();
	}

	/**
	 * The keys of a picker view: the selection keys move its marker, the page keys scroll it, backspace and
	 * the other printable keys edit the filter, confirm picks or opens the levels, and cancel clears the
	 * filter, leaves the levels for the picker, or goes back to the summary.
	 */
	private handlePickerInput(data: string): void {
		const keys = this.keys;
		if (keys.matches(data, "tui.select.up")) {
			this.moveMark(-1);
		} else if (keys.matches(data, "tui.select.down")) {
			this.moveMark(1);
		} else if (keys.matches(data, "tui.select.pageUp")) {
			this.scrollBy(-this.page());
		} else if (keys.matches(data, "tui.select.pageDown")) {
			this.scrollBy(this.page());
		} else if (keys.matches(data, "tui.editor.deleteCharBackward")) {
			this.setFilter(dropLastCharacter(this.query));
		} else if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "app.tools.expand")) {
			// The filter clears first, so that every row is back; then the levels give way to the picker, and the picker to the summary.
			if (this.query !== "") {
				this.setFilter("");
			} else if (this.view === "thinking") {
				this.openModels();
			} else {
				this.backToSummary();
			}
		} else if (keys.matches(data, "tui.select.confirm")) {
			if (this.view === "models" && this.entry()?.kind === "thinking") {
				this.openThinking();
			} else if (this.view === "thinking") {
				this.pickThinking();
			} else {
				this.pickModel();
			}
		} else {
			const typed = typedText(data);
			if (typed === undefined) {
				return;
			}
			this.setFilter(this.query + typed);
		}
		this.version += 1;
		this.deps.requestRender();
	}

	/**
	 * The lines of one frame: rule, title, the window of the body, the options, a blank line, the hints, rule.
	 * A picker view shows no options and gives their lines to its window, so the hints stay on the same rows in
	 * every view.
	 */
	private paint(width: number, height: number): string[] {
		const painter = this.painter;
		const lines: string[] = [
			ruleLine(painter, width),
			paintLine([text(PAD), span("accent", `Run workflow: ${this.plan.name}`, true)], painter, width),
		];
		const picker = isPicker(this.view);
		// The blank line before the hints is the first to go where the terminal leaves no room for the body.
		const spare = height - FRAME_LINES + (picker ? OPTIONS.length : 0);
		const onModel = this.selected === MODEL && !picker;
		// The marker has just arrived on the row of the model, or a picker has just closed on it: the window shows the row. After that the page keys scroll the body as anywhere else.
		const arrived = onModel && this.reveal;
		this.reveal = false;
		lines.push(...this.bodyWindow(width, Math.max(1, spare), arrived ? modelRow(this.plan, width) : undefined));
		if (!picker) {
			for (const option of optionLines(this.selected)) {
				lines.push(paintLine(option, painter, width));
			}
		}
		if (spare >= 1) {
			lines.push("");
		}
		const hints = hintLine(this.keys, {
			below: this.body[this.view].below,
			width,
			script: this.view === "script",
			models: picker,
			filter: this.query !== "",
			model: onModel,
		});
		lines.push(paintLine(hints, painter, width), ruleLine(painter, width));
		return lines.slice(0, Math.max(1, height));
	}

	/**
	 * The lines of the body that fit the window: the body between a marker for what is above it
	 * and one for what is below. `keep` is a line the window has to show — the row of the model, as the marker
	 * arrives on it — and the window moves to it first. A body shorter than the window is followed by blank
	 * lines, so the options and the hints stay on the same rows in every view. A window of one line
	 * has no room for a marker.
	 */
	private bodyWindow(width: number, height: number, keep?: number): string[] {
		this.window = height;
		const view = this.view;
		const body = this.linesOf(view, width);
		const state = this.body[view];
		if (keep !== undefined) state.top = topKeeping(body.length, state.top, height, keep);
		const window = scrollWindow(body.length, state.top, height);
		const markers = height >= 2;
		state.top = window.start;
		state.above = window.above;
		state.below = window.below;
		const lines: string[] = [];
		if (markers && window.above > 0) {
			lines.push(paintLine(markerLine("↑", window.above, "above"), this.painter, width));
		}
		lines.push(...body.slice(window.start, window.end));
		if (markers && window.below > 0) {
			lines.push(paintLine(markerLine("↓", window.below, "more"), this.painter, width));
		}
		while (lines.length < height) {
			lines.push("");
		}
		return lines;
	}

	/**
	 * The lines of the body of a view, painted. The summary marks its row of the model while the marker is on it.
	 * The script is highlighted once and kept until `invalidate()`, as a theme change asks for a highlight in
	 * the new colors.
	 */
	private linesOf(view: View, width: number): string[] {
		if (view === "summary") {
			const summary = summaryBody(this.plan, width, this.selected === MODEL ? "model" : undefined);
			return summary.map((line) => paintLine(line, this.painter, width));
		}
		if (view === "models") {
			return modelPickerBody(this.plan, this.models, this.query, this.level(), this.mark, width).map((line) =>
				paintLine(line, this.painter, width),
			);
		}
		if (view === "thinking") {
			return thinkingBody(this.model(), this.levels(), this.query, this.clampNote(), this.mark, width).map((line) =>
				paintLine(line, this.painter, width),
			);
		}
		if (this.script === undefined) {
			// The source is model-authored: its escape sequences go before the highlighter adds its own.
			this.script = this.deps.highlight(cleanScript(this.plan.script.text), "typescript");
		}
		return scriptBody(this.painter, this.script, width);
	}

	/** How many lines a page of the body moves: the window without its two markers, and at least one. */
	private page(): number {
		return Math.max(1, this.window - 2);
	}

	private scrollBy(lines: number): void {
		this.body[this.view].top = Math.max(0, this.body[this.view].top + lines);
	}

	/**
	 * Scrolls the view to its end: its last line is the bottom line of the window. Nothing is
	 * left below from here on, whatever a frame painted before this knows.
	 */
	private scrollToEnd(view: View): void {
		this.body[view].top = TO_END;
		this.body[view].below = 0;
	}

	/** What confirm does on the row the marker is on. */
	private confirm(): void {
		if (this.selected === MODEL) {
			this.openModels();
		} else if (this.selected === APPROVE) {
			if (this.view === "script") {
				// Nothing starts from the script view: it returns to the summary, which still has to be seen to its end.
				this.view = "summary";
			} else if (this.body.summary.below > 0) {
				this.scrollToEnd("summary");
			} else {
				this.close("approved");
			}
		} else if (this.selected === APPROVE + 1) {
			this.close("rejected");
		} else {
			this.view = this.view === "script" ? "summary" : "script";
		}
	}

	/** The model every subagent runs on, as the plan stands; empty for the model of the session. */
	private model(): string {
		return effectiveModel(this.plan);
	}

	/** The thinking levels of the model every subagent runs on, as pi decides them; empty when the session offers none. */
	private levels(): readonly string[] {
		return this.deps.thinkingLevels?.levels(this.model()) ?? [];
	}

	/**
	 * The plan as a pick leaves it: the thinking level of the plan is the level every subagent runs at — the one the user
	 * chose, else the level of the session the dialog opened on — clamped to the model in effect as pi clamps it where the
	 * subagents run. The summary reads the level off the plan, so its row of the model says it as the run will think. Empty when
	 * nothing names one.
	 */
	private withLevel(plan: PlanView): PlanView {
		const wanted = plan.thinkingOverride ?? this.opening.thinking;
		if (wanted === "") return { ...plan, thinking: "" };
		return { ...plan, thinking: this.deps.thinkingLevels?.clamp(effectiveModel(plan), wanted) ?? wanted };
	}

	/** The thinking level every subagent runs at, as the plan stands, which `withLevel` keeps clamped to the model in effect. */
	private level(): string {
		return this.plan.thinking;
	}

	/** What the thinking view says between its head and its rows when the level the user chose runs at another. */
	private clampNote(): string | undefined {
		const chosen = this.thinkingOverride;
		if (chosen === undefined || chosen === this.level()) return undefined;
		const model = this.model() === "" ? "the model of the session" : this.model();
		return `${chosen} is not a level of ${model} · runs at ${this.level()}`;
	}

	/** The rows of the open picker view, in the order the marker moves through them. */
	private entries(): PickerEntry[] {
		if (this.view === "thinking") return thinkingView(this.levels(), this.query, this.clampNote()).entries;
		return pickerView(this.plan, this.models, this.query, this.level()).entries;
	}

	/** The height of the body of the open picker view, as it is drawn. */
	private viewLines(): number {
		if (this.view === "thinking") return thinkingView(this.levels(), this.query, this.clampNote()).lines;
		return pickerView(this.plan, this.models, this.query, this.level()).lines;
	}

	/** The row the marker of the open picker view is on. */
	private entry(): PickerEntry | undefined {
		return this.entries()[this.mark];
	}

	/** Opens the picker of models on what the run does now: the row that keeps, or the model the user picked before, with no filter. */
	private openModels(): void {
		this.query = "";
		this.view = "models";
		this.mark = this.markOfTheRun();
		this.body.models.top = 0;
		// The window starts at the top, and follows the marker only where the marked row is below what it shows.
		if (this.window > 1) this.followMark();
	}

	/**
	 * Opens the levels of the model in effect on the level every subagent runs at: the entry that keeps when the
	 * user chose none, else the level the model runs at for the one they chose. Nothing opens where the session
	 * offers no levels, and the picker stays.
	 */
	private openThinking(): void {
		if (this.deps.thinkingLevels === undefined) return;
		this.query = "";
		this.view = "thinking";
		this.mark = this.markOfTheRun();
		this.body.thinking.top = 0;
		if (this.window > 1) this.followMark();
	}

	/**
	 * Narrows the open picker view to the rows that match what the user typed. The marker stays where it was,
	 * within the rows that are left, and goes back to the row the run keeps when the filter is cleared.
	 */
	private setFilter(query: string): void {
		this.query = query;
		this.mark = query === "" ? this.markOfTheRun() : Math.min(this.mark, Math.max(0, this.entries().length - 1));
		this.body[this.view].top = 0;
		this.followMark();
	}

	/** The row the run keeps in the open picker view with no filter: the level it runs at, or the model it runs on. */
	private markOfTheRun(): number {
		if (this.view === "thinking") {
			return this.thinkingOverride === undefined ? 0 : Math.max(0, 1 + this.levels().indexOf(this.level()));
		}
		return this.override === undefined ? 1 : Math.max(1, 2 + this.models.indexOf(this.override));
	}

	/** Moves the marker of the open picker view by `delta` rows, within them, and keeps the marked row in view. */
	private moveMark(delta: number): void {
		const rows = this.entries().length;
		if (rows === 0) return;
		this.mark = Math.max(0, Math.min(rows - 1, this.mark + delta));
		this.followMark();
	}

	/** Scrolls the open picker view so its marked row is in the window: up to it when it went above, down to it when it went below. */
	private followMark(): void {
		const state = this.body[this.view];
		const head = this.view === "thinking" ? PICKER_HEAD + (this.clampNote() === undefined ? 0 : 1) : PICKER_HEAD;
		state.top = topKeeping(this.viewLines(), state.top, this.window, head + this.mark);
	}

	/** Picks the model row the marker is on: the run runs on that model, or on what it names again, and the row of the model says so. */
	private pickModel(): void {
		const entry = this.entry();
		// The row of the thinking level opens the levels instead, and a filter that matches nothing leaves nothing to pick.
		if (entry === undefined || entry.kind === "thinking") {
			return;
		}
		this.override = entry.value;
		this.plan = { ...this.plan, modelOverride: this.override };
		if (this.override === undefined) delete this.plan.modelOverride;
		// The level in effect follows the model: one the model picked lacks runs at the nearest level it has.
		this.plan = this.withLevel(this.plan);
		this.deps.onModelOverride?.(this.override);
		this.query = "";
		this.backToSummary();
	}

	/** Leaves the picker for the summary, on the row of the model, which the frame shows: the pick or the walk back ends where it began. */
	private backToSummary(): void {
		this.view = "summary";
		this.reveal = true;
	}

	/**
	 * Picks the level the marker of the thinking view is on: every subagent thinks at it, or at what the definitions
	 * and the session name again, and the view returns to the picker of models, which leads back to the row of the model.
	 */
	private pickThinking(): void {
		const entry = this.entry();
		if (entry === undefined || (entry.kind !== "level" && entry.kind !== "keep")) {
			return;
		}
		this.thinkingOverride = entry.kind === "level" ? entry.value : undefined;
		this.plan = { ...this.plan };
		if (this.thinkingOverride === undefined) delete this.plan.thinkingOverride;
		else this.plan.thinkingOverride = this.thinkingOverride;
		this.plan = this.withLevel(this.plan);
		this.deps.onThinkingOverride?.(this.thinkingOverride);
		this.openModels();
	}

	private close(result: ConfirmResult): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.answer(result);
	}
}

/**
 * The factory pi hands to `ctx.ui.custom<"approved" | "rejected">`. Of what pi passes in it
 * names only what the dialog uses, so a test hands in a `TuiSource` and a `KeySource` of its own
 * where pi hands in its TUI and its `KeybindingsManager`.
 */
export type ConfirmDialogFactory = (
	tui: TuiSource,
	theme: Theme,
	keybindings: KeySource,
	done: (result: ConfirmResult) => void,
) => ConfirmDialog;

/** What the factory of the dialog needs beside what pi hands in. */
export interface ConfirmDialogFactoryDeps {
	/** What the new run will do. */
	plan: PlanView;
	/** Highlights the script for the script view: pi's `highlightCode`. */
	highlight(code: string, lang: string): readonly string[];
	/**
	 * The signal pi gave the tool call that asks for the run. When it fires the dialog
	 * closes as a rejection: the user aborted the call, and the engine then starts nothing.
	 */
	signal?: AbortSignal;
	/** The models the session offers for the row of the model, as `provider/model`; the picker lists none without them. */
	models?: readonly string[];
	/** How pi decides the thinking levels of a model; the picker shows the level of the run and opens no view of levels without it. */
	thinkingLevels?: ThinkingLevels;
	/** Hears the model the user picks for every subagent, and `undefined` when they keep what the run names. */
	onModelOverride?(model: string | undefined): void;
	/** Hears the thinking level the user picks for every subagent, and `undefined` when they keep what the definitions and the session name. */
	onThinkingOverride?(level: string | undefined): void;
}

/**
 * The factory for `ctx.ui.custom<"approved" | "rejected">(…)`. It reads the rows from the terminal
 * of pi and paints with the theme and the keybindings pi hands in, so the dialog follows a
 * resize and the keys the user configured.
 */
export function confirmDialogFactory(deps: ConfirmDialogFactoryDeps): ConfirmDialogFactory {
	return (tui, theme, keybindings, done) =>
		new ConfirmDialog(
			painterOf(theme),
			deps.plan,
			keybindings,
			{
				rows: () => tui.terminal.rows,
				highlight: deps.highlight,
				requestRender: () => tui.requestRender(),
				models: deps.models,
				...(deps.thinkingLevels === undefined ? {} : { thinkingLevels: deps.thinkingLevels }),
				onModelOverride: deps.onModelOverride,
				onThinkingOverride: deps.onThinkingOverride,
			},
			done,
			deps.signal,
		);
}
