/**
 * The confirmation dialog of a new run: everything the run will do,
 * listed before anything starts — the phases, the command set, the model, the tools, the agent
 * definitions, MCP, the budgets, and every warning — and three options under it.
 *
 * `summaryBody`, `scriptBody`, `dialogHeight`, `optionLines`, and `hintLine` are pure: they take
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
import type { AgentLimitView, PlanView } from "./view.ts";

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

/** The lines of the dialog that are not its body: two rules, the title, three options, a blank line, and the hints. */
const FRAME_LINES = 8;

/** The gutter of the script view: a rail and a space. */
const GUTTER = "│ ";

const SEPARATOR = " · ";
const HINT_GAP = "  ";

/** The three options, in the order the marker moves through them. */
const OPTIONS = ["Approve and start", "Reject", "View script"] as const;

/** What the dialog shows as its body: the summary of the plan, or the script. */
type View = "summary" | "script";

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
 * What the summary states about the run: the counts, the command set with one row per command,
 * and everything else the user approves. The command set is never folded.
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
		fact(
			"Model",
			joinSpans(
				[[text(plan.model === "" ? "session model" : cleanLine(plan.model))], [text(`MCP ${plan.mcp ? "on" : "off"}`)]],
				separator,
			),
		),
		fact("Tools", [text(plan.tools.length === 0 ? "none" : plan.tools.map((tool) => cleanLine(tool)).join(", "))]),
		...definitionFacts(plan),
		budgetFact(plan),
		...plan.warnings.map((warning) => fact("Warning", [span("warning", cleanLine(warning))])),
	].filter((entry) => entry.rows.length > 0);
}

/**
 * The lines of one fact: the label in a column of twelve in `muted` and the first row beside
 * it; every other row, and every line a row wraps to, starts under that first row. Below
 * `INLINE_LABEL_COLUMNS` the label goes inline (`Will run: …`). Every line is at most `width`.
 */
function factLines(entry: Fact, width: number): Span[][] {
	const padding = " ".repeat(Math.max(0, LABEL_COLUMNS - visibleWidth(entry.label)));
	const lead = width < INLINE_LABEL_COLUMNS ? `${entry.label}: ` : `${entry.label}${padding}`;
	const room = Math.max(1, width - PAD.length - visibleWidth(lead));
	const indent = text(`${PAD}${" ".repeat(visibleWidth(lead))}`);
	const lines: Span[][] = [];
	for (const [index, row] of entry.rows.entries()) {
		for (const [position, wrapped] of wrapSpans(row, room).entries()) {
			lines.push(clipSpans([index === 0 && position === 0 ? muted(`${PAD}${lead}`) : indent, ...wrapped], width));
		}
	}
	return lines.length > 0 ? lines : [[muted(`${PAD}${lead}`)]];
}

/**
 * The body of the dialog in the summary view, every line there is: where the script came from,
 * the planned graph, and the facts, a blank line between them and one after them. A body that
 * does not fit the height of `dialogHeight` scrolls as one block.
 */
export function summaryBody(plan: PlanView, width: number): Span[][] {
	const body: Span[][] = [sourceLine(plan, width), []];
	if (plan.phases.length > 0) {
		body.push(
			...graphRows(plan.phases, width - PAD.length, { planned: true }).map((row) => clipSpans([text(PAD), ...row], width)),
		);
		body.push([]);
	}
	body.push(...factsOf(plan).flatMap((fact) => factLines(fact, width)));
	body.push([]);
	return body;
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

/**
 * The height of the dialog for a plan in a terminal: the height of its whole summary, never less
 * than 14 and never more than two rows above the bottom of the terminal. Where the terminal has
 * fewer than 16 rows the upper bound wins, so the dialog always fits it. The script view has the
 * same height, and nothing that changes while the dialog is open moves it.
 */
export function dialogHeight(plan: PlanView, size: ScreenSize): number {
	return clampHeight(FRAME_LINES + summaryBody(plan, size.width).length, MINIMUM_HEIGHT, size.rows);
}

/** The three options with the marker on the selected one. The marker and its label are `accent`; the others are `text`. */
export function optionLines(selected: number): Span[][] {
	return OPTIONS.map((option, index): Span[] =>
		index === selected ? [text(PAD), span("accent", `${MARKER} ${option}`)] : [text(`${PAD}  ${option}`)],
	);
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
 * with how many lines that are, in `warning`, and in the summary view confirm reads `show the rest`.
 */
export function hintLine(keys: KeySource, options: { below: number; width: number; script: boolean }): Span[] {
	return hintsLine(
		[
			keyHintSpans(arrowText(keys, "tui.select.up", "tui.select.down"), "navigate"),
			keyHintSpans(keyText(keys, "tui.select.confirm"), options.below > 0 && !options.script ? "show the rest" : "select"),
			keyHintSpans(keyText(keys, "tui.select.cancel"), "reject"),
			keyHintSpans(keyText(keys, "app.tools.expand"), options.script ? "summary" : "script"),
		],
		{
			width: options.width,
			lead: options.below > 0 ? [span("warning", `${count(options.below, "line")} below`)] : [],
		},
	);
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

/** What `ConfirmDialog` needs from its owner: the rows of the terminal, a highlighter, and a way to ask for a frame. */
export interface ConfirmDialogDeps {
	/** The rows of the terminal. */
	rows(): number;
	/** Highlights the script for the script view, as pi's `highlightCode(text, "typescript")` does. */
	highlight(code: string, lang: string): readonly string[];
	/** Asks for a new frame after a key changed the dialog: `tui.requestRender` of pi. */
	requestRender(): void;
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
 * The signal of the call that asked for the run closes the dialog as a rejection when it fires:
 * the user aborted the call, and nothing it asked for may start after its turn.
 */
export class ConfirmDialog implements Component {
	private readonly painter: Painter;
	private readonly plan: PlanView;
	private readonly keys: KeySource;
	private readonly deps: ConfirmDialogDeps;
	private readonly answer: (result: ConfirmResult) => void;
	private readonly signal: AbortSignal | undefined;
	private selected = 0;
	private view: View = "summary";
	private readonly body: Record<View, BodyState> = {
		summary: { top: 0, above: 0, below: 0 },
		script: { top: 0, above: 0, below: 0 },
	};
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
		this.plan = plan;
		this.keys = keys;
		this.deps = deps;
		this.answer = done;
		this.signal = signal;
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
		const lines = this.paint(width, dialogHeight(this.plan, { width, rows }));
		this.frame = { width, rows, version: this.version, lines };
		return lines;
	}

	/** Drops what was painted, as a theme change asks for: the next frame is painted from the start. */
	invalidate(): void {
		this.frame = undefined;
		this.script = undefined;
	}

	/** The keys of the dialog. The selection keys move the marker, the page keys scroll, confirm chooses, and cancel rejects. */
	handleInput(data: string): void {
		if (this.closed) {
			return;
		}
		const keys = this.keys;
		if (keys.matches(data, "app.tools.expand")) {
			this.view = this.view === "script" ? "summary" : "script";
		} else if (keys.matches(data, "tui.select.up")) {
			this.selected = Math.max(0, this.selected - 1);
		} else if (keys.matches(data, "tui.select.down")) {
			this.selected = Math.min(OPTIONS.length - 1, this.selected + 1);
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

	/** The lines of one frame: rule, title, the window of the body, the options, a blank line, the hints, rule. */
	private paint(width: number, height: number): string[] {
		const painter = this.painter;
		const lines: string[] = [
			ruleLine(painter, width),
			paintLine([text(PAD), span("accent", `Run workflow: ${this.plan.name}`, true)], painter, width),
		];
		// The blank line before the hints is the first to go where the terminal leaves no room for the body.
		const spare = height - FRAME_LINES;
		lines.push(...this.bodyWindow(width, Math.max(1, spare)));
		for (const option of optionLines(this.selected)) {
			lines.push(paintLine(option, painter, width));
		}
		if (spare >= 1) {
			lines.push("");
		}
		const hints = hintLine(this.keys, { below: this.body[this.view].below, width, script: this.view === "script" });
		lines.push(paintLine(hints, painter, width), ruleLine(painter, width));
		return lines.slice(0, Math.max(1, height));
	}

	/**
	 * The lines of the body that fit the window: the body between a marker for what is above it
	 * and one for what is below. A body shorter than the window is followed by blank lines, so
	 * the options and the hints stay on the same rows in every view. A window of one line has
	 * no room for a marker.
	 */
	private bodyWindow(width: number, height: number): string[] {
		this.window = height;
		const view = this.view;
		const body = this.linesOf(view, width);
		const state = this.body[view];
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
	 * The lines of the body of a view, painted. The script is highlighted once and kept until
	 * `invalidate()`, as a theme change asks for a highlight in the new colors.
	 */
	private linesOf(view: View, width: number): string[] {
		if (view === "summary") {
			return summaryBody(this.plan, width).map((line) => paintLine(line, this.painter, width));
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

	/** What confirm does on the option the marker is on. */
	private confirm(): void {
		if (this.selected === 0) {
			if (this.view === "script") {
				// Nothing starts from the script view: it returns to the summary, which still has to be seen to its end.
				this.view = "summary";
			} else if (this.body.summary.below > 0) {
				this.scrollToEnd("summary");
			} else {
				this.close("approved");
			}
		} else if (this.selected === 1) {
			this.close("rejected");
		} else {
			this.view = this.view === "script" ? "summary" : "script";
		}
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
			{ rows: () => tui.terminal.rows, highlight: deps.highlight, requestRender: () => tui.requestRender() },
			done,
			deps.signal,
		);
}
