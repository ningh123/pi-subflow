/**
 * The cards of the chat transcript: what `pi.appendEntry("pi-subflow-card",
 * data)` puts where it happened, and what a command prints through `pi-subflow-output`.
 *
 * The lines are made by pure functions of the `CardData` of `notify.ts`, for a width in columns, so
 * a test needs no pi. `CardView` lays them out for the width of a frame, wraps what runs over, and
 * paints them with a painter; `registerCardRenderers` is what the engine calls to hand both entry
 * types to pi. A card never enters the context of the model, is never pinned to the bottom of the
 * screen, and stays after the live panel is gone. An answered question and a filled hole leave their
 * card as it is: a card records the moment it was appended and never follows the run.
 *
 * A line of a card is either one line, cut at the width, or a paragraph whose text may run on, with
 * the lines under the first indented as far as its own text starts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { replaceControlCharacters, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { CARD_ENTRY_TYPE, type CardData, OUTPUT_ENTRY_TYPE } from "../notify.ts";
import { painterOf } from "./confirm.ts";
import {
	cleanLine,
	clip,
	clipSpans,
	formatDuration,
	formatUsd,
	joinSpans,
	type Painter,
	paintSpans,
	type Span,
	span,
	spanText,
} from "./format.ts";
import { graphLine } from "./graph.ts";
import { flattenItem } from "./item-text.ts";
import { callRow, statusGlyph, tail } from "./tool-rows.ts";
import type { PhaseView } from "./view.ts";

/** A line of a card that is one line, cut at the width. */
export interface CardLine {
	/** What the line holds before its text, and all of it when `text` is left out. */
	readonly spans: readonly Span[];
	/** The text that may run on over the lines under it, which are indented as far as it starts. */
	readonly text?: Span;
	/** What follows the text on its last line: where the key that expands a card is named. */
	readonly tail?: readonly Span[];
}

/** How a card is drawn. */
export interface CardOptions {
	/** Columns. */
	width: number;
	/** Whether the user expanded the card. */
	expanded: boolean;
	/** The hint of the key that expands a card, as `ctrl+o to expand`; left out when it is empty. */
	expandHint?: string;
	/** The current time in epoch ms, for how long a question has waited; left out, the card does not say. */
	now?: number;
}

/** The binding that expands a card. */
const EXPAND_BINDING = "app.tools.expand";

/** The first character of a line a command printed that says how its check went, and the token that carries it. */
const TOKENS: Readonly<Record<string, Span["token"]>> = { "\u2717": "error", "!": "warning", "\u2713": "success" };

/** The column every card starts with, as the tool `Box` gives a tool row. */
const PAD = " ";

/** How far a line under the first of a card starts. */
const UNDER = "   ";

/** How far a line under a heading of the expanded card starts. */
const DEEP = "     ";

const plain = (text: string): Span => span("text", text);
const muted = (text: string): Span => span("muted", text);
const separator = (): Span => span("dim", " · ");

/** A word with its plural, as a count reads it. */
function count(word: string, amount: number): string {
	return `${amount} ${word}${amount === 1 ? "" : "s"}`;
}

/** One line of a card. */
function line(spans: readonly Span[]): CardLine {
	return { spans };
}

/** A paragraph of a card: `spans`, then `text`, which may run on. */
function paragraph(spans: readonly Span[], text: Span): CardLine {
	return { spans, text };
}

/** What a card shows, and what only the expanded card adds. */
interface Gathered {
	shown: CardLine[];
	more: CardLine[];
}

/** The lines of a card: what it shows, then what the expanded card adds. Collapsed, the last line shown ends with the key that expands it. */
function finish({ shown, more }: Gathered, options: CardOptions): CardLine[] {
	const hint = options.expandHint ?? "";
	const last = shown.at(-1);
	if (options.expanded) {
		return [...shown, ...more];
	}
	if (more.length === 0 || hint === "" || last === undefined) {
		return shown;
	}
	const mark = span("dim", ` (${hint})`);
	const marked: CardLine = "text" in last ? { ...last, tail: [...(last.tail ?? []), mark] } : { spans: [...last.spans, mark] };
	return [...shown.slice(0, -1), marked];
}

/** The card of a run that started without a tool row: one line. A delegation counts tasks where a workflow counts phases. */
function startedLines(data: Extract<CardData, { kind: "started" }>): CardLine[] {
	return [
		line(
			joinSpans(
				[
					[plain(PAD), span("accent", "◉"), plain(" "), plain(data.delegation ? "Delegation started" : "Workflow started")],
					[plain(cleanLine(data.name))],
					[muted(data.delegation ? count("task", data.phases) : count("phase", data.phases))],
					[muted(count("ask", data.asks))],
				],
				separator(),
			),
		),
	];
}

/**
 * The phases of a settled card as the one-line graph reads them: the glyph of the state each ended
 * in, and ` ↺` after a phase that leads back, as the graph of the run draws it.
 */
function graphOf(
	phases: ReadonlyArray<{ index: number; name: string; state: PhaseView["state"]; successors: readonly number[] }>,
	width: number,
): Span[] {
	return graphLine(
		phases.map((phase) => ({
			...phase,
			asks: { done: 0, total: 0 },
			commands: { done: 0, total: 0 },
			failed: 0,
			rounds: 0,
			successors: [...phase.successors],
		})),
		width,
	);
}

/** The card of a run that settled: completed, errored, or stopped. */
function settledLines(data: Extract<CardData, { kind: "settled" }>, options: CardOptions): CardLine[] {
	const what = data.delegation ? "Delegation" : "Workflow";
	const head: Span[] = [plain(PAD), statusGlyph(data.status, data.stopReason), plain(" ")];
	const name = plain(cleanLine(data.name));
	const error = data.error;
	if (data.status !== "completed") {
		const facts: Span[][] = [[...head, plain(`${what} ${data.status}`)], [name]];
		if (data.status === "stopped") {
			// Why it stopped: the reason the record names, else the name of the error that ended it. That
			// name is the script's own when the script threw the error, so it is cleaned like the rest.
			facts.push(
				[muted(cleanLine(data.stopReason ?? error?.name ?? "no reason given"))],
				[muted(formatDuration(data.elapsedMs))],
				[muted(`asks ${data.asksDone}/${data.asksTotal}`)],
			);
		} else if (error !== undefined) {
			const why = cleanLine(error.name);
			facts.push([span("error", error.location === undefined ? why : `${why} at ${error.location}`)]);
		}
		const shown: CardLine[] = [line(joinSpans(facts, separator()))];
		if (error !== undefined) {
			shown.push(paragraph([plain(UNDER)], span(data.status === "errored" ? "error" : "text", cleanLine(error.message))));
		}
		return finish({ shown, more: [] }, options);
	}
	const shown: CardLine[] = [
		line(
			joinSpans(
				[
					[...head, plain(`${what} completed`)],
					[name],
					[muted(formatDuration(data.elapsedMs))],
					[muted(count("ask", data.asksDone))],
					[muted(formatUsd(data.costUsd))],
				],
				separator(),
			),
		),
	];
	if (data.reported > 0 || data.artifactCount > 0 || data.primaryArtifact !== undefined) {
		shown.push(
			line(
				joinSpans(
					[
						[plain(UNDER), muted(data.reported === 1 ? "1 reported" : `${data.reported} reported`)],
						[muted(data.artifactCount === 1 ? "1 artifact" : `${data.artifactCount} artifacts`)],
						...(data.primaryArtifact === undefined ? [] : [[plain(cleanLine(data.primaryArtifact))]]),
					],
					separator(),
				),
			),
		);
	}
	const columns = Math.max(1, options.width - UNDER.length);
	const more: CardLine[] = [];
	if (data.phases.length > 0) {
		more.push(
			line(
				data.delegation
					? [plain(UNDER), muted(count("task", data.phases.length))]
					: [plain(UNDER), ...graphOf(data.phases, columns)],
			),
		);
	}
	if (data.reports.length > 0) {
		more.push(line([plain(UNDER), muted("last reports")]));
		for (const report of data.reports) {
			more.push(
				paragraph(
					[
						plain(DEEP),
						...(report.tag === undefined ? [] : [span("accent", `[${cleanLine(report.tag)}]`), plain(" ")]),
						muted(`${cleanLine(report.phase)} `),
					],
					plain(cleanLine(flattenItem(report.item))),
				),
			);
		}
	}
	if (data.artifacts.length > 0) {
		const listed = data.artifacts.map((artifact): Span[] => [
			plain(cleanLine(artifact.title)),
			...(artifact.primary ? [plain(" "), muted("(primary)")] : []),
			plain(" "),
			muted(`(${artifact.kind})`),
		]);
		more.push(line([plain(UNDER), muted("artifacts "), ...joinSpans(listed, separator())]));
	}
	if (data.returnValueText !== undefined || data.returnValue !== undefined) {
		const value = data.returnValueText ?? JSON.stringify(data.returnValue) ?? String(data.returnValue);
		more.push(paragraph([plain(UNDER), muted("return ")], plain(value)));
	}
	return finish({ shown, more }, options);
}

/** The card of a question a subagent asks. Expanded, it adds the evidence, how long it has waited, and the call that answers it. */
function questionLines(data: Extract<CardData, { kind: "question" }>, options: CardOptions): CardLine[] {
	const first = joinSpans(
		[[plain(PAD), span("warning", "?"), plain(" "), plain(`${cleanLine(data.agent)} asks`)], [plain(cleanLine(data.name))]],
		separator(),
	);
	const more: CardLine[] = [];
	if (cleanLine(data.evidence) !== "") {
		more.push(paragraph([plain(UNDER), muted("evidence ")], plain(cleanLine(data.evidence))));
	}
	if (options.now !== undefined && options.now >= data.askedAt) {
		more.push(line([plain(UNDER), muted("waiting "), plain(formatDuration(options.now - data.askedAt))]));
	}
	more.push(
		line([
			plain(UNDER),
			muted("→ "),
			...callRow(
				"workflow_reply",
				{ action: "answer", run_id: data.runId, question_id: data.id, message: "your answer" },
				Math.max(1, options.width - UNDER.length - 2),
			),
		]),
	);
	return finish({ shown: [line(first), paragraph([plain(UNDER)], plain(cleanLine(data.question)))], more }, options);
}

/** The card of a hole that waits for its fill. Expanded, it adds the bindings of the hole and the draft with its line. */
function holeLines(data: Extract<CardData, { kind: "hole" }>, options: CardOptions): CardLine[] {
	const columns = Math.max(1, options.width - UNDER.length);
	const first = joinSpans(
		[[plain(PAD), span("warning", "+"), plain(" "), plain(`hole ${cleanLine(data.holeName)}`)], [plain(cleanLine(data.name))]],
		separator(),
	);
	const more: CardLine[] = [];
	if (data.bindings.length > 0) {
		more.push(
			line([
				plain(UNDER),
				muted("bindings "),
				plain(data.bindings.map((binding) => `${cleanLine(binding.name)}: ${cleanLine(binding.type)}`).join(" · ")),
			]),
		);
	}
	// The tail of the path is kept, so that the line of the hole stays in the card however long the path is.
	const place = `:${data.line}`;
	more.push(
		line([
			plain(UNDER),
			muted("script "),
			muted(`${tail(cleanLine(data.scriptPath), Math.max(1, columns - "script ".length - place.length))}${place}`),
		]),
	);
	return finish(
		{
			shown: [
				line(first),
				paragraph([plain(UNDER)], plain(cleanLine(data.type))),
				paragraph([plain(UNDER)], plain(cleanLine(data.prompt))),
			],
			more,
		},
		options,
	);
}

/**
 * The lines of a card by its kind, for a width in columns: what it shows, and what the expanded
 * card adds. Collapsed, the last line ends with the hint of the key that expands it. One line is
 * cut at the width; a paragraph runs on over indented lines, which `CardView` lays out.
 */
export function cardLines(data: CardData, options: CardOptions): CardLine[] {
	switch (data.kind) {
		case "started":
			return startedLines(data);
		case "settled":
			return settledLines(data, options);
		case "question":
			return questionLines(data, options);
		default:
			return holeLines(data, options);
	}
}

/**
 * The lines a command printed, as it produced them: a failing line in `error`, and a warning and a
 * check that passed by their glyph, in `warning` and in `success`. A line runs on rather than being
 * cut, so nothing a command says is lost.
 */
export function outputLines(lines: readonly string[]): CardLine[] {
	return lines.map((text) => {
		// As the command wrote it: only what a terminal would act on goes, so the columns a command aligned stay aligned.
		const cleaned = replaceControlCharacters(stripTerminalSequences(text)).trimEnd();
		const token = TOKENS[cleaned.charAt(0)];
		if (token === undefined) {
			return paragraph([], plain(cleaned));
		}
		// A failing line is an error message, so all of it is in error; a warning and a check that passed are drawn by their glyph.
		const rest = cleaned.slice(1);
		return paragraph([span(token, cleaned.charAt(0))], token === "error" ? span("error", rest) : plain(rest));
	});
}

/**
 * A card as pi shows a component: laid out for the width of each frame and painted with a painter.
 * A line that is one line is cut at the width; a paragraph wraps, and what follows it comes after
 * its last line. Nothing is kept between frames.
 */
export class CardView implements Component {
	private readonly card: (width: number) => readonly CardLine[];
	private readonly painter: Painter;

	constructor(card: (width: number) => readonly CardLine[], painter: Painter) {
		this.card = card;
		this.painter = painter;
	}

	render(width: number): readonly string[] {
		const columns = Math.max(1, width);
		const lines: string[] = [];
		for (const item of this.card(columns)) {
			if (item.text === undefined) {
				lines.push(paintSpans(clipSpans(item.spans, columns), this.painter));
				continue;
			}
			const before = visibleWidth(spanText(item.spans));
			const limit = Math.max(1, columns - before);
			// No line ends with the space a break left behind.
			const parts = wrapTextWithAnsi(paintSpans([item.text], this.painter), limit).map((part) => clip(part.trimEnd(), limit));
			const tailSpans =
				item.tail === undefined ? [] : clipSpans(item.tail, Math.max(1, limit - visibleWidth(parts.at(-1) ?? "")));
			const after = paintSpans(tailSpans, this.painter);
			const lead = paintSpans(item.spans, this.painter);
			const pad = " ".repeat(before);
			if (parts.length === 0) {
				lines.push(clip(`${lead}${after}`, columns));
				continue;
			}
			lines.push(clip(`${lead}${parts[0] ?? ""}${parts.length === 1 ? after : ""}`, columns));
			for (const [index, part] of parts.slice(1).entries()) {
				lines.push(index === parts.length - 2 ? clip(`${pad}${part}${after}`, columns) : clip(`${pad}${part}`, columns));
			}
		}
		return lines;
	}

	invalidate(): void {
		// Nothing is kept between frames, so there is nothing to drop.
	}
}

/**
 * Hands pi the renderers of the two entry types of this package: `pi-subflow-card`, drawn from its
 * `CardData`, and `pi-subflow-output`, the lines a command printed. The engine calls it once.
 */
export function registerCardRenderers(pi: Pick<ExtensionAPI, "registerEntryRenderer">): void {
	pi.registerEntryRenderer<CardData>(CARD_ENTRY_TYPE, (entry, options, theme) => {
		const data = entry.data;
		if (data === undefined || typeof data !== "object") {
			return undefined;
		}
		const key = stripTerminalSequences(options.keyText(EXPAND_BINDING)).trim();
		return new CardView(
			(width) =>
				cardLines(data, { width, expanded: options.expanded, expandHint: key === "" ? "" : `${key} to expand`, now: Date.now() }),
			painterOf(theme),
		);
	});
	pi.registerEntryRenderer<{ lines?: readonly string[] }>(
		OUTPUT_ENTRY_TYPE,
		(entry, _options, theme) => new CardView(() => outputLines(entry.data?.lines ?? []), painterOf(theme)),
	);
}
