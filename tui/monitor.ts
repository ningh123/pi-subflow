/**
 * The `/workflow` monitor: the runs of the workspace, the detail of one
 * of them with its five sections, and the transcript of one of its subagents.
 *
 * `layoutList` and `layoutDetail` are pure. They take the views of the runs or of one run, the
 * size of the terminal, where the monitor stands, and the keys, and return the lines of one
 * frame, so every rule of the monitor is tested without a TUI. `MonitorView` keeps where the
 * monitor stands — the level, the run, the section, the selection, the scroll — and answers the
 * keys that move it. It fetches nothing itself: its owner implements `MonitorSource`, and it
 * reads no clock and no file, only `now()` of its source.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Key,
	matchesKey,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	arrowText,
	clampHeight,
	clipTail,
	formatMinutes,
	hintsLine,
	type KeySource,
	keyHintSpans,
	keyText,
	markerLine,
	painterOf,
	paintLine,
	type ScreenSize,
	scrollWindow,
	type TuiSource,
	type WindowSpan,
	wrapSpans,
} from "./confirm.ts";
import {
	cleanLine,
	clip,
	clipSpans,
	formatDuration,
	formatTokens,
	formatUsd,
	joinSpans,
	type Painter,
	type Span,
	span,
	spanText,
	type Token,
} from "./format.ts";
import { graphLine, graphRows } from "./graph.ts";
import { flattenItem, isRecord, valueText } from "./item-text.ts";

export { flattenItem };

import type { HoleView, QuestionView, RunSnapshot, RunSummary, RunView, StepState, StepView, Waiting } from "./view.ts";

/** One message of a subagent's session, as the transcript view draws it. */
export interface TranscriptLine {
	/** `user`, `assistant`, `toolCall`, or `toolResult`. Any other role is drawn as text. */
	role: string;
	/** The message. For a tool call, the name of the tool and its arguments. */
	text: string;
}

/**
 * A preset artifact of a run — a chart, a table, a row of metric tiles, or a board — with the
 * items that feed it. `spec` is its declaration as the script made it: the fields each part reads
 * from an item, as a dot path such as `timing.after`.
 */
export interface PresetView {
	id: string;
	kind: "chart" | "table" | "metrics" | "board";
	title: string;
	spec: Readonly<Record<string, unknown>>;
	/** The items reported with the id of the artifact as their tag, oldest first. */
	items: readonly unknown[];
}

/** One run as the monitor reads it: the snapshot of the run and the presets its reported items feed. */
export interface MonitorSnapshot extends RunSnapshot {
	presets: readonly PresetView[];
}

/**
 * What closes the monitor with something for its caller to do. The caller puts `text` in the
 * editor, so the reply or the steer reaches the run through the main agent and its tool call.
 */
export type MonitorAction =
	| { kind: "steer"; runId: string; runName: string; agent: string; text: string }
	| { kind: "reply"; runId: string; questionId: string; agent: string; text: string }
	| { kind: "fill"; runId: string; holeId: string; path: string; line: number; text: string };

/**
 * What the monitor needs and cannot fetch itself. Its owner implements it; the monitor only
 * calls. Nothing here is called while a frame is laid out except `runs()`, `snapshot()`,
 * `transcript()`, and `now()`, which hand out views; `revision()` is called between the frames,
 * where a tick reads whether anything changed without asking for the runs themselves.
 */
export interface MonitorSource {
	/** Every run of the workspace, in any order: the list puts them in theirs. */
	runs(): readonly RunSummary[];
	/** One run with everything the monitor shows of it, or `undefined` when no such run is known. */
	snapshot(runId: string): MonitorSnapshot | undefined;
	/** The last `lines` messages of the session of one subagent of a run, oldest first. */
	transcript(runId: string, agent: string, lines: number): readonly TranscriptLine[];
	/** Stops a run. */
	stop(runId: string): void;
	/** Pauses a run, or the running ask of one of its agents when `agent` is given. What is paused resumes. */
	pause(runId: string, agent?: string): void;
	/** Resumes a run that was paused, and one that was stopped by replaying its journal. */
	resume(runId: string): void;
	/** Whether the live panel is shown. */
	panelEnabled(): boolean;
	/** Shows or hides the live panel: the state that `/workflow widget on` and `off` set. */
	setPanel(enabled: boolean): void;
	/** The current time in epoch ms. */
	now(): number;
	/** A number that grows by one at every change of any run, so a tick reads whether one did without laying a frame out. */
	revision(): number;
	/** Calls `listener` whenever a run changed; returns what stops the calls. */
	subscribe(listener: () => void): () => void;
}

/** The sections of the run detail, in the order of their tabs. */
export type MonitorSection = "steps" | "log" | "items" | "artifacts" | "inbox";

/** The sections, in the order of their tabs and of the digits that jump to them. */
export const SECTIONS: readonly MonitorSection[] = ["steps", "log", "items", "artifacts", "inbox"];

/** How many messages the transcript view asks a source for. */
export const TRANSCRIPT_LINES = 20;

/**
 * Where the monitor stands. `MonitorView` keeps it and the layouts read it. A top past the end
 * of what is shown (infinity) keeps the end in the window, which is how a log follows its tail.
 */
export interface MonitorState {
	/** The list of the runs, or the detail of the run that `runId` names. */
	level: "list" | "detail";
	runId?: string;
	section: MonitorSection;
	/** The agent whose transcript stands in for the section while it is set. */
	transcript?: string;
	/** The table of keys stands in for the body. */
	help: boolean;
	/** A stop waits for `y` on this run. */
	stopping?: string;
	/** The row the marker is on: a run of the list, a step, or an item of the inbox. */
	selected: number;
	/** The first line of the window. Infinity keeps the end of what is shown in the window. */
	top: number;
	/** A line that stands in for the hints until the next key, as when a resume is refused. */
	notice?: string;
}

/** Where the monitor stands when it opens: the list, its first run marked. */
export function monitorState(): MonitorState {
	return { level: "list", section: "steps", help: false, selected: 0, top: 0 };
}

/**
 * One frame of the monitor as a layout makes it, with what a click needs: the line the window is
 * drawn from, where each row starts in it, and the columns the tabs start at.
 */
export interface MonitorScreen {
	/**
	 * The lines of the frame, from rule to rule. Each is cut to the width of the terminal where it is
	 * painted; a marker row (`↓ N more`) can measure past that width below 12 columns, and that cut
	 * is what holds the bound.
	 */
	lines: readonly (readonly Span[])[];
	/** Which lines of the body the window shows. */
	window: WindowSpan;
	/** The line of the frame the window is drawn from. */
	windowRow: number;
	/** For each row of the body, the line it starts on inside the window, counted from its first line. */
	rowLines: readonly number[];
	/** The column each tab starts at on the line of the tabs, when the frame has them. */
	tabStarts: readonly number[];
	/** The line of the frame that holds the tabs, when the frame has them. */
	tabRow?: number;
}

/** One column of left padding, as in the dialogs of pi. */
const PAD = " ";

/** The glyph of the selected row. */
const MARKER = "▸";

/** The lead of a row of the list and of the steps table: the padding, the marker, a space, the glyph, and two spaces. */
const ROW_LEAD = 6;

/** The column of the state of a run in the list. */
const STATUS_COLUMNS = 12;

/** The name of a run keeps this many columns in the list while a column can be dropped for it. */
const NAME_COLUMNS = 24;

/** A header keeps at least this many columns of a name and clips the end. */
const NAME_FLOOR = 8;

/** The widest an agent is in the steps table. */
const AGENT_COLUMNS = 10;

/** The widest a phase is in a table. */
const PHASE_COLUMNS = 12;

/** The widest an activity is in the steps table. */
const ACTIVITY_COLUMNS = 19;

/** The step keeps this many columns in the steps table while a column can be dropped for it. */
const STEP_COLUMNS = 16;

/** The vertical graph has at most this many lines in the detail. */
const GRAPH_LINES = 8;

/** From this many rows of the terminal the graph of the detail is vertical. */
const TALL_ROWS = 30;

/** The path of the script keeps at most this many columns in the header of the detail. */
const PATH_COLUMNS = 41;

/** The fewest columns the path of the script keeps in the header of the detail: the ellipsis of a path that is cut. */
const PATH_FLOOR = 1;

/** The role of a message keeps this many columns in the transcript view. */
const ROLE_COLUMNS = 10;

/** How many rows tall a bar chart is. */
const BAR_ROWS = 6;

/** The height of the monitor is never less than this. */
const MINIMUM_HEIGHT = 14;

/** How often the monitor looks whether a second passed, in ms. */
const TICK_MS = 250;

const SEPARATOR = " · ";
const COLUMN_GAP = 2;
const ITEM_GAP = 3;
const TO_END = Number.POSITIVE_INFINITY;

const text = (value: string): Span => span("text", value);
const muted = (value: string): Span => span("muted", value);
const dim = (value: string): Span => span("dim", value);
const gap = (): Span => text(" ".repeat(COLUMN_GAP));

/** The width in columns of a line of spans. */
const widthOf = (spans: readonly Span[]): number => visibleWidth(spanText(spans));

/** The rule that frames the monitor top and bottom. */
const RULE = "─";

/** How a run is drawn in a row or a header: its glyph, the word for where it stands, and the token of its name. */
interface RunMark {
	glyph: Span;
	word: Span;
	name: "text" | "error" | "dim";
}

/** What a run that waits for something is drawn with, in place of `◉` and `running`. */
const WAITING: Record<Exclude<Waiting, "none">, { glyph: string; detail: string }> = {
	provider: { glyph: "…", detail: "waiting for provider" },
	answer: { glyph: "?", detail: "waiting for your answer" },
	hole: { glyph: "+", detail: "waiting for hole fill" },
};

/** The glyph, the word, and the name token of a run by where it stands. */
function runMark(run: RunView): RunMark {
	if (run.status === "running" && run.waiting !== "none") {
		return { glyph: span("warning", WAITING[run.waiting].glyph), word: span("warning", "waiting"), name: "text" };
	}
	switch (run.status) {
		case "running":
			return { glyph: span("accent", "◉"), word: span("accent", "running"), name: "text" };
		case "paused":
			return { glyph: span("accent", "║"), word: span("accent", "paused"), name: "text" };
		case "completed":
			return { glyph: span("success", "✓"), word: text("completed"), name: "text" };
		case "errored":
			return { glyph: span("error", "✗"), word: span("error", "errored"), name: "error" };
		case "stopped":
			return {
				glyph: span(run.stopReason === "user" || run.stopReason === "model" ? "muted" : "warning", "!"),
				word: text("stopped"),
				name: "text",
			};
		default:
			return { glyph: span("muted", "›"), word: muted("superseded"), name: "dim" };
	}
}

/** Whether a run is still going, on its own or held by a pause: it can be stopped and paused. */
const isActive = (run: RunView): boolean => run.status === "running" || run.status === "paused";

/** Where a run stands in the list: the active runs first, then those that settled, and the superseded last. */
function rankOf(run: RunView): number {
	return isActive(run) ? 0 : run.status === "superseded" ? 2 : 1;
}

/**
 * The runs in the order of the list: those still going first, in the order they started, as the
 * live panel lists them; then the runs that settled, the newest first; and the runs an amend
 * replaced, the newest first. The sort is stable, so runs that started together keep their order.
 */
export function listOrder(runs: readonly RunSummary[]): RunSummary[] {
	return [...runs].sort((left, right) => {
		const byRank = rankOf(left.run) - rankOf(right.run);
		if (byRank !== 0) {
			return byRank;
		}
		const time = (left.run.startedAt ?? 0) - (right.run.startedAt ?? 0);
		return rankOf(left.run) === 0 ? time : -time;
	});
}

/** A column that is right-aligned: its header and the cell of every row, as wide as the widest of them. */
interface Column {
	header: string;
	cells: readonly (readonly Span[])[];
	width: number;
}

function column(header: string, cells: readonly (readonly Span[])[]): Column {
	return { header, cells, width: Math.max(visibleWidth(header), ...cells.map(widthOf)) };
}

/** A cell pushed to the right end of its column, so the ends of the cells line up. */
function rightAligned(cell: readonly Span[], width: number): Span[] {
	return [text(" ".repeat(Math.max(0, width - widthOf(cell)))), ...cell];
}

/** The columns of the list: the phases, the asks, the time a run has been going, and its cost. */
function listColumns(runs: readonly RunSummary[]): Column[] {
	const none = [dim("—")];
	return [
		column(
			"phases",
			runs.map((run) => (run.phasesTotal === 0 ? none : [text(`${run.phasesFinished}/${run.phasesTotal}`)])),
		),
		column(
			"asks",
			runs.map((run) => (run.asks.total === 0 ? none : [text(`${run.asks.done}/${run.asks.total}`)])),
		),
		column(
			"elapsed",
			runs.map((run) => [text(formatDuration(run.run.elapsedMs))]),
		),
		column(
			"cost",
			runs.map((run) => [text(formatUsd(run.run.usage.costUsd))]),
		),
	];
}

/** The columns the list shows at a width: every one while the name keeps `NAME_COLUMNS`, then cost goes, then asks. */
function fittingColumns(columns: readonly Column[], width: number): Column[] {
	const kept = [...columns];
	for (const name of ["cost", "asks"]) {
		const room = width - ROW_LEAD - STATUS_COLUMNS - kept.reduce((sum, entry) => sum + entry.width + COLUMN_GAP, 0);
		if (room >= NAME_COLUMNS) {
			break;
		}
		const at = kept.findIndex((entry) => entry.header === name);
		if (at !== -1) {
			kept.splice(at, 1);
		}
	}
	return kept;
}

/**
 * What a row of the list spends beside the name: the lead, the column of the state, and the
 * columns of the numbers with a gap before each.
 */
function besideName(state: number, columns: readonly Column[]): number {
	return ROW_LEAD + state + columns.reduce((sum, entry) => sum + entry.width + COLUMN_GAP, 0);
}

/**
 * The column of the state of a run: twelve columns, as the mockup has it, and no wider than the
 * longest state on the list where the full one would leave a name under eight columns.
 */
function stateColumn(runs: readonly RunSummary[], columns: readonly Column[], width: number): number {
	if (width - besideName(STATUS_COLUMNS, columns) >= NAME_FLOOR) {
		return STATUS_COLUMNS;
	}
	// One column more than the longest state, so a name never starts right after it.
	return Math.max(visibleWidth("running"), ...runs.map((run) => widthOf([runMark(run.run).word]))) + 1;
}

/** The line above the header of the table: the lead of a row, the state, the name, and every column right-aligned. */
function listHeader(columns: readonly Column[], state: number, nameColumns: number, width: number): Span[] {
	const line: Span[] = [text(" ".repeat(ROW_LEAD)), muted("status".padEnd(state))];
	if (nameColumns >= visibleWidth("name")) {
		line.push(muted("name"), text(" ".repeat(Math.max(0, nameColumns - visibleWidth("name")))));
	}
	for (const entry of columns) {
		line.push(gap(), ...rightAligned([muted(entry.header)], entry.width));
	}
	return clipSpans(line, width);
}

/** One run of the list: the marker on the selected row, the glyph, the state, the name, and the numbers. */
function listRow(
	run: RunSummary,
	cells: readonly (readonly Span[])[],
	columns: readonly Column[],
	state: number,
	nameColumns: number,
	selected: boolean,
): Span[] {
	const mark = runMark(run.run);
	const line: Span[] = [
		text(PAD),
		selected ? span("accent", MARKER) : text(" "),
		text(" "),
		mark.glyph,
		text("  "),
		mark.word,
		text(" ".repeat(Math.max(0, state - widthOf([mark.word])))),
		// The name fills its column, so the numbers line up under their headers whatever the names are.
		...cell(clip(run.run.name, Math.max(0, nameColumns)), nameColumns, mark.name),
	];
	cells.forEach((cell, index) => {
		const entry = columns[index];
		if (entry !== undefined) {
			line.push(gap(), ...rightAligned(cell, entry.width));
		}
	});
	return line;
}

/** A line with what is right-aligned on it. The left side gives up its end when both do not fit. */
function withRight(left: readonly Span[], right: readonly Span[], width: number): Span[] {
	const rightWidth = widthOf(right);
	if (widthOf(left) + COLUMN_GAP + rightWidth <= width) {
		return [...left, text(" ".repeat(width - widthOf(left) - rightWidth)), ...right];
	}
	const allowed = width - rightWidth - COLUMN_GAP;
	return allowed >= NAME_FLOOR ? [...clipSpans(left, allowed), text(" ".repeat(COLUMN_GAP)), ...right] : clipSpans(left, width);
}

/** The first line of the list: its title, and how many runs are going, how many are paused, and how many have settled. */
function listTitle(runs: readonly RunSummary[], width: number): Span[] {
	const going = runs.filter((run) => run.run.status === "running").length;
	const held = runs.filter((run) => run.run.status === "paused").length;
	const settled = runs.filter((run) => rankOf(run.run) === 1).length;
	const title: Span[] = [text(PAD), span("accent", "Workflow runs", true), dim(SEPARATOR), muted("this workspace")];
	if (runs.length === 0) {
		return clipSpans(title, width);
	}
	const counts = joinSpans(
		[[muted(`${going} running`)], held > 0 ? [muted(`${held} paused`)] : [], [muted(`${settled} settled`)]],
		dim(SEPARATOR),
	);
	return withRight(title, counts, width);
}

/** The hints of the list. */
function listHints(keys: KeySource): (readonly Span[])[] {
	return [
		keyHintSpans(arrowText(keys, "tui.select.up", "tui.select.down"), "select"),
		keyHintSpans(keyText(keys, "tui.select.confirm"), "open"),
		keyHintSpans("s", "stop"),
		keyHintSpans("p", "pause"),
		keyHintSpans("r", "resume"),
		keyHintSpans("w", "panel"),
		keyHintSpans("?", "help"),
		keyHintSpans(keyText(keys, "tui.select.cancel"), "close"),
	];
}

/** The hints of the detail: of the transcript while one stands in for the section. */
function detailHints(keys: KeySource, transcript: boolean): (readonly Span[])[] {
	if (transcript) {
		return [
			keyHintSpans(arrowText(keys, "tui.select.up", "tui.select.down"), "scroll"),
			keyHintSpans(keyText(keys, "tui.select.cancel"), "back"),
		];
	}
	return [
		keyHintSpans(arrowText(keys, "tui.select.up", "tui.select.down"), "scroll"),
		keyHintSpans("←→", "section"),
		keyHintSpans("1-5", "jump"),
		keyHintSpans(keyText(keys, "tui.select.confirm"), "transcript"),
		keyHintSpans("s", "stop"),
		keyHintSpans("p", "pause"),
		keyHintSpans("m", "steer"),
		keyHintSpans(keyText(keys, "tui.select.cancel"), "back"),
	];
}

/** The table of keys that `?` shows in place of the body: on which level each key does what. */
function helpRows(keys: KeySource, width: number): Span[][] {
	const paging = [keyText(keys, "tui.select.pageUp"), keyText(keys, "tui.select.pageDown")].filter((key) => key !== "").join("/");
	const move = [arrowText(keys, "tui.select.up", "tui.select.down"), paging, keyText(keys, "tui.select.confirm")]
		.filter((part) => part !== "")
		.join(" · ");
	const rows: readonly (readonly [string, string, string])[] = [
		["List", "Move, open", move],
		["List", "Stop, resume", "s, then y · r"],
		["List, detail", "Pause, resume", "p"],
		["Both", "Panel, help", "w · ?"],
		["Both", "Close, back", keyText(keys, "tui.select.cancel")],
		["Detail, transcript", "Move, scroll", move],
		["Detail", "Switch section", "←→ · 1-5"],
		["Detail", "Transcript of a step", "t · enter on a step"],
		["Detail", "Draft a reply", "enter on an inbox item"],
		["Detail", "Steer an agent", "m"],
	];
	return rows.map(([level, action, binds]) =>
		clipSpans([text(PAD), muted(level.padEnd(20)), text(action.padEnd(21)), dim(binds)], width),
	);
}

/** The line that waits for `y` to stop a run. Its name gives up its end where the line does not fit. */
function stopLine(name: string, width: number): Span[] {
	const nameWidth = Math.max(0, width - visibleWidth(`${PAD}stop ? y to confirm`));
	const short: Span[] = [
		text(`${PAD}stop `),
		span("warning", `${clip(name, nameWidth)}? `),
		dim("y"),
		span("warning", " to confirm"),
	];
	if (widthOf(short) + visibleWidth(", any other key cancels") <= width) {
		return [...short, span("warning", ", any other key cancels")];
	}
	return clipSpans(short, width);
}

/** The line over the bottom rule: the hints, or what waits for the next key in their place. */
function statusLine(state: MonitorState, hints: readonly (readonly Span[])[], name: string | undefined, width: number): Span[] {
	if (state.stopping !== undefined) {
		return stopLine(name ?? state.stopping, width);
	}
	if (state.notice !== undefined) {
		return clipSpans([text(PAD), span("warning", cleanLine(state.notice))], width);
	}
	return hintsLine(hints, { width });
}

/** The rule of a frame, as wide as the terminal. */
const rule = (width: number): Span[] => [span("border", RULE.repeat(Math.max(0, width)))];

/**
 * The top of a window that keeps a selected row in view: where the window was, unless the marker
 * moved out of it, and never past the end of the rows.
 */
function keepInView(count: number, selected: number, top: number, height: number): number {
	// Where the window was, never past the end of the rows, and up to the row the marker went above.
	let first = Math.min(Math.max(0, top), Math.max(0, count - 1));
	if (selected < first) {
		first = selected;
	}
	// Down one row at a time until the window, cut as it is for its markers, holds the row of the marker.
	while (first < selected && scrollWindow(count, first, height).end <= selected) {
		first += 1;
	}
	return first;
}

/**
 * The lines of a window of a section: the lines it shows between a marker for what is above
 * them and one for what is below, and blank lines under a section shorter than the window, so
 * nothing under the window moves. A row of the section that is not shown starts nowhere.
 */
function windowLines(
	section: Section,
	window: WindowSpan,
	height: number,
): { lines: Span[][]; window: WindowSpan; rowLines: number[] } {
	const lines: Span[][] = [];
	if (window.above > 0) {
		lines.push(markerLine("↑", window.above, "above"));
	}
	const offset = lines.length;
	lines.push(...section.slice(window.start, window.end));
	if (window.below > 0) {
		lines.push(markerLine("↓", window.below, "more"));
	}
	const rowLines = section.rowsAt.map((at) => (at >= window.start && at < window.end ? offset + at - window.start : -1));
	while (lines.length < height) {
		lines.push([]);
	}
	return { lines, window, rowLines };
}

/** The line each row of a body of one-line rows starts on. */
const lineRows = (count: number): number[] => Array.from({ length: count }, (_, index) => index);

/**
 * The frame of level 1, the run list: the runs still going first and then the newest, a column
 * for each number, and the hints under them. The marker is on the selected run and the window
 * follows it. `?` puts the table of keys in place of the runs. The height is the height of the
 * whole list, clamped to `[14, rows - 2]`, and a list that does not fit scrolls in its window.
 */
export function layoutList(runs: readonly RunSummary[], state: MonitorState, size: ScreenSize, keys: KeySource): MonitorScreen {
	const { width } = size;
	const ordered = listOrder(runs);
	const columns = fittingColumns(listColumns(ordered), width);
	const stateWidth = stateColumn(ordered, columns, width);
	const nameColumns = Math.max(0, width - besideName(stateWidth, columns));
	// The rule, the title, a blank line, the header of the table when there is one, the window, a blank line, the hints, and the rule.
	const table = !state.help && ordered.length > 0;
	const frame = table ? 7 : 6;
	const body: Span[][] = state.help
		? helpRows(keys, width)
		: ordered.length === 0
			? [[text(PAD), muted("No run of this workspace to show yet.")]]
			: ordered.map((run, index) =>
					clipSpans(
						listRow(
							run,
							columns.map((entry) => entry.cells[index] ?? []),
							columns,
							stateWidth,
							nameColumns,
							state.selected === index,
						),
						width,
					),
				);
	const height = clampHeight(frame + body.length, MINIMUM_HEIGHT, size.rows);
	const window = Math.max(1, height - frame);
	const selected = Math.max(0, Math.min(state.selected, body.length - 1));
	const section = whole(body);
	const view = windowLines(
		section,
		scrollWindow(section.count, keepInView(section.count, selected, state.top, window), window),
		window,
	);
	const lines: Span[][] = [rule(width), listTitle(ordered, width), []];
	if (table) {
		lines.push(listHeader(columns, stateWidth, nameColumns, width));
	}
	const windowRow = lines.length;
	lines.push(...view.lines, []);
	const stopping = ordered.find((run) => run.run.id === state.stopping);
	lines.push(statusLine(state, listHints(keys), stopping?.run.name, width), rule(width));
	return { lines, window: view.window, windowRow, rowLines: view.rowLines, tabStarts: [] };
}

/** How the source of a script is named in the header of the detail. A delegation runs a script that was written for it. */
const SOURCE_WORD: Record<RunView["source"]["kind"], string> = {
	script: "draft",
	path: "script",
	saved: "saved",
	delegate: "script",
};

/** The asks of a run that hold a slot right now: the steps that run, wait for a provider, or wait for an answer. */
function busyAsks(snapshot: RunSnapshot): number {
	return snapshot.steps.filter(
		(step) => step.state === "running" || step.state === "waiting-provider" || step.state === "waiting-answer",
	).length;
}

/** The asks of a run, done and in all, added up over its phases. */
function asksOf(snapshot: RunSnapshot): { done: number; total: number } {
	return snapshot.phases.reduce((sum, phase) => ({ done: sum.done + phase.asks.done, total: sum.total + phase.asks.total }), {
		done: 0,
		total: 0,
	});
}

/**
 * The first line of the detail: the run, its id, where it stands, and how long it has been going,
 * with the slots it holds right-aligned. The name keeps at least eight columns and its end is
 * clipped where the terminal is too narrow for the rest.
 */
function detailTitle(snapshot: MonitorSnapshot, width: number): Span[] {
	const run = snapshot.run;
	const mark = runMark(run);
	const word = run.status === "running" && run.waiting !== "none" ? span("warning", WAITING[run.waiting].detail) : mark.word;
	const facts = joinSpans(
		[[muted(run.id)], [word], run.startedAt === undefined ? [] : [text(formatDuration(run.elapsedMs))]],
		dim(SEPARATOR),
	);
	const side = isActive(run) ? [muted(`${busyAsks(snapshot)}/${run.maxConcurrency} slots`)] : [];
	const beside = side.length > 0 ? widthOf(side) + COLUMN_GAP : 0;
	const room = width - PAD.length - 2 - widthOf([dim(SEPARATOR)]) - beside - widthOf(facts);
	const head: Span[] = [text(PAD), mark.glyph, text(" "), span(mark.name, clip(run.name, Math.max(NAME_FLOOR, room)), true)];
	const line: Span[] = [...head, dim(SEPARATOR), ...facts];
	return side.length > 0 ? withRight(line, side, width) : clipSpans(line, width);
}

/**
 * The second line of the detail: where the script came from, the model, the asks, the usage, the
 * cost against its limit, and the time left. The path of the script is what gives up its columns
 * first, so that it never costs a fact: the facts come each while it fits the width, and the path
 * takes the columns they leave, its tail kept and at most `PATH_COLUMNS` columns. Where they leave
 * it fewer than its word and an ellipsis, it is left out.
 */
function detailFacts(snapshot: MonitorSnapshot, width: number): Span[] {
	const run = snapshot.run;
	const asks = asksOf(snapshot);
	const limit = run.budgets.cost.limit;
	const cost = limit === undefined ? formatUsd(run.usage.costUsd) : `${formatUsd(run.usage.costUsd)} of ${formatUsd(limit)}`;
	const timeout = run.budgets.timeout.limit;
	const facts: (readonly Span[])[] = [
		run.amendedFrom === undefined ? [] : [muted(`amended from ${cleanLine(run.amendedFrom)}`)],
		run.resumedFrom === undefined ? [] : [muted(`resumed from ${cleanLine(run.resumedFrom)}`)],
		[muted(`model ${run.model === "" ? "session model" : cleanLine(run.model)}`)],
		asks.total === 0 ? [] : [muted(`asks ${asks.done}/${asks.total}`)],
		[muted(`↑${formatTokens(run.usage.input)} ↓${formatTokens(run.usage.output)}`)],
		[muted(cost)],
	];
	if (timeout !== undefined) {
		facts.push([muted(`${formatMinutes(timeout - run.budgets.timeout.used)} left`)]);
	}
	let line: Span[] = [text(PAD)];
	for (const part of facts) {
		if (part.length === 0) {
			continue;
		}
		const next: Span[] = [...line, ...(line.length > 1 ? [dim(SEPARATOR)] : []), ...part];
		if (widthOf(next) > width) {
			break;
		}
		line = next;
	}
	if (line.length === 1) {
		// Not one fact fits whole: the first is cut, as anywhere else in the frame.
		return clipSpans([text(PAD), ...(facts.find((part) => part.length > 0) ?? [])], width);
	}
	const word = SOURCE_WORD[run.source.kind];
	// The path stands before the facts, behind a separator, and takes what they leave of the width.
	const tail = width - widthOf(line) - widthOf([dim(SEPARATOR)]) - word.length - 1;
	if (tail < PATH_FLOOR) {
		return clipSpans(line, width);
	}
	const path = muted(`${word} ${clipTail(cleanLine(run.source.label), Math.min(PATH_COLUMNS, tail))}`);
	return clipSpans([text(PAD), path, dim(SEPARATOR), ...line.slice(1)], width);
}

/**
 * The graph of the run in the detail. Below `TALL_ROWS` rows of the terminal it is the one line
 * that never wraps. Above, it is vertical, in at most `GRAPH_LINES` lines, and a graph that does
 * not fit keeps the active phase in view.
 */
function graphBlock(snapshot: MonitorSnapshot, size: ScreenSize): Span[][] {
	const room = size.width - PAD.length;
	if (size.rows < TALL_ROWS) {
		return [clipSpans([text(PAD), ...graphLine(snapshot.phases, room, { detail: true })], size.width)];
	}
	const rows = graphRows(snapshot.phases, room).map((row) => clipSpans([text(PAD), ...row], size.width));
	if (rows.length <= GRAPH_LINES) {
		return rows;
	}
	// A phase has a row and one more for each of its edges that does not lead to the next row.
	const active = snapshot.phases.findIndex((phase) => phase.state === "active");
	let top = 0;
	if (active > 0) {
		const line = snapshot.phases
			.slice(0, active)
			.reduce(
				(sum, phase) =>
					sum +
					1 +
					phase.successors.filter((target) => target !== phase.index + 1 && snapshot.phases[target] !== undefined).length,
				0,
			);
		top = Math.max(0, Math.min(line - Math.floor(GRAPH_LINES / 2), rows.length - GRAPH_LINES));
	}
	const window = scrollWindow(rows.length, top, GRAPH_LINES);
	const lines = rows.slice(window.start, window.end);
	if (window.below > 0) {
		lines.push(markerLine("↓", window.below, "more"));
	}
	return lines;
}

/** What the tab of each section counts: the steps, the log lines, the reported items, the artifacts, and the questions and holes that wait. */
function sectionCounts(snapshot: RunSnapshot): number[] {
	return [
		orderedSteps(snapshot).length,
		snapshot.logs.length,
		snapshot.reports.length,
		snapshot.artifacts.length,
		snapshot.questions.length + snapshot.holes.length,
	];
}

/**
 * The tabs of the sections: the one in focus in `accent`, and the count of the inbox in
 * `warning` while it is not empty. Three spaces separate them; where that does not fit the
 * width they close up to one space, so the tab of the inbox stays in view.
 */
function tabLine(counts: readonly number[], section: MonitorSection, width: number): { line: Span[]; starts: number[] } {
	const build = (spread: number, spaced: string): { line: Span[]; starts: number[] } => {
		const line: Span[] = [text(PAD)];
		const starts: number[] = [];
		SECTIONS.forEach((name, index) => {
			if (index > 0) {
				line.push(text(" ".repeat(spread)));
			}
			starts.push(widthOf(line));
			const count = counts[index] ?? 0;
			line.push(span(name === section ? "accent" : "muted", `${index + 1} ${name}`));
			line.push(text(spaced), span(name === "inbox" && count > 0 ? "warning" : "muted", `(${count})`));
		});
		return { line, starts };
	};
	const loose = build(ITEM_GAP, " ");
	return widthOf(loose.line) <= width ? loose : build(1, "");
}

/** What a step is drawn with: its glyph, the word for its state, and the token of both. */
const STEP_MARK: Record<
	StepState,
	{ glyph: string; token: "accent" | "dim" | "success" | "error" | "warning" | "muted"; word: string }
> = {
	queued: { glyph: "○", token: "dim", word: "queued" },
	running: { glyph: "◉", token: "accent", word: "running" },
	paused: { glyph: "║", token: "accent", word: "paused" },
	replayed: { glyph: "✓", token: "muted", word: "replayed" },
	cached: { glyph: "✓", token: "muted", word: "cached" },
	done: { glyph: "✓", token: "success", word: "done" },
	failed: { glyph: "✗", token: "error", word: "failed" },
	cancelled: { glyph: "✓", token: "muted", word: "cancelled" },
	"waiting-provider": { glyph: "…", token: "warning", word: "waiting" },
	"waiting-answer": { glyph: "?", token: "warning", word: "waiting" },
};

/** Whether a step is going, held by a pause, or waiting: it stands above the finished steps. */
const isLive = (step: StepView): boolean =>
	step.state === "running" || step.state === "waiting-provider" || step.state === "waiting-answer" || step.state === "paused";

/**
 * The steps of a run as the table lists them: those still going, the oldest first; then those
 * queued; then the finished ones, the newest first. The sorts are stable, so steps that started
 * together keep the order of the run.
 */
export function orderedSteps(snapshot: RunSnapshot): StepView[] {
	const started = (step: StepView): number => step.startedAt ?? Number.MAX_SAFE_INTEGER;
	const ended = (step: StepView): number => step.endedAt ?? Number.MIN_SAFE_INTEGER;
	const live = snapshot.steps.filter((step) => isLive(step)).sort((left, right) => started(left) - started(right));
	const queued = snapshot.steps.filter((step) => step.state === "queued");
	const finished = snapshot.steps
		.filter((step) => !isLive(step) && step.state !== "queued")
		.sort((left, right) => ended(right) - ended(left));
	return [...live, ...queued, ...finished];
}

/** How long a step took, or has been going. A step that never started has no time. */
const stepTime = (step: StepView, now: number): string =>
	step.startedAt === undefined ? "—" : formatDuration((step.endedAt ?? now) - step.startedAt);

/** The tokens of a step in and out. A step that used none has none to show. */
const stepTokens = (step: StepView): string =>
	step.tokens === undefined ? "—" : `↑${formatTokens(step.tokens.input)} ↓${formatTokens(step.tokens.output)}`;

/** The columns of the steps table and the width of each. A column that does not fit the width is left out. */
interface StepColumns {
	agent: number;
	phase: number;
	step: number;
	state?: number;
	activity?: number;
	time?: number;
	tokens?: number;
}

/** The width of a column: the widest of a floor and its values, and never above a cap. */
function widest(values: readonly string[], floor: number, cap = Number.POSITIVE_INFINITY): number {
	return Math.min(cap, Math.max(floor, ...values.map(visibleWidth)));
}

/**
 * The columns of the steps table at a width. The step has what the others leave, and the others
 * drop in this order until it has `STEP_COLUMNS`: the state, the tokens, the time, the activity.
 */
function stepColumns(snapshot: RunSnapshot, steps: readonly StepView[], now: number, width: number): StepColumns {
	const columns: StepColumns = {
		agent: widest(
			steps.map((step) => step.agent ?? step.kind),
			visibleWidth("agent"),
			AGENT_COLUMNS,
		),
		phase: widest(
			steps.map((step) => snapshot.phases[step.phase]?.name ?? "—"),
			visibleWidth("phase"),
			PHASE_COLUMNS,
		),
		step: 0,
		state: widest(
			steps.map((step) => STEP_MARK[step.state].word),
			visibleWidth("state"),
		),
		activity: widest(
			steps.map((step) => step.activity ?? ""),
			0,
			ACTIVITY_COLUMNS,
		),
		time: widest(
			steps.map((step) => stepTime(step, now)),
			visibleWidth("time"),
		),
		tokens: widest(
			steps.map((step) => stepTokens(step)),
			visibleWidth("tokens"),
		),
	};
	if (columns.activity === 0) {
		columns.activity = undefined;
	}
	const room = (kept: StepColumns): number => {
		const tail = [kept.state, kept.activity, kept.time, kept.tokens].filter((size): size is number => size !== undefined);
		return (
			width -
			ROW_LEAD -
			kept.agent -
			COLUMN_GAP -
			kept.phase -
			COLUMN_GAP -
			tail.reduce((sum, size) => sum + size + COLUMN_GAP, 0)
		);
	};
	for (const name of ["state", "tokens", "time", "activity"] as const) {
		if (room(columns) >= STEP_COLUMNS) {
			break;
		}
		columns[name] = undefined;
	}
	columns.step = Math.max(0, room(columns));
	return columns;
}

/** A text in a left-aligned column: cut to the column and padded to its end. */
function cell(value: string, size: number, token: Token = "text"): Span[] {
	const shown = clip(value, size);
	return [span(token, shown), text(" ".repeat(Math.max(0, size - visibleWidth(shown))))];
}

/** A line of spans in a column, on its left or on its right. */
function fit(content: readonly Span[], size: number, side: "left" | "right"): Span[] {
	const padding = " ".repeat(Math.max(0, size - widthOf(content)));
	return side === "left" ? [...clipSpans(content, size), text(padding)] : [text(padding), ...clipSpans(content, size)];
}

/** One step of the table: the marker on the selected row, the glyph, and a cell per column. A failed step shows its error. */
function stepRow(snapshot: MonitorSnapshot, step: StepView, columns: StepColumns, now: number, selected: boolean): Span[] {
	const mark = STEP_MARK[step.state];
	const failed = step.state === "failed" && step.error !== undefined;
	const line: Span[] = [
		text(PAD),
		selected ? span("accent", MARKER) : text(" "),
		text(" "),
		span(mark.token, mark.glyph),
		text("  "),
		...cell(step.agent ?? step.kind, columns.agent),
		gap(),
		...cell(snapshot.phases[step.phase]?.name ?? "—", columns.phase),
		gap(),
		...cell(failed ? (step.error ?? "") : step.label, columns.step, failed ? "error" : "text"),
	];
	const tail: [number | undefined, readonly Span[], "left" | "right"][] = [
		[columns.state, [span(mark.token, mark.word)], "left"],
		[columns.activity, step.activity === undefined ? [] : [muted(step.activity)], "left"],
		[columns.time, step.startedAt === undefined ? [dim("—")] : [text(stepTime(step, now))], "right"],
		[columns.tokens, step.tokens === undefined ? [dim("—")] : [text(stepTokens(step))], "right"],
	];
	for (const [size, content, side] of tail) {
		if (size !== undefined) {
			line.push(gap(), ...fit(content, size, side));
		}
	}
	return line;
}

/** The header of the steps table: the name of each column, right-aligned where its cells are. */
function stepHeader(columns: StepColumns): Span[] {
	const line: Span[] = [
		text(" ".repeat(ROW_LEAD)),
		...cell("agent", columns.agent, "muted"),
		gap(),
		...cell("phase", columns.phase, "muted"),
		gap(),
		...cell("step", columns.step, "muted"),
	];
	const tail: [number | undefined, string, "left" | "right"][] = [
		[columns.state, "state", "left"],
		[columns.activity, "activity", "left"],
		[columns.time, "time", "right"],
		[columns.tokens, "tokens", "right"],
	];
	for (const [size, name, side] of tail) {
		if (size !== undefined) {
			line.push(gap(), ...fit([muted(name)], size, side));
		}
	}
	return line;
}

/** The worktrees of the agents of the run, one line under the steps: each agent, its worktree, and its branch. */
function worktreeLine(snapshot: MonitorSnapshot): Span[] | undefined {
	const trees = snapshot.agents.filter((agent) => agent.worktree !== undefined);
	if (trees.length === 0) {
		return undefined;
	}
	return [
		muted(`${PAD}worktrees  `),
		...joinSpans(
			trees.map((agent) => [muted(cleanLine(`${agent.name} → ${agent.worktree?.path ?? ""} (${agent.worktree?.branch ?? ""})`))]),
			muted(SEPARATOR),
		),
	];
}
/** A section of the detail, ready to be drawn: how many lines it has, and any run of them. A long section is only drawn where its window is. */
interface Section {
	/** How many lines the section has, whatever the window shows. */
	count: number;
	/** The line each row of the section starts on. */
	rowsAt: number[];
	/** The lines from `start` up to `end`, without those of a marker. */
	slice(start: number, end: number): Span[][];
}

/** A section of one body already laid out in full. */
const whole = (lines: readonly Span[][]): Section => ({
	count: lines.length,
	rowsAt: lineRows(lines.length),
	slice: (start, end) => lines.slice(start, end),
});

/** A text in a column of a fixed width, pushed to its left or to its right. */
const pad = (value: string, columns: number): string => `${value}${" ".repeat(Math.max(0, columns - visibleWidth(value)))}`;

/** The steps of the run, or the one line that says there is none, and the worktrees under them. */
function stepsSection(snapshot: MonitorSnapshot, now: number, width: number, selected: number): Section {
	const steps = orderedSteps(snapshot);
	const trees = worktreeLine(snapshot);
	return {
		count: Math.max(1, steps.length + (trees === undefined ? 0 : 1)),
		rowsAt: lineRows(steps.length),
		slice: (start, end) => {
			if (steps.length === 0) {
				return [[text(PAD), dim("no step yet")]];
			}
			const columns = stepColumns(snapshot, steps, now, width);
			const lines = steps
				.slice(start, Math.min(end, steps.length))
				.map((step, index) => clipSpans(stepRow(snapshot, step, columns, now, selected === start + index), width));
			if (trees !== undefined && end > steps.length) {
				lines.push(clipSpans(trees, width));
			}
			return lines;
		},
	};
}

/** The header of the steps table, when the run has a step to list. */
function stepsHeader(snapshot: MonitorSnapshot, now: number, width: number): Span[] | undefined {
	const steps = orderedSteps(snapshot);
	return steps.length === 0 ? undefined : clipSpans(stepHeader(stepColumns(snapshot, steps, now, width)), width);
}

/** The time of a log line as the clock of the user reads it: `HH:MM:SS`. */
function clock(at: number): string {
	const time = new Date(at);
	if (Number.isNaN(time.getTime())) {
		return "--:--:--";
	}
	return [time.getHours(), time.getMinutes(), time.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

/** The log of the run: `HH:MM:SS  phase  message`, the newest last. */
function logSection(snapshot: MonitorSnapshot, width: number): Section {
	const logs = snapshot.logs;
	const phase = widest(
		logs.map((log) => snapshot.phases[log.phase]?.name ?? "—"),
		0,
		PHASE_COLUMNS,
	);
	return {
		count: Math.max(1, logs.length),
		rowsAt: lineRows(logs.length),
		slice: (start, end) =>
			logs.length === 0
				? [[text(PAD), dim("nothing logged yet")]]
				: logs
						.slice(start, end)
						.map((log) =>
							clipSpans(
								[
									text(PAD),
									muted(pad(clock(log.at), 8)),
									text("  "),
									...cell(snapshot.phases[log.phase]?.name ?? "—", phase),
									text("  "),
									text(log.message),
								],
								width,
							),
						),
	};
}

/** The widest a tag of a report is. */
const TAG_COLUMNS = 10;

/** The widest a cell of a table is. */
const CELL_COLUMNS = 24;

/** The widest the path of an artifact is in its table. */
const ARTIFACT_PATH_COLUMNS = 48;

/** The value of an item at a dot path, or `undefined` when the item has nothing there. */
function readPath(item: unknown, path: string): unknown {
	return path.split(".").reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), item);
}

/** A field a preset reads from an item, with the label and the unit it shows it with. */
interface Field {
	field: string;
	label: string;
	unit: string;
}

/** The fields a part of the declaration of a preset reads: `x`, `y`, `columns`, `metrics`, or `detail`. */
function fieldsOf(spec: Readonly<Record<string, unknown>>, name: string): Field[] {
	const raw = spec[name];
	return (Array.isArray(raw) ? raw : [raw])
		.filter(isRecord)
		.filter((entry) => typeof entry.field === "string")
		.map((entry) => ({
			field: entry.field as string,
			label: cleanLine(typeof entry.label === "string" && entry.label !== "" ? entry.label : (entry.field as string)),
			unit: typeof entry.unit === "string" ? cleanLine(entry.unit) : "",
		}));
}

/** A value of a tile or a cell as it reads: a number without its trailing zeros, and nothing at all as a dash. */
function showValue(value: unknown): string {
	if (typeof value === "number") {
		return Number.isFinite(value) ? String(Number(value.toFixed(3))) : "—";
	}
	return value === undefined || value === null ? "—" : cleanLine(valueText(value));
}

/** The title line of a preset block. */
const titleLine = (preset: PresetView): Span[] => [text(PAD), text(cleanLine(preset.title))];

/** A row of metric tiles: the newest value of each field, the labels in `muted` and the values under them, wrapped into as many rows as the width asks for. */
function metricsBlock(preset: PresetView, width: number): Span[][] {
	const tiles = fieldsOf(preset.spec, "metrics").map((metric) => {
		let found: unknown;
		for (const item of preset.items) {
			const value = readPath(item, metric.field);
			if (value !== undefined) {
				found = value;
			}
		}
		const unit = found === undefined || metric.unit === "" ? "" : ` ${metric.unit}`;
		return { label: cleanLine(metric.label), value: `${showValue(found)}${unit}` };
	});
	if (tiles.length === 0) {
		return [titleLine(preset)];
	}
	const room = width - PAD.length - ITEM_GAP;
	const rows: (typeof tiles)[] = [];
	let row: typeof tiles = [];
	let used = 0;
	for (const tile of tiles) {
		const size = Math.max(visibleWidth(tile.label), visibleWidth(tile.value)) + ITEM_GAP;
		if (row.length > 0 && used + size > room) {
			rows.push(row);
			row = [];
			used = 0;
		}
		row.push(tile);
		used += size;
	}
	const lines: Span[][] = [titleLine(preset)];
	for (const packed of [...rows, row]) {
		const labels: Span[] = [text(`${PAD}  `)];
		const values: Span[] = [text(`${PAD}  `)];
		for (const tile of packed) {
			const size = Math.max(visibleWidth(tile.label), visibleWidth(tile.value)) + ITEM_GAP;
			labels.push(muted(pad(tile.label, size)));
			values.push(text(pad(tile.value, size)));
		}
		lines.push(clipSpans(labels, width), clipSpans(values, width));
	}
	return lines;
}

/** A table: its title, a header in `muted`, and a row per item with a cell per column. A cell a row does not have is a dash. */
function tableBlock(preset: PresetView, width: number): Span[][] {
	const fields = fieldsOf(preset.spec, "columns");
	if (fields.length === 0) {
		return [titleLine(preset)];
	}
	const rows = preset.items.filter(isRecord).map((item) => fields.map((field) => readPath(item, field.field)));
	const widths = fields.map((field, index) =>
		Math.min(CELL_COLUMNS, Math.max(visibleWidth(field.label), ...rows.map((row) => visibleWidth(showValue(row[index]))))),
	);
	const line = (cells: readonly (readonly Span[])[]): Span[] => {
		const out: Span[] = [text(`${PAD}  `)];
		cells.forEach((spans, index) => {
			if (index > 0) {
				out.push(gap());
			}
			out.push(...fit(spans, widths[index] ?? 0, "left"));
		});
		return clipSpans(out, width);
	};
	return [
		titleLine(preset),
		line(fields.map((field) => [muted(field.label)])),
		...rows.map((row) => line(row.map((value) => [value === undefined ? dim("—") : text(showValue(value))]))),
	];
}

/** The points of a chart that has one category axis and one numeric series: a string against a number in every item drawn. Anything else returns `undefined`. */
function barData(preset: PresetView): { labels: string[]; values: number[] } | undefined {
	const x = fieldsOf(preset.spec, "x")[0];
	const y = fieldsOf(preset.spec, "y");
	if (x === undefined || x.field === "" || y.length !== 1) {
		return undefined;
	}
	const labels: string[] = [];
	const values: number[] = [];
	for (const item of preset.items) {
		const label = readPath(item, x.field);
		const value = readPath(item, y[0]?.field ?? "");
		if (typeof label === "string" && typeof value === "number" && Number.isFinite(value)) {
			labels.push(label);
			values.push(value);
		}
	}
	return labels.length > 0 ? { labels, values } : undefined;
}

/** A number as an axis reads it: at most three decimals, and none that trail. */
const axisValue = (value: number): string => String(Number(value.toFixed(3)));

/**
 * A bar chart: a column per category and `BAR_ROWS` rows tall, the value of the top and of the
 * middle on the left, and the categories under their bars. A chart with more categories than
 * the width has columns for is left to `valuesBlock`.
 */
function barChart(preset: PresetView, data: { labels: string[]; values: number[] }, width: number): Span[][] | undefined {
	const top = Math.max(...data.values, 0);
	const axis = Math.max(visibleWidth(axisValue(top)), visibleWidth(axisValue(top / 2)), visibleWidth("0"));
	const plot = width - PAD.length - axis - 2;
	const slot = Math.floor(plot / data.labels.length);
	if (slot < 2) {
		return undefined;
	}
	const bar = Math.floor((slot - 1) / 2);
	const cellAt = (fill: string): string => `${" ".repeat(bar)}${fill}${" ".repeat(slot - bar - 1)}`;
	const lines: Span[][] = [titleLine(preset)];
	for (let row = BAR_ROWS; row > 0; row--) {
		const upper = (top * row) / BAR_ROWS;
		const middle = (top * (row - 0.5)) / BAR_ROWS;
		const tick = row === BAR_ROWS ? axisValue(top) : row === BAR_ROWS / 2 ? axisValue(top / 2) : "";
		const plotLine = data.values.map((value) => cellAt(value >= upper ? "█" : value >= middle ? "▄" : " ")).join("");
		lines.push(clipSpans([text(PAD), muted(pad(tick, axis)), muted(" ┤"), text(plotLine)], width));
	}
	const base = data.labels.map(() => cellAt("┬")).join("");
	const labels = data.labels
		.map((label) => {
			const room = slot - 1;
			const shown = clip(cleanLine(label), room);
			const before = Math.floor((room - visibleWidth(shown)) / 2);
			return `${" ".repeat(before)}${shown}${" ".repeat(room - visibleWidth(shown) - before)}`;
		})
		.join("");
	lines.push(
		clipSpans([text(PAD), muted(pad("0", axis)), muted(" ┼"), muted(base)], width),
		clipSpans([text(PAD), text(" ".repeat(axis + 2)), muted(labels)], width),
	);
	return lines;
}

/**
 * A board, and a chart the terminal cannot draw as bars, as its values: a line per item that
 * names it, and `key: value` under it for every field it shows. Nothing is hidden behind a kind
 * the terminal cannot draw.
 */
function valuesBlock(preset: PresetView, width: number): Span[][] {
	const spec = preset.spec;
	const items = preset.items.filter(isRecord);
	const line = (lead: string, spans: readonly Span[]): Span[] => clipSpans([text(lead), ...spans], width);
	const field = (label: string, value: unknown): Span[] => [muted(`${cleanLine(label)}: `), text(cleanLine(valueText(value)))];
	const lines: Span[][] = [titleLine(preset)];
	if (preset.kind === "board") {
		const key = typeof spec.key === "string" ? spec.key : "";
		const status = typeof spec.status === "string" ? spec.status : "";
		const heading = typeof spec.cardTitle === "string" && spec.cardTitle !== "" ? spec.cardTitle : key;
		const details = fieldsOf(spec, "detail");
		for (const item of items) {
			lines.push(
				line(`${PAD}  `, [
					text(cleanLine(valueText(readPath(item, heading)))),
					dim(SEPARATOR),
					muted(cleanLine(String(readPath(item, status)))),
				]),
			);
			for (const detail of details) {
				lines.push(line(`${PAD}    `, field(detail.label, readPath(item, detail.field))));
			}
		}
		return lines;
	}
	const x = fieldsOf(spec, "x")[0];
	for (const item of items) {
		if (x !== undefined) {
			lines.push(line(`${PAD}  `, field(x.label, readPath(item, x.field))));
		}
		for (const series of fieldsOf(spec, "y")) {
			lines.push(line(`${PAD}    `, field(series.label, readPath(item, series.field))));
		}
	}
	return lines;
}

/** The block of a preset artifact by its kind: a row of tiles, a table, bars where the chart is one category against one series, and otherwise its values. */
function presetBlock(preset: PresetView, width: number): Span[][] {
	if (preset.kind === "metrics") {
		return metricsBlock(preset, width);
	}
	if (preset.kind === "table") {
		return tableBlock(preset, width);
	}
	if (preset.kind === "chart") {
		const data = barData(preset);
		if (data !== undefined) {
			const bars = barChart(preset, data, width);
			if (bars !== undefined) {
				return bars;
			}
		}
	}
	return valuesBlock(preset, width);
}

/** The reported items as `tag  phase  item`, and under them a block per preset artifact, in the order the run published them. */
function itemsSection(snapshot: MonitorSnapshot, width: number): Section {
	const reports = snapshot.reports;
	const tag = widest(
		reports.map((report) => (report.tag === undefined ? "" : `[${cleanLine(report.tag)}]`)),
		0,
		TAG_COLUMNS,
	);
	const phase = widest(
		reports.map((report) => snapshot.phases[report.phase]?.name ?? "—"),
		0,
		PHASE_COLUMNS,
	);
	const blocks = snapshot.artifacts.flatMap((artifact) => {
		const preset = snapshot.presets.find((entry) => entry.id === artifact.id);
		return preset === undefined ? [] : presetBlock(preset, width).map((line) => clipSpans(line, width));
	});
	const empty = reports.length === 0 && blocks.length === 0;
	return {
		count: reports.length + blocks.length + (empty ? 1 : 0),
		rowsAt: lineRows(reports.length + blocks.length + (empty ? 1 : 0)),
		slice: (start, end) => {
			if (empty) {
				return [[text(PAD), dim("nothing reported yet")]];
			}
			const lines = reports.slice(start, Math.min(end, reports.length)).map((report) => {
				const out: Span[] = [text(PAD)];
				if (tag > 0) {
					out.push(...cell(report.tag === undefined ? "" : `[${cleanLine(report.tag)}]`, tag, "accent"), gap());
				}
				return clipSpans(
					[
						...out,
						...cell(snapshot.phases[report.phase]?.name ?? "—", phase),
						text("  "),
						text(cleanLine(flattenItem(report.item))),
					],
					width,
				);
			});
			const from = Math.max(0, start - reports.length);
			lines.push(...blocks.slice(from, Math.max(from, end - reports.length)));
			return lines;
		},
	};
}

/**
 * The artifacts of the run as `kind  title  primary`, with the path right-aligned keeping its
 * tail. The path column goes, or shortens, where it would leave the title under eight columns.
 * The header stays over the window; the rows are the section.
 */
function artifactsTable(snapshot: MonitorSnapshot, width: number): { header: Span[] | undefined; section: Section } {
	const artifacts = snapshot.artifacts;
	if (artifacts.length === 0) {
		return {
			header: undefined,
			section: { count: 1, rowsAt: [0], slice: () => [[text(PAD), dim("no artifact yet")]] },
		};
	}
	const kind = widest(
		artifacts.map((artifact) => artifact.kind),
		0,
	);
	const primary = visibleWidth("primary");
	const paths = artifacts.map((artifact) => (artifact.path === undefined ? "" : cleanLine(artifact.path)));
	// The title has what the other columns leave beside a path of a given width.
	const titleBeside = (size: number): number =>
		width - ROW_LEAD - kind - COLUMN_GAP - primary - COLUMN_GAP - (size > 0 ? size + COLUMN_GAP : 0);
	const full = widest(paths, 0, ARTIFACT_PATH_COLUMNS);
	// The title keeps at least eight columns: the path gives up its end, and goes when it has nothing left to give.
	const path = Math.max(0, Math.min(full, full - (NAME_FLOOR - titleBeside(full))));
	const title = Math.max(0, titleBeside(path));
	const line = (cells: readonly (readonly Span[])[]): Span[] => {
		const out: Span[] = [text(" ".repeat(ROW_LEAD))];
		for (const spans of cells) {
			if (spans.length > 0) {
				if (out.length > 1) {
					out.push(gap());
				}
				out.push(...spans);
			}
		}
		return clipSpans(out, width);
	};
	const pathCell = (spans: readonly Span[]): Span[] => (path > 0 ? fit(spans, path, "right") : []);
	const header = line([
		cell("kind", kind, "muted"),
		cell("title", title, "muted"),
		fit([muted("primary")], primary, "right"),
		pathCell([muted("path")]),
	]);
	const rows = artifacts.map((artifact, index) =>
		line([
			cell(artifact.kind, kind),
			cell(cleanLine(artifact.title), title),
			fit(artifact.primary ? [span("accent", "primary")] : [dim("—")], primary, "right"),
			pathCell(paths[index] === "" ? [dim("—")] : [muted(clipTail(paths[index] ?? "", path))]),
		]),
	);
	return { header, section: whole(rows) };
}

/** The lead of an item of the inbox: the padding, the marker, and a space. */
const INBOX_LEAD = 3;

/**
 * An item of the inbox in the layout of its card: its head on the first line, who
 * asks or what waits and the run it belongs to, and under it a line per detail, two columns
 * further in, wrapped to the width. The marker of the inbox comes in front of the first line.
 */
function inboxItem(head: readonly Span[], details: readonly (readonly [Token, string])[], width: number): Span[][] {
	const indent = `${" ".repeat(INBOX_LEAD)}  `;
	const lines: Span[][] = [clipSpans([text(" ".repeat(INBOX_LEAD)), ...head], width)];
	for (const [token, value] of details) {
		for (const wrapped of wrapSpans([span(token, value)], Math.max(1, width - visibleWidth(indent)))) {
			lines.push(clipSpans([text(indent), ...wrapped], width));
		}
	}
	return lines;
}

/** The questions and holes that wait for the user, the questions first, each with its id and the marker on the selected one. */
function inboxSection(snapshot: MonitorSnapshot, width: number, selected: number): Section {
	const runName = snapshot.run.name;
	const items: Span[][][] = [
		...snapshot.questions.map((question) =>
			inboxItem(
				[
					span("warning", "?"),
					text(" "),
					text(question.agent),
					muted(" asks"),
					dim(SEPARATOR),
					text(runName),
					dim(SEPARATOR),
					muted(question.id),
				],
				[["text", question.question]],
				width,
			),
		),
		...snapshot.holes.map((hole) =>
			inboxItem(
				[
					span("warning", "+"),
					text(" "),
					text("hole"),
					text(" "),
					text(hole.name),
					dim(SEPARATOR),
					text(runName),
					dim(SEPARATOR),
					muted(hole.id),
				],
				[
					["muted", hole.type],
					["text", hole.prompt],
				],
				width,
			),
		),
	];
	const marked = items.map((own, index) =>
		own.map((line, position) =>
			clipSpans(
				position === 0 ? [text(PAD), index === selected ? span("accent", MARKER) : text(" "), text(" "), ...line.slice(1)] : line,
				width,
			),
		),
	);
	const flat = marked.flat();
	return {
		count: Math.max(1, flat.length),
		rowsAt: marked.map((_, index) => marked.slice(0, index).reduce((sum, own) => sum + own.length, 0)),
		slice: (start, end) => (items.length === 0 ? [[text(PAD), dim("nothing waits for you")]] : flat.slice(start, end)),
	};
}

/**
 * The transcript of one subagent: a line per message, the role in a column of ten in `muted`. A
 * tool call is `→ name args…` in `dim`, a tool result is drawn in `toolOutput`, and the text of
 * the user and of the assistant in `text`. Every message is one line.
 */
function transcriptSection(messages: readonly TranscriptLine[], width: number): Section {
	return {
		count: Math.max(1, messages.length),
		rowsAt: lineRows(messages.length),
		slice: (start, end) =>
			messages.length === 0
				? [[text(PAD), dim("no message in this session yet")]]
				: messages.slice(start, end).map((message) => {
						const body = cleanLine(message.text);
						const content: Span[] =
							message.role === "toolCall"
								? [dim(`→ ${body}`)]
								: [span(message.role === "toolResult" ? "toolOutput" : "text", body)];
						return clipSpans([text(PAD), ...cell(cleanLine(message.role), ROLE_COLUMNS, "muted"), text("  "), ...content], width);
					}),
	};
}

/** The line that stands in for the tabs while a transcript is shown: whose it is and how many messages it holds. */
function transcriptTitle(agent: string, messages: readonly TranscriptLine[]): Span[] {
	return [
		text(PAD),
		muted("transcript"),
		dim(SEPARATOR),
		text(agent),
		dim(SEPARATOR),
		muted(messages.length === 0 ? "no message" : `${messages.length} message${messages.length === 1 ? "" : "s"}`),
	];
}

/** A section of the run by its name. */
function sectionOf(snapshot: MonitorSnapshot, name: MonitorSection, width: number, now: number, selected: number): Section {
	switch (name) {
		case "steps":
			return stepsSection(snapshot, now, width, selected);
		case "log":
			return logSection(snapshot, width);
		case "items":
			return itemsSection(snapshot, width);
		case "artifacts":
			return artifactsTable(snapshot, width).section;
		default:
			return inboxSection(snapshot, width, selected);
	}
}

/** The header over the window of a section that has a table, when the run has a row for it. */
function sectionHeader(snapshot: MonitorSnapshot, name: MonitorSection, now: number, width: number): Span[] | undefined {
	return name === "steps"
		? stepsHeader(snapshot, now, width)
		: name === "artifacts"
			? artifactsTable(snapshot, width).header
			: undefined;
}

/** How many lines a section has with its header, which is what the height of the detail is made of. */
function sectionHeight(snapshot: MonitorSnapshot, name: MonitorSection, width: number, now: number): number {
	const header = name === "steps" || name === "artifacts" ? 1 : 0;
	return header + sectionOf(snapshot, name, width, now, 0).count;
}

/** Whether the marker moves through the rows of a section with the selection keys. */
const selectable = (name: MonitorSection): boolean => name === "steps" || name === "inbox";

/**
 * The frame of level 2, the detail of a run: the run on two lines, the graph, the tabs of its
 * five sections, and the section in focus in a window, with the hints under them.
 *
 * The height is the tallest of the five sections with everything around it, clamped to
 * `[14, rows - 2]`, so switching sections never moves the footer. A section that does not fit
 * scrolls in the window: the marker of the steps and of the inbox moves the window with it, and
 * the others scroll by themselves. `transcript` stands in for the section, `state.help` puts the
 * table of keys in place of the graph, the tabs, and the section.
 */
export function layoutDetail(
	snapshot: MonitorSnapshot,
	state: MonitorState,
	size: ScreenSize,
	keys: KeySource,
	now: number,
	transcript?: readonly TranscriptLine[],
): MonitorScreen {
	const { width } = size;
	// From `TALL_ROWS` rows the header has a blank line under it and the graph is vertical.
	const blank = size.rows >= TALL_ROWS ? 1 : 0;
	const help = state.help;
	const inTranscript = transcript !== undefined && !help;
	const graph = help ? [] : graphBlock(snapshot, size);
	const tallest = Math.max(...SECTIONS.map((name) => sectionHeight(snapshot, name, width, now)));
	// The rule, two lines of header, the blank line, the graph, the tabs, a blank line, the hints, and the rule.
	const height = clampHeight(8 + blank + graph.length + tallest, MINIMUM_HEIGHT, size.rows);
	const header = help || inTranscript ? undefined : sectionHeader(snapshot, state.section, now, width);
	const fixed = 7 + blank + graph.length + (help ? 0 : 1) + (header === undefined ? 0 : 1);
	const window = Math.max(1, height - fixed);
	const section = help
		? whole(helpRows(keys, width))
		: inTranscript
			? transcriptSection(transcript ?? [], width)
			: sectionOf(snapshot, state.section, width, now, state.selected);
	const selected = Math.max(0, Math.min(state.selected, section.rowsAt.length - 1));
	// A section the marker moves through keeps the selected row in view; any other scrolls where it was put.
	const top =
		selectable(state.section) && !help && !inTranscript ? keepInView(section.count, selected, state.top, window) : state.top;
	const cut = scrollWindow(section.count, top, window);
	const lines: Span[][] = [rule(width), detailTitle(snapshot, width), detailFacts(snapshot, width)];
	for (let index = 0; index < blank; index++) {
		lines.push([]);
	}
	lines.push(...graph);
	let tabStarts: number[] = [];
	let tabRow: number | undefined;
	if (!help) {
		if (inTranscript) {
			lines.push(clipSpans(transcriptTitle(state.transcript ?? "", transcript ?? []), width));
		} else {
			const tabs = tabLine(sectionCounts(snapshot), state.section, width);
			tabStarts = tabs.starts;
			tabRow = lines.length;
			lines.push(clipSpans(tabs.line, width));
		}
	}
	if (header !== undefined) {
		lines.push(header);
	}
	const windowRow = lines.length;
	const view = windowLines(section, cut, window);
	lines.push(...view.lines, []);
	const stopping = state.stopping === snapshot.run.id ? snapshot.run.name : undefined;
	lines.push(statusLine(state, detailHints(keys, inTranscript), stopping, width), rule(width));
	return { lines, window: view.window, windowRow, rowLines: view.rowLines, tabStarts, tabRow };
}

/** The ids of the questions and holes of a run, the questions first: what the inbox lists. */
const inboxIds = (snapshot: RunSnapshot): string[] => [
	...snapshot.questions.map((question) => `?${question.id}`),
	...snapshot.holes.map((hole) => `+${hole.id}`),
];

/** How many columns of a question the draft of a reply carries. */
const DRAFT_COLUMNS = 120;

/** A value between a lower and an upper bound; an empty range gives the upper bound. */
function between(value: number, low: number, high: number): number {
	return Math.max(Math.min(value, high), low);
}

/** What a steer puts in the editor. The message that follows it reaches the agent through the main agent. */
function steerAction(run: RunView, agent: string): MonitorAction {
	return { kind: "steer", runId: run.id, runName: run.name, agent, text: `Steer ${agent} in ${run.name}: ` };
}

/** What the draft of an answer puts in the editor, naming the question it answers. */
function replyAction(run: RunView, question: QuestionView): MonitorAction {
	const asked = clip(question.question, DRAFT_COLUMNS);
	return {
		kind: "reply",
		runId: run.id,
		questionId: question.id,
		agent: question.agent,
		text: `Reply to ${question.id} (${question.agent} asks: ${asked}): `,
	};
}

/** What the draft of a fill puts in the editor, naming the hole and the line it waits at. The path is where the script of the run lives. */
function fillAction(run: RunView, hole: HoleView): MonitorAction {
	const path = run.source.label;
	return {
		kind: "fill",
		runId: run.id,
		holeId: hole.id,
		path,
		line: hole.line,
		text: `Fill ${hole.id} at ${path}:${hole.line}: `,
	};
}

/** A frame the monitor painted, kept until the terminal, the runs, the revision, the second, or the state changes. */
interface Frame {
	width: number;
	rows: number;
	runs: readonly RunSummary[];
	snapshot: MonitorSnapshot | undefined;
	second: number;
	revision: number;
	lines: string[];
}

/**
 * The monitor as pi mounts it in the slot of the editor: the run list, and under it the detail
 * of a run with its five sections and the transcript of one of its subagents.
 *
 * It keeps where the monitor stands and answers the keys that move it; the lines come from
 * `layoutList` and `layoutDetail`. It fetches nothing itself and reads no clock: whatever it
 * needs it asks `MonitorSource`, and it asks for a frame when the source said a run changed, or
 * when a second passed over one whose time the frame shows. It captures the viewport keys of a
 * fullscreen terminal, so a page key scrolls the section and not the transcript above.
 */
export class MonitorView implements Component {
	readonly capturesViewportInput = true;

	private readonly painter: Painter;
	private readonly source: MonitorSource;
	private readonly keys: KeySource;
	private readonly tui: TuiSource;
	private readonly answer: (action: MonitorAction | undefined) => void;
	private readonly state: MonitorState = monitorState();
	/** The run the marker of the list is on, and where it was: the list reorders under the marker. */
	private listRun: string | undefined;
	private listIndex: number | undefined;
	/** The step the marker is on, and where it was: the steps reorder under the marker. */
	private stepId: number | undefined;
	private stepIndex: number | undefined;
	/** Whose inbox the monitor has seen, so only what arrives later opens it. */
	private seenRun: string | undefined;
	private inboxSeen: ReadonlySet<string> = new Set();
	private frame: Frame | undefined;
	/** The last frame, for a click to find the row and the tab under it. */
	private geometry: MonitorScreen | undefined;
	/** What the last frame marked: a run of the list, a step, or an item of the inbox. */
	private marked: RunSummary | undefined;
	private markedStep: StepView | undefined;
	private markedItem: QuestionView | HoleView | undefined;
	private snapshot: MonitorSnapshot | undefined;
	/** The lines of the body the last frame showed, which is how far a page moves. */
	private page = 1;
	private second = Number.NaN;
	private revision = Number.NaN;
	private runs: readonly RunSummary[] | undefined;
	private stopWatching: (() => void) | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private closed = false;

	constructor(
		painter: Painter,
		source: MonitorSource,
		keys: KeySource,
		tui: TuiSource,
		done: (action: MonitorAction | undefined) => void,
	) {
		this.painter = painter;
		this.source = source;
		this.keys = keys;
		this.tui = tui;
		this.answer = done;
	}

	/** The lines of the monitor, the same array while the terminal, the runs, the revision, the second, and the state are the same. */
	render(width: number): readonly string[] {
		const runs = this.source.runs();
		const now = this.source.now();
		const rows = this.tui.terminal.rows;
		const second = Math.floor(now / 1000);
		const revision = this.source.revision();
		// This is where every change passes through, so this is where a run that left and a question that arrived are noticed.
		const snapshot = this.state.level === "detail" ? this.source.snapshot(this.state.runId ?? "") : undefined;
		this.observe(snapshot);
		const frame = this.frame;
		if (
			frame !== undefined &&
			frame.width === width &&
			frame.rows === rows &&
			frame.runs === runs &&
			frame.snapshot === snapshot &&
			frame.second === second &&
			frame.revision === revision
		) {
			return frame.lines;
		}
		const screen = this.screen(runs, snapshot, { width, rows }, now);
		const lines = screen.lines.map((line) => paintLine(line, this.painter, width));
		this.remember(screen);
		this.frame = { width, rows, runs, snapshot, second, revision, lines: lines.slice() };
		this.runs = runs;
		this.second = second;
		this.revision = revision;
		return this.frame.lines;
	}

	/** Drops what was painted, as a theme change asks for. */
	invalidate(): void {
		this.frame = undefined;
	}

	/** Every key of the monitor, by the level it is on and what is waiting for the next key. */
	handleInput(data: string): void {
		if (this.closed) {
			return;
		}
		const keys = this.keys;
		// A stop waits for `y`. Any other key cancels it and does nothing else.
		if (this.state.stopping !== undefined) {
			if (data === "y") {
				this.source.stop(this.state.stopping);
			}
			this.state.stopping = undefined;
			this.changed();
			return;
		}
		this.state.notice = undefined;
		if (this.state.help) {
			if (data === "?" || keys.matches(data, "tui.select.cancel")) {
				this.state.help = false;
				this.changed();
			}
			return;
		}
		if (keys.matches(data, "tui.select.pageUp")) {
			this.move(-this.page);
		} else if (keys.matches(data, "tui.select.pageDown")) {
			this.move(this.page);
		} else if (keys.matches(data, "tui.select.up")) {
			this.move(-1);
		} else if (keys.matches(data, "tui.select.down")) {
			this.move(1);
		} else if (keys.matches(data, "tui.select.cancel")) {
			this.back();
		} else if (keys.matches(data, "tui.select.confirm")) {
			this.confirm();
		} else if (data === "?") {
			this.state.help = true;
			this.changed();
		} else if (data === "w") {
			// The same state `/workflow widget on` and `off` set, and the line over the hints says which it is now.
			const enabled = !this.source.panelEnabled();
			this.source.setPanel(enabled);
			this.state.notice = enabled ? "live panel shown" : "live panel hidden";
			this.changed();
		} else if (data === "s") {
			this.askStop();
		} else if (data === "p") {
			this.pauseOrResume();
		} else if (data === "r" && this.state.level === "list") {
			this.resume();
		} else if (this.state.level === "detail") {
			this.detailKey(data);
		}
	}

	/** The mouse of a fullscreen terminal: the wheel scrolls what is shown, a click marks a row or picks a tab. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.closed) {
			return undefined;
		}
		const geometry = this.geometry;
		if (event.type === "wheel") {
			if ((event.wheelDelta ?? 0) !== 0) {
				this.move(event.wheelDelta ?? 0);
			}
			return { handled: true };
		}
		if (event.type !== "click" || event.button !== "left" || geometry === undefined) {
			return undefined;
		}
		if (geometry.tabRow === event.y) {
			const at = geometry.tabStarts.findIndex((start, index) => {
				const next = geometry.tabStarts[index + 1];
				return event.x >= start && (next === undefined || event.x < next - ITEM_GAP);
			});
			if (at !== -1 && SECTIONS[at] !== undefined) {
				this.switchSection(SECTIONS[at]);
				return { handled: true };
			}
			return undefined;
		}
		const offset = event.y - geometry.windowRow;
		let row = -1;
		geometry.rowLines.forEach((line, index) => {
			if (line >= 0 && line <= offset) {
				row = index;
			}
		});
		if (row === -1 || row === this.state.selected || !this.selectable()) {
			return undefined;
		}
		this.state.selected = row;
		this.listRun = undefined;
		this.listIndex = undefined;
		this.stepId = undefined;
		this.stepIndex = undefined;
		this.changed();
		return { handled: true };
	}

	/** Starts following the runs: the source says when one changed, and a timer looks whether a second passed. */
	start(): void {
		if (this.stopWatching === undefined) {
			this.stopWatching = this.source.subscribe(() => this.changed());
		}
		this.timer ??= setInterval(() => this.tick(), TICK_MS);
	}

	/**
	 * Asks for a frame when a run changed since the last one, or when a second passed over a run
	 * whose time the frame shows; what the timer calls. A workspace at rest asks for nothing: what
	 * a frame of settled runs shows does not move with the clock.
	 */
	tick(): void {
		const revision = this.source.revision();
		if (revision !== this.revision || (Math.floor(this.source.now() / 1000) !== this.second && this.going())) {
			this.changed();
		}
	}

	/** Whether the frame the monitor holds shows a run that still goes, whose elapsed time the next second moves. */
	private going(): boolean {
		return this.runs?.some((run) => isActive(run.run)) === true;
	}

	/** Stops following the runs. pi calls it when the monitor closed. */
	dispose(): void {
		this.closed = true;
		this.stopWatching?.();
		this.stopWatching = undefined;
		if (this.timer !== undefined) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	/** Whether the marker can move through the rows of what is shown; anything else scrolls by lines. */
	private selectable(): boolean {
		return this.state.level === "list" || (this.state.transcript === undefined && selectable(this.state.section));
	}

	/** Moves the marker, or scrolls what is shown, by `lines`: one line, or a page. */
	private move(lines: number): void {
		if (this.selectable()) {
			const count = this.state.level === "list" ? this.source.runs().length : (this.geometry?.rowLines.length ?? 1);
			const next = between(this.state.selected + lines, 0, Math.max(0, count - 1));
			if (next === this.state.selected) {
				return;
			}
			this.state.selected = next;
			this.listRun = undefined;
			this.listIndex = undefined;
			this.stepId = undefined;
			this.stepIndex = undefined;
			this.changed();
			return;
		}
		const shown = this.geometry?.window;
		const from = this.state.top === TO_END ? (shown?.start ?? 0) : this.state.top;
		// Scrolling down onto the end, or past it, follows the tail again from there.
		const to = lines > 0 && (shown?.below ?? 0) <= lines ? TO_END : Math.max(0, from + lines);
		if (to === this.state.top) {
			return;
		}
		this.state.top = to;
		this.changed();
	}

	/** One step back: a transcript to its section, the detail to the list, and the list out of the monitor. */
	private back(): void {
		if (this.state.level === "list") {
			this.close(undefined);
			return;
		}
		if (this.state.transcript !== undefined) {
			this.state.transcript = undefined;
		} else {
			this.state.level = "list";
			this.state.section = "steps";
			this.state.selected = 0;
			this.state.top = 0;
			this.stepId = undefined;
			this.stepIndex = undefined;
		}
		this.changed();
	}

	/** What confirm does where the monitor stands: open a run, open the transcript of a step, or draft an answer. */
	private confirm(): void {
		if (this.state.level === "list") {
			const run = this.marked;
			if (run === undefined) {
				return;
			}
			this.open(run.run.id);
			return;
		}
		if (this.state.transcript !== undefined) {
			this.state.transcript = undefined;
			this.changed();
			return;
		}
		if (this.state.section === "steps") {
			this.transcript();
		} else if (this.state.section === "inbox") {
			const run = this.snapshot?.run;
			const item = this.markedItem;
			if (run === undefined || item === undefined) {
				return;
			}
			this.close("agent" in item ? replyAction(run, item) : fillAction(run, item));
		}
	}

	/** Opens the transcript of the agent of the marked step; a step without a subagent has none. */
	private transcript(): void {
		const agent = this.markedStep?.agent;
		if (agent === undefined || this.state.transcript !== undefined) {
			if (this.state.transcript !== undefined) {
				this.state.transcript = undefined;
				this.changed();
			}
			return;
		}
		this.state.transcript = agent;
		this.state.top = TO_END;
		this.changed();
	}

	/** Asks for `y` before stopping the run under the marker, when that run is still going. */
	private askStop(): void {
		const run = this.state.level === "list" ? this.marked?.run : this.snapshot?.run;
		if (run === undefined || !isActive(run)) {
			return;
		}
		this.state.stopping = run.id;
		this.changed();
	}

	/**
	 * Pauses a run, or the running ask of the agent of the marked step, and resumes what is
	 * paused. In the detail with no such step marked, it pauses or resumes the whole run.
	 */
	private pauseOrResume(): void {
		const run = this.snapshot?.run ?? this.marked?.run;
		if (run === undefined) {
			return;
		}
		const step = this.state.level === "detail" && this.state.section === "steps" ? this.markedStep : undefined;
		if (step !== undefined && step.agent !== undefined) {
			const held =
				step.state === "paused" || this.snapshot?.agents.some((agent) => agent.name === step.agent && agent.state === "paused");
			if (held) {
				this.source.resume(run.id);
			} else if (step.state === "running" || step.state === "waiting-provider" || step.state === "waiting-answer") {
				this.source.pause(run.id, step.agent);
			}
			return;
		}
		if (run.status === "running") {
			this.source.pause(run.id);
		} else if (run.status === "paused") {
			this.source.resume(run.id);
		}
	}

	/** Resumes the run under the marker of the list where it can be resumed; an errored or a paused run is refused with a notice. */
	private resume(): void {
		const run = this.marked?.run;
		if (run === undefined || run.status === "completed" || run.status === "superseded") {
			return;
		}
		if (run.status === "paused") {
			this.state.notice = "A paused run continues with p; r resumes a run that stopped.";
			this.changed();
			return;
		}
		if (isActive(run)) {
			return;
		}
		if (run.status === "errored") {
			this.state.notice = "An errored run cannot be resumed: amend it with a new script, or start another.";
			this.changed();
			return;
		}
		this.source.resume(run.id);
	}

	/** The keys of the detail: the arrows and the digits switch the section, `t` the transcript of a step, and `m` a steer to its agent. */
	private detailKey(data: string): void {
		const at = SECTIONS.findIndex((_, index) => data === String(index + 1));
		if (at !== -1) {
			this.switchSection(SECTIONS[at]);
		} else if (matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
			const step = matchesKey(data, Key.left) ? -1 : 1;
			this.switchSection(SECTIONS[(SECTIONS.indexOf(this.state.section) + step + SECTIONS.length) % SECTIONS.length]);
		} else if (data === "t") {
			this.transcript();
		} else if (data === "m") {
			const run = this.snapshot?.run;
			const agent = this.markedStep?.agent;
			if (this.state.section === "steps" && run !== undefined && agent !== undefined) {
				this.close(steerAction(run, agent));
			}
		}
	}

	/** Opens a run in the detail, on its steps. */
	private open(runId: string): void {
		this.state.level = "detail";
		this.state.runId = runId;
		this.state.section = "steps";
		this.state.selected = 0;
		this.state.top = 0;
		this.state.help = false;
		this.stepId = undefined;
		this.stepIndex = undefined;
		this.changed();
	}

	/** Shows another section of the run, from its first line, and leaves the transcript and the table of keys. */
	private switchSection(section: MonitorSection | undefined): void {
		if (section === undefined || (section === this.state.section && this.state.transcript === undefined)) {
			return;
		}
		this.state.section = section;
		this.state.selected = 0;
		this.state.top = 0;
		this.state.transcript = undefined;
		this.state.help = false;
		this.stepId = undefined;
		this.stepIndex = undefined;
		this.changed();
	}

	/**
	 * Notices what changed since the last frame. A run that is no longer known sends the monitor
	 * back to the list. A question or a hole that arrives in the open run opens its inbox by
	 * itself and puts the marker on it; what was already waiting when the run was opened does not.
	 */
	private observe(snapshot: MonitorSnapshot | undefined): void {
		const state = this.state;
		if (snapshot === undefined) {
			if (state.level === "detail") {
				state.level = "list";
				state.transcript = undefined;
				state.notice = "That run is no longer known.";
				this.listRun = state.runId;
				this.listIndex = undefined;
			}
			return;
		}
		const ids = inboxIds(snapshot);
		if (snapshot.run.id !== this.seenRun) {
			this.seenRun = snapshot.run.id;
			this.inboxSeen = new Set(ids);
			return;
		}
		const fresh = ids.findIndex((id) => !this.inboxSeen.has(id));
		if (fresh === -1) {
			return;
		}
		this.inboxSeen = new Set(ids);
		if (state.section !== "inbox" || state.transcript !== undefined || state.help) {
			state.section = "inbox";
			state.selected = fresh;
			state.top = 0;
			state.transcript = undefined;
			state.help = false;
		}
	}

	/** Lays the frame out: where the marker is on is found again by id, since the list and the steps reorder under it. */
	private screen(
		runs: readonly RunSummary[],
		snapshot: MonitorSnapshot | undefined,
		size: ScreenSize,
		now: number,
	): MonitorScreen {
		const state = this.state;
		this.snapshot = snapshot;
		this.marked = undefined;
		this.markedStep = undefined;
		this.markedItem = undefined;
		if (snapshot === undefined) {
			const ordered = listOrder(runs);
			this.follow(ordered, (run) => run.run.id, "listRun", "listIndex");
			state.selected = between(state.selected, 0, Math.max(0, ordered.length - 1));
			this.listRun = ordered[state.selected]?.run.id;
			this.listIndex = state.selected;
			this.marked = ordered[state.selected];
			return layoutList(runs, state, size, this.keys);
		}
		if (state.section === "steps") {
			const steps = orderedSteps(snapshot);
			this.follow(steps, (step) => step.id, "stepId", "stepIndex");
			state.selected = between(state.selected, 0, Math.max(0, steps.length - 1));
			this.stepId = steps[state.selected]?.id;
			this.stepIndex = state.selected;
			this.markedStep = steps[state.selected];
		} else if (state.section === "inbox") {
			const items: (QuestionView | HoleView)[] = [...snapshot.questions, ...snapshot.holes];
			state.selected = between(state.selected, 0, Math.max(0, items.length - 1));
			this.markedItem = items[state.selected];
		}
		const messages =
			state.transcript === undefined ? undefined : this.source.transcript(snapshot.run.id, state.transcript, TRANSCRIPT_LINES);
		return layoutDetail(snapshot, state, size, this.keys, now, messages);
	}

	/**
	 * Keeps the marker on the same row of a list that reordered under it: the row the marker was
	 * on is found again by its id, and the selection moves by as many rows as that row did.
	 */
	private follow<T>(
		rows: readonly T[],
		idOf: (row: T) => string | number,
		byId: "listRun" | "stepId",
		byIndex: "listIndex" | "stepIndex",
	): void {
		const id = this[byId];
		const was = this[byIndex];
		this[byId] = undefined;
		this[byIndex] = undefined;
		if (id === undefined || was === undefined) {
			return;
		}
		const now = rows.findIndex((row) => idOf(row) === id);
		if (now !== -1 && now !== was) {
			this.state.selected = between(this.state.selected + now - was, 0, Math.max(0, rows.length - 1));
		}
	}

	/** Keeps what the next key and the next frame need of the frame just laid out. */
	private remember(screen: MonitorScreen): void {
		this.geometry = screen;
		this.page = Math.max(1, screen.window.end - screen.window.start);
		if (this.selectable()) {
			// The window stays where the marker left it.
			this.state.top = screen.window.start;
		} else if (screen.window.below === 0 && this.state.top !== 0) {
			// What scrolls follows its tail again once its end is in the window.
			this.state.top = TO_END;
		}
	}

	/** Notes that the state changed: the next frame is laid out again, and pi is asked for it. */
	private changed(): void {
		this.frame = undefined;
		this.tui.requestRender();
	}

	private close(action: MonitorAction | undefined): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.answer(action);
	}
}

/** The monitor as pi mounts it: a component that can be disposed of when it closes. */
export type MountedMonitor = MonitorView & { dispose(): void };

/**
 * The factory pi hands to `ctx.ui.custom<MonitorAction | undefined>(…)`. Of what pi passes in it
 * names only what the monitor uses, so a test hands in a `TuiSource` and a `KeySource` of its own
 * where pi hands in its TUI and its `KeybindingsManager`.
 */
export type MonitorFactory = (
	tui: TuiSource,
	theme: Theme,
	keybindings: KeySource,
	done: (action: MonitorAction | undefined) => void,
) => MountedMonitor;

/**
 * The factory for the `/workflow` monitor. It paints with the theme pi hands in, reads the rows
 * of the terminal of pi, and starts following the runs; pi disposes of the monitor when it closes.
 */
export function monitorFactory(source: MonitorSource): MonitorFactory {
	return (tui, theme, keybindings, done) => {
		const view = new MonitorView(painterOf(theme), source, keybindings, tui, done);
		view.start();
		return view;
	};
}
