/**
 * The live panel above the editor: what runs now, how far it is, what
 * waits, and what it costs, for every active run of the workspace.
 *
 * `layoutPanel` is pure. It takes the views of the runs, the size of the terminal, the time, and the
 * form the panel is in, and returns plain lines, so everything it decides is tested without a TUI.
 * `LivePanel` only paints those lines with the theme: it takes no key, reads no clock, and starts no
 * timer. The engine reads the state of the key that folds and expands the panel and names that key in
 * the size it hands in, and it asks for a frame of the pulse while a step works; the glyph of a live
 * step breathes through `PULSE` as those frames pass, and the line a run is named on opens with a
 * word, not a glyph, so nothing else of the panel moves.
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

/** The size of the terminal, the moment a layout is made for, and the form the panel is in. */
export interface PanelSize {
	/** Columns. */
	width: number;
	/** Rows. */
	rows: number;
	/** Epoch ms. */
	now: number;
	/** Whether the user expanded the panel: the one run shows every live item on a line of its own. Off when left out. */
	expanded?: boolean;
	/** The frame of the pulse of a live glyph; `0` when left out, which draws the full dot. */
	pulse?: number;
	/**
	 * The key that folds the panel, as the keymap of pi names it, such as `ctrl+o`; the key pi ships when
	 * left out. A layout never reads the keymap itself, so the same size lays out the same lines.
	 */
	key?: string;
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
/** From this many columns the key that folds the panel is named beside `/workflow`, where the form asks for it. */
const KEY_COLUMNS = 80;
/** The panel takes a third of the rows of the terminal, and never fewer or more lines than this. */
const HEIGHT_SHARE = 3;
const MINIMUM_HEIGHT = 10;
const MAXIMUM_HEIGHT = 25;
/** One column of left padding, as in the dialogs of pi. */
const PAD = " ";
/** Three spaces between the items of a now-line, and two between a line and what is right-aligned on it. */
const ITEM_GAP = 3;
const SIDE_GAP = 2;
/** The word a header opens with: the kind of run, in the token of a tool action, as a tool row writes it. */
const WORKFLOW_LABEL = "Workflow";
const DELEGATION_LABEL = "Delegation";
/** A run name keeps at least this many columns in a header, and clips its end. */
const NAME_COLUMNS = 8;
/** The columns a step line keeps for its glyph and a name of its own before its metrics may take the rest. */
const STEP_HEAD_COLUMNS = 1 + 1 + NAME_COLUMNS;
/** The longest log line the now-line shows. */
const LOG_COLUMNS = 100;
/** The newest log lines the expanded panel lists under the steps. */
const LOG_LINES = 3;
/** The glyphs a live step pulses through, a full dot and back: `◉ ◍ ◎ ◍`. */
const PULSE: readonly string[] = ["◉", "◍", "◎", "◍"];
/** How long one frame of that pulse lasts; the engine asks for a frame of the panel at this pace. */
export const PULSE_MS = 150;
const SEPARATOR = " · ";
const SEPARATOR_WIDTH = 3;
const HINT = "/workflow";
/** The key that folds and expands the panel when the keymap of pi names no other. */
export const DEFAULT_KEY = "ctrl+o";

/** What a run waits for: what the header says, and where the user answers. */
const WAITING: Record<Exclude<Waiting, "none">, { text: string; hint: string }> = {
	provider: { text: "waiting for provider", hint: "" },
	answer: { text: "waiting for your answer", hint: "reply in chat" },
	hole: { text: "waiting for hole fill", hint: "fill in chat" },
};

/**
 * The waiting state of a running run with its hint: where the user answers, or for the provider how
 * long until its next attempt (`retryIn` of the view; nothing when every attempt is due).
 */
function waitingOf(view: RunView): { text: string; hint: string } | undefined {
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
const space = (): Span => text(" ");

/** The width in columns of a line of spans. */
const widthOf = (spans: readonly Span[]): number => visibleWidth(spanText(spans));

/** The glyph of a live step in the pulse frame `pulse`: a full dot when the panel does not animate. */
function pulseGlyph(pulse: number): string {
	return PULSE[Math.abs(Math.trunc(pulse)) % PULSE.length] ?? "◉";
}

/**
 * The word a run's first line opens with: `Workflow` for a run of a script, and `Delegation` for one
 * that started from tasks with no script. It is a word and not a glyph, so the line that names a run
 * reads the same in every frame; what the run does now is spelled out in its segments.
 */
function runLabel(run: RunView): Span {
	return span("accent", run.source.kind === "delegate" ? DELEGATION_LABEL : WORKFLOW_LABEL);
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
 * The first line of a run: the word of its kind, its name in bold, and its segments, each added
 * while it fits.
 *
 * The name is clipped, never below `NAME_COLUMNS`, to make room for what leads: what the run waits
 * for and where to answer, the time it has been going, and `phases d/t` where there is no graph
 * line to show it. Everything else is added after it while it fits: `phases d/t`, `asks`,
 * `round N`, and in a block the usage and the cost. Where the leading segments do not fit beside the
 * shortest name, they are left out from the end, so the line never ends in a cut: first the hint of a
 * waiting state, then the word of the kind, which leaves the name where the glyph of a run used to
 * stand. A run without a name keeps the word, which is all it has. What a run waits for is never left
 * out: where it does not fit whole, it keeps what the rest of the line leaves, cut.
 */
function headerLine(run: PanelRun, width: number, form: { block: boolean; graphShown: boolean }): Span[] {
	const summary = run.summary;
	const view = summary.run;
	const label = runLabel(view);
	// The padding, the word of the kind, and the space between it and the name; the padding alone when
	// the word gives way.
	const labelled = PAD.length + widthOf([label]) + 1;
	const plain = PAD.length;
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
	// The name keeps its floor beside what leads, or the line gives something up: the hint of a waiting
	// state first, then the word of the kind. A run always shows its name and what it waits for.
	const keepsFloor = (lead: number, segments: readonly (readonly Span[])[]): boolean =>
		lead + NAME_COLUMNS + SEPARATOR_WIDTH + widthOf(joinSpans(segments, separator)) <= width;
	const sized =
		hint.length === 1 && keepsFloor(labelled, withHint)
			? withHint
			: keepsFloor(labelled, withoutHint)
				? withoutHint
				: hint.length === 1 && keepsFloor(plain, withHint)
					? withHint
					: withoutHint;
	const showLabel = view.name === "" || keepsFloor(labelled, withoutHint);
	const lead = showLabel ? labelled : plain;

	// The name is clipped to what is left of the line and never below eight columns. A cap wider than
	// the name leaves it whole.
	const cap = Math.max(NAME_COLUMNS, width - lead - SEPARATOR_WIDTH - widthOf(joinSpans(sized, separator)));
	const name: Span[] = view.name === "" ? [] : [span("text", clip(view.name, cap), true)];
	// The word and a name, the name one space after the word; a run without a name is the word alone.
	const start: Span[] =
		name.length === 0 ? [text(PAD), ...(showLabel ? [label] : [])] : [text(PAD), ...(showLabel ? [label, space()] : []), ...name];
	const line = (segments: readonly (readonly Span[])[]): Span[] =>
		segments.length === 0 ? start : [...start, separator, ...joinSpans(segments, separator)];
	const kept: (readonly Span[])[] = [];
	// A segment with nothing to say (no round, no usage at this width) is empty, and gets no separator.
	for (const segment of [...sized, ...(form.graphShown ? [phases] : []), ...later]) {
		if (widthOf(line([...kept, segment])) > width) {
			// What a run waits for is not what gives way: beside the shortest name on a narrow line it keeps
			// what the line leaves, cut, so that a waiting run never reads as one that works.
			if (head.includes(segment)) {
				const room = width - widthOf(line(kept)) - SEPARATOR_WIDTH;
				if (room > 0) kept.push(clipSpans(segment, room));
			}
			break;
		}
		kept.push(segment);
	}
	return clipSpans(line(kept), width);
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
 * Whether the glyph of a live step moves: a step that works pulses, and one that is paused or waits
 * for the provider or for an answer does not.
 */
const stepPulses = (step: StepView): boolean =>
	step.state !== "paused" && step.state !== "waiting-provider" && step.state !== "waiting-answer";

/**
 * Whether any glyph of the panel moves between the seconds, so that its owner knows whether to ask
 * for a frame of the pulse: a step that works. The line that names a run holds a word and no glyph,
 * and a step that is paused or waits for the provider or for an answer moves nothing, so a run that
 * waits — and one between two steps — asks for no frame, however long it waits.
 */
export function pulses(runs: readonly PanelRun[]): boolean {
	return runs.some((run) => liveSteps(run).some(stepPulses));
}

/**
 * The glyph of a live step: `║` while a pause holds it, `…` while the provider sent it away, and the
 * frame of the pulse while it works, a still dot where nothing moves.
 */
function stepGlyph(step: StepView, pulse: number): Span {
	if (step.state === "paused") return span("accent", "║");
	if (step.state === "waiting-provider") return span("warning", "…");
	return span("accent", stepPulses(step) ? pulseGlyph(pulse) : "◉");
}

/**
 * One step of the now-line: the glyph and the name, the status of the step, and its elapsed time. A
 * step without a subagent is named by its kind, and one with no tool call running by its instructions.
 */
function stepItem(step: StepView, now: number, pulse: number, width: number): NowItem {
	return {
		text: stepLine(step, { now, pulse, width, tokens: false }),
		// What a packed now-line shows beside other steps: the same line without its metrics.
		short: stepLine(step, { now, pulse, width, tokens: false, metrics: false }),
		name: step.agent ?? step.kind,
	};
}

/** What a step says of what it does now: the tool call or command it runs, else why it waits. */
function stepStatus(step: StepView): Span[] {
	if (step.state === "waiting-provider") return [muted("waiting for provider")];
	if (step.state === "paused") return [span("accent", "paused")];
	if (step.writing !== undefined) {
		const kind = step.writing.kind === "thinking" ? "thinking" : "writing";
		return step.writing.tail === "" ? [muted(kind)] : [muted(`${kind} · ${step.writing.tail}`)];
	}
	const status = step.activity || step.label;
	return status === "" ? [] : [muted(status)];
}

/** The metrics of a step: its elapsed time from the first whole second on, and the tokens of its ask. */
function stepMetrics(step: StepView, now: number, tokens: boolean): Span[] {
	const parts: (readonly Span[])[] = [];
	const elapsed = step.startedAt === undefined ? 0 : (step.endedAt ?? now) - step.startedAt;
	if (elapsed >= 1000) parts.push([dim(formatDuration(elapsed))]);
	if (tokens && step.tokens !== undefined) parts.push([muted(usageText(step.tokens.input, step.tokens.output))]);
	return joinSpans(parts, dim(SEPARATOR));
}

/**
 * One line of a step: its glyph and name, then the status it is in—the command or tool call it runs,
 * and what a subagent writes once that is carried—taken as wide as the room allows, and then its
 * metrics. The status gives way first, and is clipped where the metrics begin; the name gives way only
 * where the metrics would leave it no room to be read, and then the metrics wait for a wider line.
 */
function stepLine(
	step: StepView,
	form: { now: number; pulse: number; width: number; tokens: boolean; metrics?: boolean },
): Span[] {
	const metrics = (form.metrics ?? true) ? stepMetrics(step, form.now, form.tokens) : [];
	// The metrics keep the name a glyph and a floor of columns: below that the line says who and what first.
	const kept = metrics.length > 0 && form.width - widthOf(metrics) - SEPARATOR_WIDTH >= STEP_HEAD_COLUMNS;
	const shown = kept ? metrics : [];
	const tail = shown.length === 0 ? 0 : widthOf(shown) + SEPARATOR_WIDTH;
	const room = Math.max(0, form.width - tail);
	const head: Span[] = [stepGlyph(step, form.pulse), space(), text(step.agent ?? step.kind)];
	const parts: (readonly Span[])[] = [];
	if (widthOf(head) <= room) {
		parts.push(head);
		// The status gives way first: it takes what the head leaves, cut where the metrics begin, and is
		// left out when the head takes it all.
		const statusRoom = room - widthOf(head) - SEPARATOR_WIDTH;
		const status = statusRoom > 0 ? clipSpans(stepStatus(step), statusRoom) : [];
		if (status.length > 0) parts.push(status);
	} else if (room > 0) {
		// The name alone does not fit beside the metrics: it is what gives way now, and keeps no status.
		parts.push(clipSpans(head, room));
	}
	if (shown.length > 0) parts.push(shown);
	return joinSpans(parts, dim(SEPARATOR));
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
function nowItems(run: PanelRun, now: number, pulse: number, width: number): NowItem[] {
	const items: NowItem[] = [
		...run.questions.map((question): NowItem => {
			const spans = [span("warning", "?"), text(" "), text(question.agent), muted(" asks: "), text(question.question)];
			return { text: spans, short: spans, name: question.agent };
		}),
		...run.holes.map((hole): NowItem => {
			const spans = [span("warning", "+"), text(" "), text(`hole ${hole.name}`), muted(": "), text(hole.prompt)];
			return { text: spans, short: spans, name: hole.name };
		}),
		...liveSteps(run).map((step) => stepItem(step, now, pulse, width)),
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
const nowLineOf = (run: PanelRun, room: number, now: number, pulse: number): Span[] => [
	text(PAD),
	...pack(nowItems(run, now, pulse, room - PAD.length), room - PAD.length),
];

/** The phase graph of a run on its own line, the padding of the panel included. */
const graphLineOf = (run: PanelRun, width: number): Span[] =>
	clipSpans([text(PAD), ...graphLine(run.phases, width - PAD.length)], width);

/** The key that folds the panel, as the size names it: the key pi ships when the size names none. */
const keyOf = (size: PanelSize): string => (size.key === undefined || size.key === "" ? DEFAULT_KEY : size.key);

/** What ends the last line of a single run: `/workflow`, the key that folds or expands the panel, and the cost where the totals line does not carry it. */
function sideOf(run: PanelRun, width: number, form: { expanded: boolean; cost: boolean; hint: boolean; key: string }): Span[] {
	const parts: Span[] = [];
	if (form.cost && width >= COST_COLUMNS) {
		parts.push(muted(costText(run.summary.run)), dim(SEPARATOR));
	}
	if (form.hint && width >= KEY_COLUMNS) {
		// The panel follows the one key of pi that expands what the user looks at, so it names that key;
		// the size carries it, so a layout never reads the keymap of the session.
		parts.push(dim(`${form.key} ${form.expanded ? "fold" : "expand"}`), dim(SEPARATOR));
	}
	parts.push(dim(HINT));
	return parts;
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

/** The single-run form: four lines from `WIDE_COLUMNS`, three from `GRAPH_COLUMNS`, two below that, and the expanded form when it is asked for. */
function singleLines(run: PanelRun, size: PanelSize): Span[][] {
	if (size.expanded === true) {
		return expandedLines(run, size);
	}
	const graphShown = size.width >= GRAPH_COLUMNS;
	const lines: Span[][] = [headerLine(run, size.width, { block: false, graphShown })];
	if (graphShown && run.phases.length > 0) {
		lines.push(graphLineOf(run, size.width));
	}
	if (graphShown && size.width >= WIDE_COLUMNS) {
		lines.push(
			nowLineOf(run, size.width, size.now, size.pulse ?? 0),
			withRight(
				totalsOf(run),
				sideOf(run, size.width, { expanded: false, cost: false, hint: true, key: keyOf(size) }),
				size.width,
			),
		);
		return lines;
	}
	// The last line shares its end with `/workflow`, so the now-line is packed into what is left of it.
	const side = sideOf(run, size.width, { expanded: false, cost: true, hint: false, key: keyOf(size) });
	lines.push(withRight(nowLineOf(run, size.width - widthOf(side) - SIDE_GAP, size.now, size.pulse ?? 0), side, size.width));
	return lines;
}

/**
 * The expanded form of one run: the header, the graph, one line per waiting question, hole, live
 * step, and queued step, the newest log lines, and the totals with the key that folds it. It takes
 * no more lines than the panel's bound, and the items that do not fit are counted on the line before
 * the totals.
 */
function expandedLines(run: PanelRun, size: PanelSize): Span[][] {
	const graphShown = size.width >= GRAPH_COLUMNS;
	const lines: Span[][] = [headerLine(run, size.width, { block: false, graphShown })];
	if (graphShown && run.phases.length > 0) {
		lines.push(graphLineOf(run, size.width));
	}
	const items = expandedItems(run, size);
	const room = Math.max(0, heightBound(size.rows) - lines.length - 1);
	let shown = items.slice(0, room);
	if (shown.length < items.length) {
		// The line that counts what is left takes the room of one item, so the count starts from what is kept.
		const kept = items.slice(0, Math.max(0, room - 1));
		shown = [...kept, [muted(`+${items.length - kept.length} more`)]];
	}
	for (const item of shown) {
		lines.push(clipSpans([text(PAD), ...item], size.width));
	}
	lines.push(
		withRight(totalsOf(run), sideOf(run, size.width, { expanded: true, cost: false, hint: true, key: keyOf(size) }), size.width),
	);
	return lines;
}

/**
 * The items of the expanded form, in the order the panel shows them: every waiting question and
 * hole, the steps that are live oldest first, the steps that wait for a slot, and the newest log
 * lines, oldest first.
 */
function expandedItems(run: PanelRun, size: PanelSize): Span[][] {
	const pulse = size.pulse ?? 0;
	const items: Span[][] = [];
	for (const question of run.questions) {
		items.push([span("warning", "?"), space(), text(question.agent), muted(" asks: "), text(question.question)]);
	}
	for (const hole of run.holes) {
		items.push([span("warning", "+"), space(), text(`hole ${hole.name}`), muted(": "), text(hole.prompt)]);
	}
	for (const step of liveSteps(run)) {
		items.push(stepLine(step, { now: size.now, pulse, width: size.width - PAD.length, tokens: true }));
	}
	for (const step of run.steps.filter((entry) => entry.state === "queued")) {
		items.push([
			span("muted", "○"),
			space(),
			text(step.agent ?? step.kind),
			dim(SEPARATOR),
			muted("queued"),
			...(step.label === "" ? [] : [dim(SEPARATOR), muted(step.label)]),
		]);
	}
	// The newest lines of the log, oldest first, under the steps that wrote them.
	for (const log of [...run.logs].sort((left, right) => left.at - right.at).slice(-LOG_LINES)) {
		items.push([dim("·"), space(), muted(log.message)]);
	}
	return items;
}

/** The block of one run among several: a header, the graph, and its own now-line in place of the totals. */
function blockLines(run: PanelRun, size: PanelSize): Span[][] {
	const graphShown = size.width >= GRAPH_COLUMNS;
	const lines: Span[][] = [headerLine(run, size.width, { block: true, graphShown })];
	if (graphShown && run.phases.length > 0) {
		lines.push(graphLineOf(run, size.width));
	}
	lines.push(nowLineOf(run, size.width, size.now, size.pulse ?? 0));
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
 * One run has the single-run form, folded or expanded as `size.expanded` says. Several have a block
 * each, and one totals line closes the panel: the expanded form is one run's, and the monitor is
 * where a block is opened. The panel takes at most a third of the rows, at least 10 lines and at
 * most 25, and never cuts a block: the runs that do not fit are left out whole, the runs that wait
 * for the user first and then the most recently active ones, and the first line then says how many
 * they are.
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
	/** Whether the user expanded the panel; nothing when the owner has no key that folds it. */
	expanded?(): boolean;
	/** The key that folds the panel, as the keymap of pi names it; the key pi ships when left out. */
	key?(): string;
}

/** A frame the panel painted, kept until one of the things it was painted from changes. */
interface Frame {
	width: number;
	rows: number;
	runs: readonly PanelRun[];
	now: number;
	expanded: boolean;
	key: string;
	lines: string[];
}

/**
 * The live panel as pi mounts it above the editor. It lays its lines out for the width, the rows,
 * the runs, the time, and the form it is in, paints them with the theme, and takes no key. It reads
 * no clock and keeps no timer: whoever owns the runs asks for a new frame, and the time the source
 * names is the frame it paints.
 */
export class LivePanel implements Component {
	private readonly painter: Painter;
	private readonly source: LivePanelSource;
	private frame: Frame | undefined;

	constructor(painter: Painter, source: LivePanelSource) {
		this.painter = painter;
		this.source = source;
	}

	/** The lines to draw, the same array while the width, the rows, the runs, the time, and the form are the same. */
	render(width: number): readonly string[] {
		const runs = this.source.runs();
		const now = this.source.now();
		const rows = this.source.rows();
		const expanded = this.source.expanded?.() ?? false;
		const key = this.source.key?.() ?? DEFAULT_KEY;
		const frame = this.frame;
		if (
			frame !== undefined &&
			frame.width === width &&
			frame.rows === rows &&
			frame.runs === runs &&
			frame.now === now &&
			frame.expanded === expanded &&
			frame.key === key
		) {
			return frame.lines;
		}
		const pulse = Math.floor(now / PULSE_MS);
		const { lines } = layoutPanel(runs, { width, rows, now, expanded, pulse, key });
		// The layout keeps every line inside the width; this is the last call of every renderer.
		const painted = lines.map((line) => truncateToWidth(paintSpans(line, this.painter), Math.max(1, width), "…"));
		this.frame = { width, rows, runs, now, expanded, key, lines: painted };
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
	return (tui, theme) =>
		new LivePanel(theme, {
			runs: source.runs,
			now: source.now,
			rows: () => tui.terminal.rows,
			...(source.expanded === undefined ? {} : { expanded: source.expanded }),
			...(source.key === undefined ? {} : { key: source.key }),
		});
}
