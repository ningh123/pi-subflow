/**
 * The rows of the five tools in the transcript: the call row and the
 * result row of `workflow`, `workflow_run`, `workflow_steer`, `workflow_reply`, and
 * `workflow_delegate`, one line each, and what the expanded `workflow` result adds.
 *
 * The lines are made by pure functions of what a tool was called with and of the `details` its
 * result carries, for a width in columns, so a test needs no pi. `renderCall` and `renderResult`
 * wrap them for pi: they paint with the theme pi hands in and lay the lines out again for the width
 * pi asks for. The host wraps both in its tool `Box`, which has one column of padding, so a line
 * adds none. A row records what happened when it happened: it never follows a run. The `details` a
 * row reads are the ones pi keeps with the session, which an older version of the extension wrote
 * with less: a row reads them as what may be absent, and a slot never throws on a frame.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import type { AgentDefinitionEntry } from "../subagent/agents.ts";
import { isInvalidAgentDefinition } from "../subagent/agents.ts";
import type { WorkflowToolDetails } from "../tools.ts";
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
} from "./format.ts";
import { graphLine } from "./graph.ts";
import type { PlanView, RunSnapshot, RunStatus, StopReason } from "./view.ts";

/** The five tools of this package. */
export type ToolName = "workflow" | "workflow_run" | "workflow_steer" | "workflow_reply" | "workflow_delegate";

/** The fields of a call, as a renderer of a row reads them. */
type Arguments = Record<string, unknown>;

/** A line of a result, and the lines the user sees when it is expanded. */
interface Part {
	first: Span[];
	more: Span[][];
}

/** What a result row is drawn with: the width, whether it is expanded, and what the details leave out. */
export interface ResultOptions {
	/** Columns, the padding of the host left out. */
	width: number;
	/** Whether the user expanded the result. */
	expanded: boolean;
	/** The arguments of the call, for what its details do not repeat: the agent a message went to, the tasks of a delegation. */
	args?: object;
	/** The hint of the key that expands a result, as `ctrl+o to expand`; left out when it is empty. */
	expandHint?: string;
	/** What the result says in its text blocks, for a result whose `details` say nothing: one pi turned away before the tool ran. */
	text?: string;
}

/** The binding that expands a tool result. */
const EXPAND_BINDING = "app.tools.expand";

/** The most columns one argument of a call row takes, so a second one still has room. */
const ARGUMENT_COLUMNS = 60;

/** The indent of every line under the first, beside the padding of the host. */
const INDENT = "  ";

/** The fields of each action that say what a call is about, the most telling first. A row shows the first two it finds. */
const IDENTIFYING: Readonly<Record<ToolName, Readonly<Record<string, readonly string[]>>>> = {
	workflow: {
		create: ["name", "script", "path", "saved"],
		amend: ["run_id", "script", "path"],
		save: ["name", "scope", "script", "script_path"],
		list_saved: [],
		eval: ["script", "path"],
	},
	workflow_run: {
		get: ["run_id"],
		list: [],
		wait: ["run_id", "timeout_ms"],
		stop: ["run_id"],
		pause: ["run_id", "agent"],
		resume: ["run_id"],
		discard: ["run_id"],
		transcript: ["run_id", "agent"],
	},
	workflow_steer: { "": ["agent", "message"] },
	workflow_reply: { answer: ["question_id"], fill_hole: ["hole_id"] },
	workflow_delegate: { run: ["tasks"], list: [], resume: ["run_id", "agent"] },
};

/** The fields a row names for an action it does not know, which only a call that skipped the schema gives. */
const ANY_ARGUMENTS: readonly string[] = [
	"name",
	"run_id",
	"question_id",
	"hole_id",
	"agent",
	"tasks",
	"path",
	"saved",
	"script",
];

const plain = (text: string): Span => span("text", text);
const muted = (text: string): Span => span("muted", text);
const separator = (): Span => span("dim", " · ");
const space = (): Span => plain(" ");

/** A word with its plural, as a count reads it. */
function count(word: string, amount: number): string {
	return `${amount} ${word}${amount === 1 ? "" : "s"}`;
}

/** The value of a field of a call when it is text that says something. */
function textOf(args: Arguments, name: string): string | undefined {
	const value = args[name];
	return typeof value === "string" && cleanLine(value) !== "" ? cleanLine(value) : undefined;
}

/** The end of a text, started with `…` when something was cut: for a path, whose tail says more than its start. */
export function tail(text: string, columns: number): string {
	if (visibleWidth(text) <= columns) {
		return text;
	}
	const points = Array.from(text);
	let used = 1;
	let start = points.length;
	while (start > 0 && used + visibleWidth(points[start - 1]) <= columns) {
		used += visibleWidth(points[start - 1]);
		start -= 1;
	}
	return start === 0 ? text : `…${points.slice(start).join("")}`;
}

/** The token that carries the word of a status: the one of its glyph, except for a status that is only a fact. */
function tokenOf(status: RunStatus): Span["token"] {
	if (status === "running" || status === "paused") return "accent";
	if (status === "errored") return "error";
	if (status === "superseded") return "muted";
	return "text";
}

/** The glyph of a run by how it stands: a stop nobody asked for is a warning. */
export function statusGlyph(status: RunStatus, stopReason?: StopReason): Span {
	switch (status) {
		case "running":
			return span("accent", "◉");
		case "paused":
			return span("accent", "║");
		case "completed":
			return span("success", "✓");
		case "errored":
			return span("error", "✗");
		case "stopped":
			return span(stopReason === "user" || stopReason === "model" ? "muted" : "warning", "!");
		default:
			return span("muted", "›");
	}
}

/** How it stands and what holds it up: the rest of a line after the glyph. */
function standingOf(snapshot: RunSnapshot): Span[] {
	const { run } = snapshot;
	const finished = snapshot.phases.filter((phase) => phase.state === "done" || phase.state === "cached").length;
	const asks = snapshot.phases.reduce(
		(totals, phase) => ({ done: totals.done + phase.asks.done, total: totals.total + phase.asks.total }),
		{ done: 0, total: 0 },
	);
	const waiting = [
		snapshot.questions.length > 0 ? count("question", snapshot.questions.length) : "",
		snapshot.holes.length > 0 ? count("hole", snapshot.holes.length) : "",
	].filter((text) => text !== "");
	return joinSpans(
		[
			[space(), span(tokenOf(run.status), run.status), separator(), muted(`phase ${finished}/${snapshot.phases.length}`)],
			[muted(`asks ${asks.done}/${asks.total}`)],
			run.startedAt === undefined ? [] : [muted(formatDuration(run.elapsedMs))],
			waiting.length === 0 ? [] : [span("warning", `${waiting.join(" · ")} waiting`)],
		],
		separator(),
	);
}

/** A run as one line: how it stands, how far it is, how long it has been going, and what holds it up. */
function snapshotRow(snapshot: RunSnapshot): Span[] {
	return [statusGlyph(snapshot.run.status, snapshot.run.stopReason), ...standingOf(snapshot)];
}

/** What a call row says of one argument: text in quotes, a count for a list, and the length of an inline script. */
function argumentText(name: string, value: unknown): string | undefined {
	if (typeof value === "string") {
		if (name === "script") {
			return `script ${value.length} chars`;
		}
		const line = clip(cleanLine(value), ARGUMENT_COLUMNS);
		return line === "" ? undefined : `${name}="${line}"`;
	}
	if (Array.isArray(value)) {
		return `${name}=${value.length}`;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return `${name}=${String(value)}`;
	}
	return undefined;
}

/**
 * The call row of a tool: its bold name, the action in `accent`, and up to two arguments that say
 * what the call is about in `muted`. `workflow_steer` has no action, and `workflow_delegate` runs
 * when it names none. Never wider than `width`.
 */
export function callRow(tool: ToolName, args: object, width: number): Span[] {
	const call = args as Arguments;
	const given = textOf(call, "action");
	const action = tool === "workflow_steer" ? "" : (given ?? (tool === "workflow_delegate" ? "run" : ""));
	const shown: Span[][] = [];
	for (const name of IDENTIFYING[tool][action] ?? ANY_ARGUMENTS) {
		if (shown.length === 2) {
			break;
		}
		const text = argumentText(name, call[name]);
		if (text !== undefined) {
			shown.push([space(), muted(text)]);
		}
	}
	const head: Span[] = [span("toolTitle", tool, true), ...(action === "" ? [] : [space(), span("accent", action)])];
	return clipSpans([...head, ...shown.flat()], Math.max(1, width));
}

/** One line of a control tool: the glyph of the outcome, the line in `toolOutput`, and the facts in `muted`. */
function outcome(glyph: Span, text: string, ...facts: readonly string[]): Part {
	return {
		first: joinSpans([[glyph, space(), span("toolOutput", text)], ...facts.map((fact) => [muted(fact)])], separator()),
		more: [],
	};
}

/**
 * The plan a result kept, as its row reads it. pi keeps the `details` of a result with the session, and a result kept by an
 * older version of the extension lacks what a later one writes: the thinking level and the picks of the user. Those may be
 * absent; everything the row read from the start is there.
 */
type StoredPlan = Pick<PlanView, "phases" | "agents" | "asks" | "maxConcurrency" | "mcp" | "budgets"> &
	Partial<Pick<PlanView, "model" | "modelOverride" | "thinking" | "thinkingOverride">>;

/** A run that started: `Run started` in `text` and the counts in `muted`, or the tasks of a delegation. Expanded, a workflow adds its plan. */
function startedPart(
	details: Extract<WorkflowToolDetails, { kind: "started" }>,
	options: ResultOptions,
	delegation: { tasks: number; background: boolean } | undefined,
): Part {
	const first: Span[] = [span("success", "✓"), space()];
	if (delegation !== undefined) {
		first.push(plain(`${count("task", delegation.tasks)} started`));
		if (details.wait !== undefined) {
			const { run } = details.wait.snapshot;
			first.push(separator(), plain(run.status), separator(), muted(formatDuration(run.elapsedMs)));
		} else if (delegation.background) {
			first.push(space(), muted("in the background"));
		}
		first.push(separator(), muted(details.runId));
		return { first, more: [] };
	}
	const plan: StoredPlan | undefined = details.plan;
	if (plan === undefined) {
		return { first: [...first, plain("Run started"), separator(), muted(details.runId)], more: [] };
	}
	// What an older version of the extension did not write with the plan reads as absent: the level is the one pi gives the model.
	const model = plan.modelOverride ?? plan.model ?? "";
	const thinking = plan.thinking ?? "";
	first.push(plain(textOf((options.args ?? {}) as Arguments, "action") === "amend" ? "Run amended" : "Run started"));
	for (const fact of [count("phase", plan.phases.length), count("ask", plan.asks), count("subagent", plan.agents)]) {
		first.push(separator(), muted(fact));
	}
	const columns = Math.max(1, options.width - INDENT.length);
	const { timeout, toolCalls, cost } = plan.budgets;
	const settings = [
		`concurrency ${plan.maxConcurrency}`,
		`${model === "" ? "the model of the session" : cleanLine(model)}${plan.modelOverride === undefined ? "" : " for every subagent, as the user chose"}`,
		`thinking ${thinking === "" ? "default" : cleanLine(thinking)}${plan.thinkingOverride === undefined ? "" : ", as the user chose"}`,
		`MCP ${plan.mcp ? "on" : "off"}`,
		`budgets ${timeout.limit === undefined ? "unlimited" : `${Math.round(timeout.limit / 60_000)}m`}`,
		`tool calls ${toolCalls.limit === undefined ? "unlimited" : `${count("call", toolCalls.limit)} per ask`}`,
		cost.limit === undefined ? "cost unlimited" : formatUsd(cost.limit),
	].join(" · ");
	const more: Span[][] = [
		[plain(INDENT), ...graphLine(plan.phases, columns)],
		[plain(INDENT), muted(settings)],
	];
	if (details.draftPath !== undefined) {
		more.push([plain(INDENT), muted("draft "), muted(tail(details.draftPath, columns - "draft ".length))]);
	}
	return { first, more };
}

/** A result that did not go through: `✗ N diagnostics · nothing ran`, or its code and message. Expanded, one line per diagnostic. */
function errorPart(details: Extract<WorkflowToolDetails, { kind: "error" }>): Part {
	if (details.diagnostics === undefined) {
		return { first: [span("error", "✗"), space(), span("error", `${details.code}: ${cleanLine(details.message)}`)], more: [] };
	}
	return {
		first: [span("error", "✗"), space(), span("error", `${count("diagnostic", details.diagnostics.length)} · nothing ran`)],
		more: details.diagnostics.map((diagnostic) => [
			plain(INDENT),
			muted(`${diagnostic.line}:${diagnostic.column}  `),
			plain(cleanLine(diagnostic.message)),
		]),
	};
}

/** What `workflow_run wait` ended in: a run that settled reads as `get` does, with the glyph of its end; the others say what ended the wait. */
function waitPart(snapshot: RunSnapshot, reason: string): Part {
	const line = standingOf(snapshot);
	if (reason === "waiting") {
		return { first: [span("warning", "?"), ...line, separator(), span("warning", "waiting for your answer")], more: [] };
	}
	if (reason === "timeout") {
		return { first: [span("warning", "…"), ...line, separator(), muted("still going")], more: [] };
	}
	if (reason === "aborted") {
		return { first: [span("warning", "!"), ...line, separator(), muted("wait aborted")], more: [] };
	}
	return { first: [statusGlyph(snapshot.run.status, snapshot.run.stopReason), ...line], more: [] };
}

/** The agent definitions of a workspace: how many can be used, and how many cannot. */
function definitionsPart(definitions: readonly AgentDefinitionEntry[]): Part {
	const broken = definitions.filter((entry) => isInvalidAgentDefinition(entry)).length;
	if (definitions.length === 0) {
		return outcome(span("muted", "›"), "No agent definition is defined here");
	}
	return outcome(
		span("success", "✓"),
		count("agent definition", definitions.length - broken),
		...(broken === 0 ? [] : [`${broken} cannot be used`]),
	);
}

/** The result of `workflow_run`, by what the call did. */
function runPart(details: WorkflowToolDetails): Part {
	switch (details.kind) {
		case "snapshot":
			return { first: snapshotRow(details.snapshot), more: [] };
		case "wait":
			return waitPart(details.snapshot, details.reason);
		case "runs": {
			if (details.runs.length === 0) {
				return outcome(span("muted", "›"), "No run of this workspace yet");
			}
			const going = details.runs.filter((run) => run.run.status === "running" || run.run.status === "paused").length;
			return outcome(
				span("accent", "◉"),
				count("run", details.runs.length),
				`${going} going`,
				`${details.runs.length - going} settled`,
			);
		}
		case "controlled":
			return outcome(statusGlyph(details.status), details.status, details.runId);
		case "transcript":
			return outcome(
				span("success", "✓"),
				details.lines.length === 0
					? "No message yet"
					: `${count("message", details.lines.length)} of ${details.agent ?? "the run"}`,
				details.runId,
			);
		default:
			return outcome(span("success", "✓"), details.kind);
	}
}

/** The result of `workflow`, by what the call did. */
function workflowPart(details: WorkflowToolDetails, options: ResultOptions): Part {
	switch (details.kind) {
		case "started":
			return startedPart(details, options, undefined);
		case "saved":
			return outcome(span("success", "✓"), `Saved ${cleanLine(details.workflow.name)}`, details.workflow.scope);
		case "savedList":
			if (details.workflows.length === 0 && details.damaged.length === 0) {
				return outcome(span("success", "✓"), "No saved workflow yet");
			}
			return outcome(
				span("success", "✓"),
				count("saved workflow", details.workflows.length),
				...(details.damaged.length === 0 ? [] : [`${details.damaged.length} cannot be used`]),
			);
		case "eval":
			return outcome(span("success", "✓"), JSON.stringify(details.value) ?? String(details.value));
		default:
			return outcome(span("success", "✓"), details.kind);
	}
}

/** The result of `workflow_steer`: what became of the message, and to which subagent it went. */
function steerPart(state: string, args: Arguments): Part {
	const agent = textOf(args, "agent") ?? "the agent";
	if (state === "delivered") {
		return outcome(span("success", "✓"), `delivered to ${agent}`);
	}
	if (state === "queued") {
		return outcome(span("success", "✓"), `queued for ${agent}`, "it gets the message with its next ask");
	}
	return outcome(span("error", "✗"), `${agent} could not be reached`, "no running ask and no next ask");
}

/** The result of `workflow_reply`: the answer that was sent, or the hole that was filled. */
function replyPart(details: WorkflowToolDetails): Part {
	if (details.kind === "answered") {
		return details.delivered
			? outcome(span("success", "✓"), "answer sent", details.questionId)
			: outcome(span("error", "✗"), "nothing sent", `${details.questionId} waits for no answer`);
	}
	if (details.kind === "filled") {
		return outcome(span("success", "✓"), `${details.holeId} filled`, details.effectivePath);
	}
	return outcome(span("success", "✓"), details.kind);
}

/**
 * A result that came to nothing the row can read: pi turned the call away before the tool ran, its arguments failing
 * validation, or the tool threw. It carries no `kind`, so the row says what the result says in its text, in `error`, and every
 * line of it when expanded. A result that says nothing at all is said to have come to nothing.
 */
function turnedAwayPart(text: string | undefined): Part {
	const said = (text ?? "")
		.split("\n")
		.map((line) => cleanLine(line))
		.filter((line) => line !== "");
	const first: Span[] = [span("error", "✗"), space()];
	if (said.length === 0) {
		return { first: [...first, span("error", "Nothing came of the call")], more: [] };
	}
	return { first: [...first, span("error", said[0] ?? "")], more: said.slice(1).map((line) => [plain(INDENT), plain(line)]) };
}

/** The first line of a result and what it adds when expanded. */
function partOf(tool: ToolName, details: WorkflowToolDetails | undefined, options: ResultOptions): Part {
	if (details?.kind === undefined) {
		return turnedAwayPart(options.text);
	}
	if (details.kind === "error") {
		return errorPart(details);
	}
	const args = (options.args ?? {}) as Arguments;
	switch (tool) {
		case "workflow":
			return workflowPart(details, options);
		case "workflow_run":
			return runPart(details);
		case "workflow_steer":
			return details.kind === "steered" ? steerPart(details.state, args) : outcome(span("success", "✓"), details.kind);
		case "workflow_reply":
			return replyPart(details);
		default:
			if (details.kind === "started") {
				return startedPart(details, options, {
					tasks: Array.isArray(args.tasks) ? args.tasks.length : 1,
					background: args.async !== false,
				});
			}
			return details.kind === "definitions" ? definitionsPart(details.definitions) : outcome(span("success", "✓"), details.kind);
	}
}

/**
 * The result row of a tool, from the `details` its result carries: one line, the outcome glyph and
 * a `toolOutput` line for the control tools, the counts of a run that started for `workflow`. What
 * the user sees expanded is left out unless `expanded` is set; the first line then ends with the
 * hint of the key that expands it. Never a line wider than the width.
 *
 * A result without `details` to read — no `kind`, as after pi turned the call away — is a row of its text.
 */
export function resultRows(tool: ToolName, details: WorkflowToolDetails | undefined, options: ResultOptions): Span[][] {
	const { first, more } = partOf(tool, details, options);
	const hint = options.expandHint ?? "";
	const lines: Span[][] = options.expanded
		? [first, ...more]
		: [[...first, ...(more.length > 0 && hint !== "" ? [span("dim", ` (${hint})`)] : [])]];
	return lines.map((line) => clipSpans(line, Math.max(1, options.width)));
}

/**
 * Lines of spans as pi shows a component: laid out for the width of each frame and painted with a
 * painter. A row and a card are made of it, and a test can read the lines without pi.
 */
export class SpanLines implements Component {
	/** Called for the width of a frame, so nothing is kept between frames. */
	private readonly lines: (width: number) => readonly (readonly Span[])[];
	private readonly painter: Painter;

	constructor(lines: (width: number) => readonly (readonly Span[])[], painter: Painter) {
		this.lines = lines;
		this.painter = painter;
	}

	render(width: number): readonly string[] {
		const columns = Math.max(1, width);
		return this.lines(columns).map((line) => paintSpans(clipSpans(line, columns), this.painter));
	}

	invalidate(): void {
		// Nothing is kept between frames, so there is nothing to drop.
	}
}

/**
 * The component of one slot of a row. pi falls back to its own rendering only when the factory of a slot throws, not when
 * the component it returned does on a later frame: a line that cannot be drawn from what the session kept — the result of an
 * older version of the extension, a call pi turned away — would then take the session down each time it is opened. So a slot
 * that cannot be drawn says so, in `error`, and the session opens; the pure functions are where such a line is caught.
 */
function guardedRow(
	painter: Painter,
	fallback: readonly Span[],
	lines: (width: number) => readonly (readonly Span[])[],
): SpanLines {
	return new SpanLines((width) => {
		try {
			return lines(width);
		} catch {
			return [clipSpans(fallback, width)];
		}
	}, painter);
}

/** The text a result says, as pi keeps it: what its text blocks hold, one per line. */
function resultText(result: unknown): string {
	const blocks = (result as { content?: unknown } | null | undefined)?.content;
	if (!Array.isArray(blocks)) {
		return "";
	}
	const said: string[] = [];
	for (const block of blocks) {
		const { type, text } = (block ?? {}) as { type?: unknown; text?: unknown };
		if (type === "text" && typeof text === "string") {
			said.push(text);
		}
	}
	return said.join("\n");
}

/** The `renderCall` of one of the five tools: its call row, painted with the theme pi hands in. */
export function renderCall(tool: ToolName): NonNullable<ToolDefinition["renderCall"]> {
	return (args, theme) =>
		guardedRow(painterOf(theme), [span("error", "✗"), space(), plain(`The call of ${tool} cannot be drawn`)], (width) => [
			callRow(tool, args as object, width),
		]);
}

/**
 * The `renderResult` of one of the five tools: its result row, painted with the theme pi hands in,
 * expanded as pi says, and ending with the key the host binds to expanding. A span never holds an
 * escape sequence, so the key is read with `keyText` and drawn in `dim` by the painter.
 */
export function renderResult(tool: ToolName): NonNullable<ToolDefinition["renderResult"]> {
	return (result, options, theme, context) => {
		const key = stripTerminalSequences(context.keyText(EXPAND_BINDING)).trim();
		return guardedRow(painterOf(theme), [span("error", "✗"), space(), plain("This result cannot be drawn")], (width) =>
			resultRows(tool, result.details as WorkflowToolDetails | undefined, {
				width,
				expanded: options.expanded,
				args: context.args as object,
				expandHint: key === "" ? "" : `${key} to expand`,
				text: resultText(result),
			}),
		);
	};
}
