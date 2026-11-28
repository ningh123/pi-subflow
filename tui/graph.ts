/**
 * The phase graph in its two forms. `graphLine` is the one line that
 * never wraps: it gives up the ends of long names, then folds runs of finished or pending phases,
 * and keeps only the glyphs last. `graphRows` is the vertical form of the confirmation dialog and
 * the monitor detail. Both return spans, so a caller measures them as they are and paints them
 * with the theme.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import { cleanLine, clip, clipSpans, joinSpans, type Span, span, spanText, type Token } from "./format.ts";
import type { PhaseStatus, PhaseView } from "./view.ts";

/** The glyph of a phase by its state. A cached phase is a done one to the eye. */
const PHASE_GLYPH: Record<PhaseStatus, string> = { pending: "○", active: "◉", done: "✓", failed: "✗", cached: "✓" };

/** The token of that glyph. The name of a pending, active, failed, or cached phase takes it too. */
const PHASE_TOKEN: Record<PhaseStatus, Token> = {
	pending: "dim",
	active: "accent",
	done: "success",
	failed: "error",
	cached: "muted",
};

/** The name columns of the one-line ladder, tried in turn before the runs are folded and again after. */
const NAME_COLUMNS: readonly number[] = [Number.POSITIVE_INFINITY, 16, 10, 8];

/** A name is never clipped below this many columns while its counts could be dropped instead. */
const NAME_FLOOR = 12;

/** What a phase folds into: the finished phases (`done` or `cached`), the pending ones, or nothing. */
type Fold = "finished" | "pending" | "single";

/** One node of the one-line graph: a phase, or a run of phases folded into one glyph and a count. */
interface Node {
	glyph: string;
	token: Token;
	fold: Fold;
	name: string;
	count: number;
	/** Some phase of the node has a back-edge. */
	back: boolean;
}

/** The phases as nodes: one each, or with every run of finished phases and of pending phases folded. */
function nodesOf(phases: readonly PhaseView[], fold: boolean): Node[] {
	const nodes: Node[] = [];
	for (const phase of phases) {
		const kind: Fold =
			phase.state === "done" || phase.state === "cached" ? "finished" : phase.state === "pending" ? "pending" : "single";
		const back = phase.successors.some((target) => target <= phase.index);
		const last = nodes.at(-1);
		if (fold && kind !== "single" && last?.fold === kind) {
			last.count += 1;
			last.back ||= back;
			if (phase.state === "done") {
				last.token = "success";
			}
			continue;
		}
		nodes.push({
			glyph: PHASE_GLYPH[phase.state],
			token: PHASE_TOKEN[phase.state],
			fold: kind,
			name: cleanLine(phase.name),
			count: 1,
			back,
		});
	}
	return nodes;
}

/** One node: its glyph (and its count when it is a run), its name, and the mark of a back-edge. */
function nodeSpans(node: Node, nameColumns: number, detail: boolean): Span[] {
	const spans = [span(node.token, node.count > 1 ? `${node.glyph}${node.count}` : node.glyph)];
	if (node.count === 1) {
		// A done name steps back in a compact line and reads like any other in a detail view.
		const nameToken: Token = node.token === "success" ? (detail ? "text" : "muted") : node.token;
		spans.push(span("text", " "), span(nameToken, clip(node.name, nameColumns)));
	}
	if (node.back) {
		spans.push(span("muted", " ↺"));
	}
	return spans;
}

/** The nodes on one line, joined by an arrow in `dim`. */
function lineOf(nodes: readonly Node[], nameColumns: number, detail: boolean): Span[] {
	const line: Span[] = [];
	for (const node of nodes) {
		if (line.length > 0) {
			line.push(span("dim", " → "));
		}
		line.push(...nodeSpans(node, nameColumns, detail));
	}
	return line;
}

/** The counts of one phase: asks, commands, failures, and rounds; totals only in a planned graph. */
function countsOf(phase: PhaseView, planned: boolean): Span[] {
	const fact = (text: string): Span[] => [span("muted", text)];
	return joinSpans(
		[
			phase.asks.total > 0 ? fact(planned ? `asks ${phase.asks.total}` : `asks ${phase.asks.done}/${phase.asks.total}`) : [],
			phase.commands.total > 0
				? fact(planned ? `commands ${phase.commands.total}` : `commands ${phase.commands.done}/${phase.commands.total}`)
				: [],
			!planned && phase.failed > 0 ? [span("error", `${phase.failed} failed`)] : [],
			!planned && phase.rounds > 1 ? fact(`${phase.rounds} rounds`) : [],
		],
		span("dim", " · "),
	);
}

/**
 * The phases on one line, at most `width` columns, never wrapped. The first of these that fits
 * wins: the full names; the names clipped to 16, 10, and 8 columns; the runs folded (`✓3`, `○2`)
 * with the full names, then clipped to 16, 10, and 8; and last one glyph per phase and no arrows.
 * Even the strip can be wider than the width, with thirty phases below 16 columns; it is clipped
 * then, so a caller can never draw past the edge. A detail view draws the name of a done phase in
 * `text` instead of `muted`.
 */
export function graphLine(phases: readonly PhaseView[], width: number, options: { detail?: boolean } = {}): Span[] {
	const detail = options.detail === true;
	for (const fold of [false, true]) {
		const nodes = nodesOf(phases, fold);
		for (const nameColumns of NAME_COLUMNS) {
			const line = lineOf(nodes, nameColumns, detail);
			if (visibleWidth(spanText(line)) <= width) {
				return line;
			}
		}
	}
	return clipSpans(
		phases.map((phase) => span(PHASE_TOKEN[phase.state], PHASE_GLYPH[phase.state])),
		width,
	);
}

/**
 * The vertical form of the graph: one row per phase in index order, a rail, the glyph, the name,
 * and the counts, and below a phase an annotation row for every edge that does not lead to the next
 * row. A planned graph shows totals only. The name column is as wide as the widest name, capped so
 * the counts fit; the counts are dropped before a name is clipped below 12 columns.
 */
export function graphRows(phases: readonly PhaseView[], width: number, options: { planned?: boolean } = {}): Span[][] {
	const planned = options.planned === true;
	const names = phases.map((phase) => cleanLine(phase.name));
	const counts = phases.map((phase) => countsOf(phase, planned));
	const widestName = Math.max(0, ...names.map((name) => visibleWidth(name)));
	const widestCounts = Math.max(0, ...counts.map((parts) => visibleWidth(spanText(parts))));
	// The rail with its space, the glyph, and the space after it take four columns.
	const available = width - 4;
	const besideCounts = available - 2 - widestCounts;
	const showCounts = besideCounts >= Math.min(widestName, NAME_FLOOR);
	const nameColumns = Math.max(0, Math.min(widestName, showCounts ? besideCounts : available));
	return phases.flatMap((phase, index) => {
		const name = clip(names[index], nameColumns);
		const rail = phases.length === 1 ? "─" : index === 0 ? "┌" : index === phases.length - 1 ? "└" : "├";
		// The name column is padded only where the counts follow it, so a row never ends in blank columns.
		const counted = showCounts && counts[index].length > 0;
		const padding = counted ? " ".repeat(nameColumns - visibleWidth(name)) : "";
		const row: Span[] = [
			span("borderMuted", `${rail} `),
			span(PHASE_TOKEN[phase.state], PHASE_GLYPH[phase.state]),
			span("text", " "),
			span(PHASE_TOKEN[phase.state] === "success" ? "text" : PHASE_TOKEN[phase.state], name + padding),
		];
		if (counted) {
			row.push(span("text", "  "), ...counts[index]);
		}
		const rows = [clipSpans(row, width)];
		for (const target of phase.successors) {
			if (target === index + 1 || phases[target] === undefined) {
				continue;
			}
			const back = target <= index;
			rows.push(
				clipSpans([span("borderMuted", "│ "), span(back ? "muted" : "dim", `${back ? "↺" : "→"} ${names[target]}`)], width),
			);
		}
		return rows;
	});
}
