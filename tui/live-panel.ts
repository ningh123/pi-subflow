/**
 * The live panel above the editor: what runs now, how far it is, what
 * waits, and what it costs, for every active run of the workspace.
 *
 * `layoutPanel` is pure. It takes the views of the runs, the size of the terminal, and the time, and
 * returns plain lines, so everything it decides is tested without a TUI. `LivePanel` only paints
 * those lines with the theme: it takes no key, reads no clock, and starts no timer.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	clip,
	clipSpans,
	formatDuration,
	formatTokens,
	formatUsd,
	joinSpans,
	type Painter,
	paintSpans,
	type Span,
	span,
	spanText,
} from "./format.ts";
import { graphLine } from "./graph.ts";
import type { HoleView, LogView, PhaseView, QuestionView, RunSummary, RunView, StepView, Waiting } from "./view.ts";

/**
 * One active run as the panel reads it: its summary and the views of its phases, steps, logs,
 * questions, and holes.
 */
export interface PanelRun {
	summary: RunSummary;
	phases: readonly PhaseView[];
	steps: readonly StepView[];
	logs: readonly LogView[];
	/** The questions nobody has answered. */
	questions: readonly QuestionView[];
	/** The holes that still wait for their fill. */
	holes: readonly HoleView[];
}

/** The size of the terminal and the moment a layout is made for. */
export interface PanelSize {
	/** Columns. */
	width: number;
	/** Rows. */
	rows: number;
	/** Epoch ms. */
	now: number;
}

/** The lines of the panel, plain, and the runs that got no block. */
export interface PanelLayout {
	/** One array of spans per line, each at most `width` columns, each with one column of left padding. */
	lines: readonly (readonly Span[])[];
	/** The active runs that did not fit, in the order they started. */
	omitted: readonly PanelRun[];
}

/** From this many columns the single run has four lines and the header of a block carries the usage. */
const WIDE_COLUMNS = 96;
/** From this many columns the graph has its own line; below it the graph goes and `phases` moves into the header. */
const GRAPH_COLUMNS = 40;
/** From this many columns a cost stands on the line that closes the panel. */
const COST_COLUMNS = 80;
/** The panel takes a third of the rows of the terminal, and never fewer or more lines than this. */
const HEIGHT_SHARE = 3;
const MINIMUM_HEIGHT = 10;
const MAXIMUM_HEIGHT = 25;
/** One column of left padding, as in the dialogs of pi. */
const PAD = " ";
/** Three spaces between the items of a now-line, and two between a line and what is right-aligned on it. */
const ITEM_GAP = 3;
const SIDE_GAP = 2;
/** The lead of a header: the padding, the glyph, and the space after it. */
const HEADER_LEAD = 3;
/** A run name keeps at least this many columns in a header, and clips its end. */
const NAME_COLUMNS = 8;
/** The longest log line the now-line shows. */
const LOG_COLUMNS = 100;
const SEPARATOR = " · ";
const SEPARATOR_WIDTH = 3;
const HINT = "/workflow";

/** What a run waits for: the glyph that replaces `◉`, what the header says, and where the user answers. */
const WAITING: Record<Exclude<Waiting, "none">, { glyph: string; text: string; hint: string }> = {
	provider: { glyph: "…", text: "waiting for provider", hint: "" },
	answer: { glyph: "?", text: "waiting for your answer", hint: "reply in chat" },
	hole: { glyph: "+", text: "waiting for hole fill", hint: "fill in chat" },
};

/**
 * The waiting state of a running run with its hint: where the user answers, or for the provider how
 * long until its next attempt (`retryIn` of the view; nothing when every attempt is due).
 */
function waitingOf(view: RunView): { glyph: string; text: string; hint: string } | undefined {
	if (view.status !== "running" || view.waiting === "none") {
		return undefined;
	}
	const state = WAITING[view.waiting];
	if (view.waiting === "provider" && view.retryIn !== undefined) {
		return { ...state, hint: `retry in ${view.retryIn}` };
	}
	return state;
}

const text = (value: string): Span => span("text", value);
const muted = (value: string): Span => span("muted", value);
const dim = (value: string): Span => span("dim", value);

/** The width in columns of a line of spans. */
const widthOf = (spans: readonly Span[]): number => visibleWidth(spanText(spans));

/** The glyph of a run, in the token of its state. A waiting state replaces it; a pause is `║`. */
function runGlyph(run: RunView): Span {
	if (run.status === "running" && run.waiting !== "none") {
		return span("warning", WAITING[run.waiting].glyph);
	}
	switch (run.status) {
		case "running":
			return span("accent", "◉");
		case "paused":
			return span("accent", "║");
		case "completed":
			return span("success", "✓");
		case "errored":
			return span("error", "✗");
		case "stopped":
			return span(run.stopReason === "user" || run.stopReason === "model" ? "muted" : "warning", "!");
		default:
			return span("muted", "›");
	}
}

/** The rounds of the phase the run is in; one when no phase repeats. */
function roundsOf(phases: readonly PhaseView[]): number {
	const active = phases.filter((phase) => phase.state === "active");
	const pool = active.length > 0 ? active : phases;
	return pool.reduce((most: number, phase: PhaseView) => Math.max(most, phase.rounds), 0);
}

/** The tokens of a run, in and out, the way the footer of pi counts them. */
const usageText = (input: number, output: number): string => `↑${formatTokens(input)} ↓${formatTokens(output)}`;

/**
 * The first line of a run: its glyph, its name in bold, and its segments, each added while it fits.
 *
 * The name is clipped, never below `NAME_COLUMNS`, to make room for what leads: what the run waits
 * for and where to answer, the time it has been going, and `phases d/t` where there is no graph
 * line to show it. Everything else is added after it while it fits: `phases d/t`, `asks`,
 * `round N`, and in a block the usage and the cost. Where even the leading segments do not fit
 * beside the shortest name, they are left out from the end, so the line never ends in a cut.
 */
function headerLine(run: PanelRun, width: number, form: { block: boolean; graphShown: boolean }): Span[] {
	const summary = run.summary;
	const view = summary.run;
	const separator = dim(SEPARATOR);
	const elapsed: Span[] = [text(formatDuration(view.elapsedMs))];
	const phases: Span[] = summary.phasesTotal > 0 ? [text(`phases ${summary.phasesFinished}/${summary.phasesTotal}`)] : [];
	const asks: Span[] = summary.asks.total > 0 ? [text(`asks ${summary.asks.done}/${summary.asks.total}`)] : [];
	const rounds = roundsOf(run.phases);
	const round: Span[] = rounds > 1 ? [text(`round ${rounds}`)] : [];
	const later: (readonly Span[])[] = form.block
		? [
				width >= WIDE_COLUMNS ? [text(usageText(view.usage.input, view.usage.output))] : [],
				width >= COST_COLUMNS ? [text(formatUsd(view.usage.costUsd))] : [],
				asks,
				round,
			]
		: [asks, round];
	const waiting = waitingOf(view);
	const head: (readonly Span[])[] = waiting === undefined ? [] : [[span("warning", waiting.text)]];
	const hint: (readonly Span[])[] = waiting !== undefined && waiting.hint !== "" && !form.block ? [[dim(waiting.hint)]] : [];
	// A paused run says so before the time it has been going, which stands still.
	const clock: (readonly Span[])[] = view.status === "paused" ? [[span("accent", "paused")], elapsed] : [elapsed];
	// Without the graph line, `phases d/t` is the only place the progress shows, so it leads.
	const leading: (readonly Span[])[] = form.graphShown ? [...clock] : [...(phases.length > 0 ? [phases] : []), ...clock];
	const withHint = [...head, ...hint, ...leading];
	const withoutHint = [...head, ...leading];
	// The hint of a waiting state is the first to go when the name would have to shrink below its floor for it.
	const sized =
		hint.length === 1 && HEADER_LEAD + NAME_COLUMNS + SEPARATOR_WIDTH + widthOf(joinSpans(withHint, separator)) <= width
			? withHint
			: withoutHint;

	// The name is clipped to what is left of the line and never below eight columns. A cap wider than
	// the name leaves it whole.
	const cap = Math.max(NAME_COLUMNS, width - HEADER_LEAD - SEPARATOR_WIDTH - widthOf(joinSpans(sized, separator)));
	const parts: (readonly Span[])[] = view.name === "" ? [] : [[span("text", clip(view.name, cap), true)]];
	// A segment with nothing to say (no round, no usage at this width) is empty, and gets no separator.
	for (const segment of [...sized, ...(form.graphShown ? [phases] : []), ...later]) {
		if (HEADER_LEAD + widthOf(joinSpans([...parts, segment], separator)) > width) {
			break;
		}
		parts.push(segment);
	}
	if (parts.length === 0) {
		return clipSpans([text(PAD), runGlyph(view)], width);
	}
	return clipSpans([text(PAD), runGlyph(view), text(" "), ...joinSpans(parts, separator)], width);
}

/** One thing on a now-line: in full, the same without its elapsed time, and the name it is counted under. */
interface NowItem {
	text: Span[];
	short: Span[];
	name: string;
}

/**
 * The steps that stand on the now-line, oldest first: the running ones, the ones held by a pause,
 * and the ones the provider sent away. A step that waits for an answer is not among them when its
 * question is listed, which says more than the step would.
 */
function liveSteps(run: PanelRun): StepView[] {
	const asked = new Set(run.questions.map((question) => question.agent));
	return run.steps
		.filter(
			(step) =>
				step.state === "running" ||
				step.state === "paused" ||
				step.state === "waiting-provider" ||
				(step.state === "waiting-answer" && !asked.has(step.agent ?? "")),
		)
		.sort((left, right) => (left.startedAt ?? Number.MAX_SAFE_INTEGER) - (right.startedAt ?? Number.MAX_SAFE_INTEGER));
}

/**
 * One step of the now-line: `◉ agent · activity · elapsed`, `… agent · waiting for provider`, or
 * `║ agent · paused · elapsed`. A step without a subagent is named by its kind, and one with no
 * tool call running by its instructions.
 */
function stepItem(step: StepView, now: number): NowItem {
	const agent = step.agent ?? step.kind;
	if (step.state === "waiting-provider") {
		const spans = [span("warning", "…"), text(" "), text(agent), dim(SEPARATOR), muted("waiting for provider")];
		return { text: spans, short: spans, name: agent };
	}
	const head: Span[] = [span("accent", step.state === "paused" ? "║" : "◉"), text(" "), text(agent)];
	const activity = step.activity || step.label;
	const what: (readonly Span[])[] =
		step.state === "paused" ? [[span("accent", "paused")]] : activity === "" ? [] : [[muted(activity)]];
	const short = joinSpans([head, ...what], dim(SEPARATOR));
	// The elapsed time shows from the first whole second on, never as `0s`.
	const elapsed = step.startedAt === undefined ? 0 : (step.endedAt ?? now) - step.startedAt;
	const full = elapsed >= 1000 ? joinSpans([short, [dim(formatDuration(elapsed))]], dim(SEPARATOR)) : short;
	return { text: full, short, name: agent };
}

/**
 * What stands on the now-line while no step is live: the newest log line, else how many steps wait
 * for a slot, else `between phases`.
 */
function idleItem(run: PanelRun): NowItem {
	const newest = run.logs.reduce<LogView | undefined>(
		(last, log) => (last === undefined || log.at >= last.at ? log : last),
		undefined,
	);
	const queued = run.steps.filter((step) => step.state === "queued").length;
	let spans: Span[];
	if (newest !== undefined) {
		spans = [muted("last"), text(" "), dim(clip(newest.message, LOG_COLUMNS))];
	} else if (queued > 0) {
		spans = joinSpans([[muted(`${queued} queued`)], [muted("waiting for a slot")]], dim(SEPARATOR));
	} else {
		spans = [muted("between phases")];
	}
	return { text: spans, short: spans, name: "" };
}

/**
 * What goes on the now-line, in its order: every waiting question, every waiting hole, then the
 * steps oldest first. A question always comes first, whatever started later.
 */
function nowItems(run: PanelRun, now: number): NowItem[] {
	const items: NowItem[] = [
		...run.questions.map((question): NowItem => {
			const spans = [span("warning", "?"), text(" "), text(question.agent), muted(" asks: "), text(question.question)];
			return { text: spans, short: spans, name: question.agent };
		}),
		...run.holes.map((hole): NowItem => {
			const spans = [span("warning", "+"), text(" "), text(`hole ${hole.name}`), muted(": "), text(hole.prompt)];
			return { text: spans, short: spans, name: hole.name };
		}),
		...liveSteps(run).map((step) => stepItem(step, now)),
	];
	return items.length > 0 ? items : [idleItem(run)];
}

/**
 * The items of a now-line on at most `width` columns, three spaces apart. What does not fit becomes
 * a tail after the first item and those that fit beside it: `+2: writer, scout` while the names
 * fit, else `+N more`. When even that is too wide the first item loses its elapsed time, then its
 * end. The tail itself is never cut.
 */
function pack(items: readonly NowItem[], width: number): Span[] {
	if (items.length === 0) {
		return [];
	}
	const [first, ...rest] = items;
	const fitting: NowItem[] = [];
	const dropped: NowItem[] = [];
	let used = widthOf(first.text);
	for (const item of rest) {
		const needed = ITEM_GAP + widthOf(item.text);
		if (dropped.length === 0 && used + needed <= width) {
			fitting.push(item);
			used += needed;
		} else {
			dropped.push(item);
		}
	}
	const spaced = (head: readonly Span[], ...beside: readonly (readonly Span[])[]): Span[] => {
		const line = [...head];
		for (const part of beside) {
			line.push(text(" ".repeat(ITEM_GAP)), ...part);
		}
		return line;
	};
	const beside = fitting.map((item) => item.text);
	if (dropped.length === 0) {
		return clipSpans(spaced(first.text, ...beside), width);
	}
	const names = dropped.map((item) => item.name).filter((name) => name !== "");
	const more = muted(`+${dropped.length} more`);
	const tails: Span[] = names.length > 0 ? [muted(`+${dropped.length}: ${names.join(", ")}`), more] : [more];
	for (const tail of tails) {
		const line = spaced(first.text, ...beside, [tail]);
		if (widthOf(line) <= width) {
			return line;
		}
	}
	const shorter = spaced(first.short, ...beside, [more]);
	if (widthOf(shorter) <= width) {
		return shorter;
	}
	if (fitting.length > 0) {
		return clipSpans(spaced(first.text, [muted(`+${dropped.length + fitting.length} more`)]), width);
	}
	// Nothing fits beside the first item: it keeps what is left of the line, up to the tail.
	const budget = Math.max(1, width - ITEM_GAP - widthOf([more]));
	const head = widthOf(first.short) <= budget ? first.short : first.text;
	return clipSpans(spaced(clipSpans(head, budget), [more]), width);
}

/** The height the panel may take: a third of the rows, never fewer than 10 lines and never more than 25. */
function heightBound(rows: number): number {
	const whole = Number.isFinite(rows) ? Math.max(0, rows) : 0;
	return Math.min(MAXIMUM_HEIGHT, Math.max(MINIMUM_HEIGHT, Math.floor(whole / HEIGHT_SHARE)));
}

/** The time of the newest step or log line of a run: what makes it the most recently active. */
function lastActivityAt(run: PanelRun): number {
	let latest = run.summary.run.startedAt ?? 0;
	for (const step of run.steps) {
		latest = Math.max(latest, step.startedAt ?? 0, step.endedAt ?? 0);
	}
	for (const log of run.logs) {
		latest = Math.max(latest, log.at);
	}
	return latest;
}

/** Whether the run waits for the user: for an answer, or for the fill of a hole. */
const waitsForUser = (run: PanelRun): boolean => run.summary.run.waiting === "answer" || run.summary.run.waiting === "hole";

/**
 * The runs that get a block. All of them while their blocks and the totals line fit the height.
 * Otherwise the first line announces the rest and takes a line of its own: the runs that wait for
 * the user are kept first, then the most recently active. What is kept stays in the order the runs
 * started, so a block never moves because another run grew busier.
 */
function keep(runs: readonly PanelRun[], blockHeight: number, bound: number): { shown: PanelRun[]; omitted: PanelRun[] } {
	if (1 + runs.length * blockHeight <= bound) {
		return { shown: [...runs], omitted: [] };
	}
	const capacity = Math.max(0, Math.floor((bound - 2) / blockHeight));
	const byPriority = [...runs].sort(
		(left, right) => Number(waitsForUser(right)) - Number(waitsForUser(left)) || lastActivityAt(right) - lastActivityAt(left),
	);
	const kept = new Set(byPriority.slice(0, capacity));
	return {
		shown: runs.filter((run) => kept.has(run)),
		omitted: runs.filter((run) => !kept.has(run)),
	};
}

/** A cost as the panel prints it: against its limit when the run has one. */
function costText(run: RunView): string {
	const cost = formatUsd(run.usage.costUsd);
	return run.budgets.cost.limit === undefined ? cost : `${cost} of ${formatUsd(run.budgets.cost.limit)}`;
}

/**
 * A line with `right` ending at its last column. When both do not fit, `left` is clipped; where
 * that would leave it fewer than eight columns, `right` is dropped and `left` takes the line.
 */
function withRight(left: readonly Span[], right: readonly Span[], width: number): Span[] {
	const rightWidth = widthOf(right);
	const room = (line: readonly Span[]): Span[] => [text(" ".repeat(Math.max(SIDE_GAP, width - widthOf(line) - rightWidth)))];
	if (widthOf(left) + SIDE_GAP + rightWidth <= width) {
		return [...left, ...room(left), ...right];
	}
	const allowed = width - rightWidth - SIDE_GAP;
	if (allowed >= NAME_COLUMNS) {
		const clipped = clipSpans(left, allowed);
		return [...clipped, ...room(clipped), ...right];
	}
	return clipSpans(left, width);
}

/** The now-line of a run in `room` columns, the padding of the panel included. */
const nowLineOf = (run: PanelRun, room: number, now: number): Span[] => [
	text(PAD),
	...pack(nowItems(run, now), room - PAD.length),
];

/** The phase graph of a run on its own line, the padding of the panel included. */
const graphLineOf = (run: PanelRun, width: number): Span[] =>
	clipSpans([text(PAD), ...graphLine(run.phases, width - PAD.length)], width);

/** What ends the last line of a single run: `/workflow`, with the cost from `COST_COLUMNS`. */
function sideOf(run: PanelRun, width: number): Span[] {
	return width >= COST_COLUMNS ? [muted(costText(run.summary.run)), dim(SEPARATOR), dim(HINT)] : [dim(HINT)];
}

/** The totals of a single run: its commands, its tokens, and its cost. */
function totalsOf(run: PanelRun): Span[] {
	const view = run.summary.run;
	const commands = run.phases.reduce(
		(sum: { done: number; total: number }, phase) => ({
			done: sum.done + phase.commands.done,
			total: sum.total + phase.commands.total,
		}),
		{ done: 0, total: 0 },
	);
	return [
		text(PAD),
		...joinSpans(
			[
				commands.total > 0 ? [muted(`commands ${commands.done}/${commands.total}`)] : [],
				[muted(usageText(view.usage.input, view.usage.output))],
				[muted(costText(view))],
			],
			dim(SEPARATOR),
		),
	];
}

/** The single-run form: four lines from `WIDE_COLUMNS`, three from `GRAPH_COLUMNS`, two below that. */
function singleLines(run: PanelRun, size: PanelSize): Span[][] {
	const graphShown = size.width >= GRAPH_COLUMNS;
	const lines: Span[][] = [headerLine(run, size.width, { block: false, graphShown })];
	if (graphShown && run.phases.length > 0) {
		lines.push(graphLineOf(run, size.width));
	}
	if (graphShown && size.width >= WIDE_COLUMNS) {
		lines.push(nowLineOf(run, size.width, size.now), withRight(totalsOf(run), [dim(HINT)], size.width));
		return lines;
	}
	// The last line shares its end with `/workflow`, so the now-line is packed into what is left of it.
	const side = sideOf(run, size.width);
	lines.push(withRight(nowLineOf(run, size.width - widthOf(side) - SIDE_GAP, size.now), side, size.width));
	return lines;
}

/** The block of one run among several: a header, the graph, and its own now-line in place of the totals. */
function blockLines(run: PanelRun, size: PanelSize): Span[][] {
	const graphShown = size.width >= GRAPH_COLUMNS;
	const lines: Span[][] = [headerLine(run, size.width, { block: true, graphShown })];
	if (graphShown && run.phases.length > 0) {
		lines.push(graphLineOf(run, size.width));
	}
	lines.push(nowLineOf(run, size.width, size.now));
	return lines;
}

/** The first line of a panel that leaves runs out: how many, and where every run is listed. */
const moreLine = (count: number): Span[] => [
	text(PAD),
	muted(`+${count} more run${count === 1 ? "" : "s"}`),
	dim(SEPARATOR),
	dim(HINT),
];

/** The line that closes the panel of several runs: how many are going, and what every active run used together. */
function totalsLine(runs: readonly PanelRun[], width: number): Span[] {
	const running = runs.filter((run) => run.summary.run.status === "running").length;
	const paused = runs.filter((run) => run.summary.run.status === "paused").length;
	const sum = (pick: (usage: RunView["usage"]) => number): number =>
		runs.reduce((total, run) => total + pick(run.summary.run.usage), 0);
	return withRight(
		joinSpans(
			[
				[text(PAD), muted(`${running} running`)],
				paused > 0 ? [muted(`${paused} paused`)] : [],
				width >= COST_COLUMNS
					? [
							muted(
								usageText(
									sum((usage) => usage.input),
									sum((usage) => usage.output),
								),
							),
						]
					: [],
				[muted(formatUsd(sum((usage) => usage.costUsd)))],
			],
			dim(SEPARATOR),
		),
		[dim(HINT)],
		width,
	);
}

/**
 * The lines of the panel for the active runs, in the order they started.
 *
 * One run has the single-run form. Several have a block each, and one totals line closes the panel.
 * The panel takes at most a third of the rows, at least 10 lines and at most 25, and never cuts a
 * block: the runs that do not fit are left out whole, the runs that wait for the user first and
 * then the most recently active ones, and the first line then says how many they are.
 */
export function layoutPanel(runs: readonly PanelRun[], size: PanelSize): PanelLayout {
	if (runs.length === 0) {
		return { lines: [], omitted: [] };
	}
	// One run always fits, and has the single-run form.
	if (runs.length === 1) {
		return { lines: singleLines(runs[0], size), omitted: [] };
	}
	const blockHeight = size.width >= GRAPH_COLUMNS ? 3 : 2;
	const { shown, omitted } = keep(runs, blockHeight, heightBound(size.rows));
	const lines: Span[][] = [];
	if (omitted.length > 0) {
		lines.push(moreLine(omitted.length));
	}
	for (const run of shown) {
		lines.push(...blockLines(run, size));
	}
	lines.push(totalsLine(runs, size.width));
	return { lines, omitted };
}

/**
 * What the panel reads when it renders. Its owner hands out the same array until something changes
 * and a new one for every change. The elapsed time of a run is part of its view: the time alone
 * moves the durations of the steps, so the owner makes the views again with the current time on
 * every tick of the clock, or the time in the headers stands still.
 */
export interface LivePanelSource {
	/** The active runs, in the order they started, each with the views of its phases, steps, logs, questions, and holes. */
	runs(): readonly PanelRun[];
	/** The current time in epoch ms. */
	now(): number;
	/** The rows of the terminal. */
	rows(): number;
}

/** A frame the panel painted, kept until one of the things it was painted from changes. */
interface Frame {
	width: number;
	rows: number;
	runs: readonly PanelRun[];
	second: number;
	lines: string[];
}

/**
 * The live panel as pi mounts it above the editor. It lays its lines out for the width, the rows,
 * the runs, and the second it is asked in, paints them with the theme, and takes no key. It reads
 * no clock and keeps no timer: whoever owns the runs asks for a new frame.
 */
export class LivePanel implements Component {
	private readonly painter: Painter;
	private readonly source: LivePanelSource;
	private frame: Frame | undefined;

	constructor(painter: Painter, source: LivePanelSource) {
		this.painter = painter;
		this.source = source;
	}

	/** The lines to draw, the same array while the width, the rows, the runs, and the second are the same. */
	render(width: number): readonly string[] {
		const runs = this.source.runs();
		const now = this.source.now();
		const rows = this.source.rows();
		const second = Math.floor(now / 1000);
		const frame = this.frame;
		if (frame !== undefined && frame.width === width && frame.rows === rows && frame.runs === runs && frame.second === second) {
			return frame.lines;
		}
		const { lines } = layoutPanel(runs, { width, rows, now });
		// The layout keeps every line inside the width; this is the last call of every renderer.
		const painted = lines.map((line) => truncateToWidth(paintSpans(line, this.painter), Math.max(1, width), "…"));
		this.frame = { width, rows, runs, second, lines: painted };
		return painted;
	}

	/** Drops what was painted, as a theme change asks for. */
	invalidate(): void {
		this.frame = undefined;
	}
}

/**
 * The factory for `ctx.ui.setWidget("pi-subflow", …)`. It reads the rows from the terminal of pi
 * and paints with the theme pi hands in, so the panel is measured again on a resize or a theme change.
 */
export function livePanelFactory(source: LivePanelSource): (tui: TUI, theme: Theme) => Component {
	return (tui, theme) => new LivePanel(theme, { runs: source.runs, now: source.now, rows: () => tui.terminal.rows });
}
