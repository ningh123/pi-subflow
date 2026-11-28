/**
 * How the extension writes things down: durations, token counts,
 * and money, the one-line cleaning of model-authored text, and clipping that never splits a wide
 * character.
 *
 * Nothing here knows a theme. A `Span` is plain text with the token it is drawn in, so a line can
 * be measured, clipped, and compared before `paintSpans` adds the escape codes.
 */

import { replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * The foreground tokens of pi's theme that the extension draws with. A
 * token is the only kind of color the extension names: never a raw one, never a branch on the
 * appearance of the theme.
 */
export type Token =
	| "accent"
	| "success"
	| "error"
	| "warning"
	| "text"
	| "muted"
	| "dim"
	| "toolTitle"
	| "toolOutput"
	| "border"
	| "borderMuted";

/** A run of plain text and the token it is drawn in. A span never holds an escape sequence. */
export interface Span {
	text: string;
	token: Token;
	bold?: boolean;
}

/** What `paintSpans` needs from a theme. pi's own `Theme` satisfies it. */
export interface Painter {
	fg: (token: Token, text: string) => string;
	bold: (text: string) => string;
}

/** The five Unicode characters that embed or override the direction of the text after them. */
const DIRECTION_OVERRIDES = /[\u202a-\u202e]/g;

/** Any run of whitespace: the space, the non-breaking and the ideographic space, and the line separators. */
const WHITESPACE = /\s+/g;

/** A span of `text` in `token`. */
export function span(token: Token, text: string, bold?: boolean): Span {
	return bold ? { text, token, bold: true } : { text, token };
}

/** The text of a line of spans, without its tokens. */
export function spanText(spans: readonly Span[]): string {
	return spans.map((piece) => piece.text).join("");
}

/**
 * Model-authored text as one line: escape sequences go, every other run of control characters
 * becomes one space, whitespace collapses, and the ends are trimmed. What is left can be measured
 * and clipped without a terminal acting on it.
 */
export function cleanLine(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text)).replace(DIRECTION_OVERRIDES, "").replace(WHITESPACE, " ").trim();
}

/**
 * Clips `text` to `width` columns and ends it with `…` when something was cut. A wide character is
 * never split, so a clipped text may end a column early. Plain text stays plain; styled text keeps
 * its codes.
 */
export function clip(text: string, width: number): string {
	if (visibleWidth(text) <= width) {
		return text;
	}
	if (width <= 0) {
		return "";
	}
	const cut = truncateToWidth(text, width, "…");
	// pi-tui closes the styles of its input before the ellipsis. Plain text has none, and the
	// resets would make the ellipsis drop out of the color of the span it belongs to.
	return text.includes("\x1b") ? cut : cut.replaceAll("\x1b[0m", "");
}

/**
 * Clips a line of spans to `width` columns: whole spans while they fit, then the start of the next
 * one. A line that was cut always ends with `…`, also where the cut falls exactly between two
 * spans: the last one then gives up its end to the mark.
 */
export function clipSpans(spans: readonly Span[], width: number): Span[] {
	const kept: Span[] = [];
	let left = width;
	let cut = false;
	for (const [index, piece] of spans.entries()) {
		const pieceWidth = visibleWidth(piece.text);
		if (pieceWidth > left) {
			const text = clip(piece.text, left);
			if (text !== "") {
				kept.push({ ...piece, text });
			}
			cut = spans.slice(index).some((rest) => rest.text !== "");
			break;
		}
		if (piece.text !== "") {
			kept.push(piece);
		}
		left -= pieceWidth;
	}
	const last = kept.at(-1);
	if (cut && last !== undefined && !last.text.endsWith("…")) {
		const shortened = clip(last.text, visibleWidth(last.text) - 1);
		kept[kept.length - 1] = { ...last, text: shortened === "" ? "…" : shortened };
	}
	return kept;
}

/** `parts` on one line, `separator` between two of them and nowhere else. Empty parts are skipped. */
export function joinSpans(parts: readonly (readonly Span[])[], separator: Span): Span[] {
	const joined: Span[] = [];
	for (const part of parts) {
		if (part.length === 0) {
			continue;
		}
		if (joined.length > 0) {
			joined.push(separator);
		}
		joined.push(...part);
	}
	return joined;
}

/** `text` right-aligned in a line of `width` columns: the spaces come first. */
export function alignRight(text: string, width: number): string {
	return " ".repeat(Math.max(0, width - visibleWidth(text))) + text;
}

/** The line of spans with the escape codes of the theme: the last step before a renderer sees it. */
export function paintSpans(spans: readonly Span[], painter: Painter): string {
	return spans
		.filter((piece) => piece.text !== "")
		.map((piece) => (piece.bold ? painter.bold(painter.fg(piece.token, piece.text)) : painter.fg(piece.token, piece.text)))
		.join("");
}

/**
 * A duration in whole seconds, with the shape of pi's tool timer: `4s`, `42s`, `3m 12s`, `1h 02m`.
 * A panel redrawn once a second cannot honor the tenth pi prints below a minute, and a dense panel
 * does not need the seconds beside an hour, so they are left out.
 */
export function formatDuration(ms: number): string {
	const seconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
	if (seconds < 60) {
		return `${seconds}s`;
	}
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
	}
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** A token count the way pi's footer prints it: `999`, `9.9k`, `123k`, `1.2M`. */
export function formatTokens(count: number): string {
	if (!Number.isFinite(count)) {
		return "0";
	}
	if (count < 1000) {
		return String(count);
	}
	if (count < 10_000) {
		return `${(count / 1000).toFixed(1)}k`;
	}
	if (count < 1_000_000) {
		return `${Math.round(count / 1000)}k`;
	}
	if (count < 10_000_000) {
		return `${(count / 1_000_000).toFixed(1)}M`;
	}
	return `${Math.round(count / 1_000_000)}M`;
}

/** An amount in dollars: `$0.42`, and a third decimal while the amount is above zero and below one cent. */
export function formatUsd(amount: number): string {
	const value = Number.isFinite(amount) ? amount : 0;
	if (value === 0) {
		return "$0.00";
	}
	// Decided on the rounded figure, so a sum that lands a hair under a cent never reads `$0.010`.
	return Number(value.toFixed(3)) >= 0.01 ? `$${value.toFixed(2)}` : `$${value.toFixed(3)}`;
}
