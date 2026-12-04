/**
 * The notifier: what a run tells the model and what it tells the user.
 *
 * A run reaches two audiences through two channels that never mix.
 *
 * The model reads a notice: a custom message with `customType: "pi-subflow-notify"` and
 * `display: false`, so it enters the context of the model and never the transcript. `buildNotice`
 * writes one for an event of a run, ending with the tool call to make next; `noticeDelivery` says
 * whether it starts a turn; `sendNotice` hands it to pi. The `key` of a notice names its event, and
 * `run.notified` keeps the keys already sent, so a resumed run never repeats one.
 *
 * The user reads a card: an entry that `appendCard` puts into the transcript where it happened and
 * a renderer draws. A card is a plain snapshot, appended once and never updated. It never enters
 * the context of the model, and a notice never reaches the transcript. What a command prints goes
 * to the user through `commandOutputFor`: as an entry, where an entry is drawn or streamed as
 * JSON; written to the standard output of pi in print mode, where nothing handles an entry.
 *
 * Nothing here reads the clock or the file system: a notice and a card are built from the run record
 * and what the caller passes.
 */

import { writeSync } from "node:fs";
import { formatDuration } from "./tui/format.ts";
import { flattenItem, isRecord } from "./tui/item-text.ts";
import type { ArtifactRecord, HoleRecord, PhaseState, QuestionRecord, ReportRecord, RunRecord, StopReason } from "./types.ts";

/** The custom message type of a notice: the model reads it, and nothing draws it. */
export const NOTICE_CUSTOM_TYPE = "pi-subflow-notify";

/** The entry type of a card in the transcript. */
export const CARD_ENTRY_TYPE = "pi-subflow-card";

/** The entry type of what a command prints. */
export const OUTPUT_ENTRY_TYPE = "pi-subflow-output";

/** What a notice announces. */
export type NoticeKind = "completed" | "errored" | "stopped" | "question" | "hole" | "stalled";

/** The `details` of a notice: the event as an object, for whatever reads it besides the model. Each kind uses the fields that say so. */
export interface NoticeDetails {
	kind: NoticeKind;
	runId: string;
	/** The name of the run. */
	name: string;
	/** `stopped`: why the run stopped. */
	stopReason?: StopReason;
	/** `errored` and `stopped`: the error of the run, when it has one. */
	error?: { name: string; message: string; location?: string };
	/** `completed`: what the run returned. */
	value?: unknown;
	/** `completed`, `errored`, and `stopped`: how many items the run reported. */
	reported?: number;
	/** `question`. */
	questionId?: string;
	/** `hole`. */
	holeId?: string;
	/** `question` and `stalled`: the subagent the notice is about. */
	agent?: string;
	/** `stalled`: the ask that is silent. */
	stepId?: number;
	/** `stalled`: how long the subagent reported nothing, in milliseconds. */
	silentMs?: number;
	/** `completed`, `errored`, and `stopped`: the record of the run could not be written, with the file and why. */
	unkept?: UnkeptRecord;
}

/** A record of a run that could not be written to its file: nothing on the disk then says the run ended. */
export interface UnkeptRecord {
	/** The `run.json` that could not be written. */
	path: string;
	/** What the file system reported. */
	error: string;
}

/** A notice the model reads. */
export interface Notice {
	/** Names the event of the notice; `run.notified` keeps the keys already sent. */
	key: string;
	kind: NoticeKind;
	/** What happened, ending with the tool call to make next. */
	text: string;
	details: NoticeDetails;
}

/** The subagent a `stalled` notice is about. The driver knows how long it reported nothing. */
export interface StalledSubagent {
	/** The display name of the subagent. */
	agent: string;
	/** The ask that is silent, which the key of the notice names: one notice goes out per ask. */
	stepId: number;
	/** How long the subagent reported nothing, in milliseconds. */
	silentMs: number;
	/** Its last tool call, such as `bash npm test`, when it made one. */
	activity?: string;
}

/** What a notice of a kind that needs more than the run record takes. */
export interface NoticeExtra {
	/** The question of a `question` notice. The first question of the run that waits for an answer when omitted. */
	question?: QuestionRecord;
	/** The hole of a `hole` notice. The first hole of the run that waits for a fill when omitted. */
	hole?: HoleRecord;
	/** The subagent of a `stalled` notice, which has to be given. */
	stalled?: StalledSubagent;
	/**
	 * The record of a settled run could not be written. The notice says so right after what happened:
	 * the run is over as the session holds it, and the notice is not to read as one the disk can
	 * confirm.
	 */
	unkept?: UnkeptRecord;
}

/**
 * Builds the notice of an event of a run: what happened, in the notice's own words, and the
 * tool call to make next.
 *
 * The key names the event. A question and a hole are keyed by their id and a stall by its ask, so a
 * resumed run that reaches the same one again is not announced twice; a run that settles is keyed
 * by when it ended, so one that is stopped, resumed, and stopped again is announced each time.
 *
 * @throws When a `question`, `hole`, or `stalled` notice has nothing to be about.
 */
export function buildNotice(kind: NoticeKind, run: RunRecord, extra: NoticeExtra = {}): Notice {
	const head = `Run "${run.name}" (${run.id})`;
	const base = { kind, runId: run.id, name: run.name };
	switch (kind) {
		case "completed": {
			// A delegation is reported task by task: its return value, which says the same, is left out.
			const tasks = tasksOf(run);
			const reports = reportedLines(run, tasks);
			const lines = [
				`${head} completed.`,
				...unkeptLines(extra),
				...(tasks === undefined ? [`Return value: ${returnValueLine(run)}`] : taskLines(tasks)),
			];
			lines.push(
				`Next: no call is needed; tell the user what the run produced. For its steps, log, and artifacts call ${getRunCall(run)}.`,
			);
			return {
				key: settledKey(kind, run),
				kind,
				text: noticeText(lines, reports, run),
				details: {
					...base,
					...(run.result === undefined ? {} : { value: run.result.value }),
					reported: run.reports.length,
					...unkeptDetails(extra),
				},
			};
		}
		case "errored": {
			const tasks = tasksOf(run);
			const reports = reportedLines(run, tasks);
			const lines = [`${head} errored.`, ...unkeptLines(extra), `Error: ${errorLine(run.error)}`, `Script: ${run.scriptPath}`];
			if (tasks !== undefined) lines.push(...taskLines(tasks));
			lines.push(
				`Next: call ${getRunCall(run)} to see which step failed, then fix the cause and call ${toolCall("workflow", { action: q("amend"), run_id: q(run.id), script: q("<the corrected script>") })} with a script or a path, or start a new run.`,
			);
			return {
				key: settledKey(kind, run),
				kind,
				text: noticeText(lines, reports, run),
				details: {
					...base,
					...(run.error === undefined ? {} : { error: run.error }),
					reported: run.reports.length,
					...unkeptDetails(extra),
				},
			};
		}
		case "stopped": {
			const reports = reportedLines(run);
			const lines = [
				`${head} stopped.`,
				...unkeptLines(extra),
				`Stop reason: ${run.stopReason ?? "unknown"}`,
				`Error: ${errorLine(run.error)}`,
			];
			lines.push(`Next: ${stoppedNext(run)}`);
			return {
				key: settledKey(kind, run),
				kind,
				text: noticeText(lines, reports, run),
				details: {
					...base,
					...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
					...(run.error === undefined ? {} : { error: run.error }),
					reported: run.reports.length,
					...unkeptDetails(extra),
				},
			};
		}
		case "question": {
			const question = extra.question ?? run.questions.find((candidate) => candidate.answeredAt === undefined);
			if (question === undefined) throw new Error(`Run ${run.id} has no question that waits for an answer.`);
			const lines = [
				`${head}: "${question.agent}" asks a question and waits for the answer.`,
				`Agent: ${question.agent}`,
				`Question: ${question.question}`,
				`Evidence: ${question.evidence === "" ? "none" : question.evidence}`,
				`question_id: ${question.id}`,
				`Next: call ${toolCall("workflow_reply", { action: q("answer"), question_id: q(question.id), message: q("<your answer>") })}.`,
			];
			return {
				key: `question:${question.id}`,
				kind,
				text: noticeText(lines, undefined, run),
				details: { ...base, questionId: question.id, agent: question.agent },
			};
		}
		case "hole": {
			const hole = extra.hole ?? run.holes.find((candidate) => candidate.status === "waiting");
			if (hole === undefined) throw new Error(`Run ${run.id} has no hole that waits for a fill.`);
			const bindings = hole.bindings.map((binding) => `${binding.name}: ${binding.type}`).join("; ");
			const lines = [
				`${head} waits for a hole to be filled.`,
				`Hole: ${hole.id} "${hole.name}"`,
				`Type: ${hole.typeName}`,
				`Prompt: ${hole.prompt}`,
				`Bindings: ${bindings === "" ? "none" : bindings}`,
				`Script: ${run.scriptPath}:${hole.line}`,
				`Next: call ${toolCall("workflow_reply", { action: q("fill_hole"), hole_id: q(hole.id), script: q("<the body of an async function that returns the type>") })}, or give a path to a file that holds the body.`,
			];
			return {
				key: `hole:${hole.id}`,
				kind,
				text: noticeText(lines, undefined, run),
				details: { ...base, holeId: hole.id },
			};
		}
		case "stalled": {
			const { stalled } = extra;
			if (stalled === undefined) throw new Error(`A stalled notice of run ${run.id} needs the subagent it is about.`);
			const activity =
				stalled.activity === undefined || stalled.activity === "" ? "none since the ask started" : stalled.activity;
			const lines = [
				`${head}: "${stalled.agent}" has been silent for ${formatDuration(stalled.silentMs)}.`,
				`Last activity: ${activity}`,
				`Next: call ${toolCall("workflow_steer", { run_id: q(run.id), agent: q(stalled.agent), message: q("<what it should do next>") })} to steer it, ${toolCall("workflow_run", { action: q("pause"), run_id: q(run.id), agent: q(stalled.agent) })} to pause it, or ${toolCall("workflow_run", { action: q("stop"), run_id: q(run.id) })} to stop the run.`,
			];
			return {
				key: `stalled:${stalled.stepId}`,
				kind,
				text: noticeText(lines, undefined, run),
				details: { ...base, agent: stalled.agent, stepId: stalled.stepId, silentMs: stalled.silentMs },
			};
		}
	}
}

/** The key of a notice that announces a settle: the kind, and when the run ended. */
function settledKey(kind: NoticeKind, run: RunRecord): string {
	return run.endedAt === undefined ? kind : `${kind}@${run.endedAt}`;
}

/** What to do next about a stopped run, by who stopped it. */
function stoppedNext(run: RunRecord): string {
	const resume = toolCall("workflow_run", { action: q("resume"), run_id: q(run.id) });
	switch (run.stopReason) {
		case "user":
			return `no call is needed; the user stopped the run. Resume it only when asked, with ${resume}.`;
		case "model":
			return `no call is needed; the run was stopped on purpose. Resume it with ${resume} when the user wants to go on.`;
		case "discard":
			return "no call is needed; the run was discarded.";
		case "interrupted":
			return `ask the user whether to go on, then call ${resume} to replay it from where it was interrupted.`;
		default:
			return `call ${toolCall("workflow_run", { action: q("get"), run_id: q(run.id) })} to read the cause; once it is lifted, call ${resume} to replay the run, or ${toolCall("workflow", { action: q("amend"), run_id: q(run.id) })} with wider limits or another script.`;
	}
}

/** One reported item as the block of a notice carries it: its line, and how many characters the item holds before the line is cut. */
interface ReportLine {
	text: string;
	chars: number;
}

/** The reported items of a run as the block of a notice: a heading that counts them all, the earliest ones as lines, and what was left out. */
interface ReportBlock {
	heading: string;
	/** One line each for the items the block carries, earliest first, each cut when it runs long. */
	lines: ReportLine[];
	/** The items the block leaves out: how many, and how many characters they hold, tag and JSON together. */
	omitted: { count: number; chars: number };
}

/** The most reported items a notice carries: the earliest ones are kept when the run reported more. */
const REPORT_LIMIT = 10;

/** The most characters of the text of a notice: when it runs past the ceiling its reported items give way first, then its body is cut. */
const NOTICE_TEXT_CHARS = 16_000;

/**
 * The reported items of a run as the block of a notice: a heading, then one line each, earliest
 * first, the earliest ones kept when there are more than a notice carries. `undefined` when there
 * are none to report.
 */
function reportedLines(run: RunRecord, tasks?: readonly TaskLine[]): ReportBlock | undefined {
	// The answers the script of a delegation reported are in its task lines: they are not said twice.
	const carried = new Set(tasks?.flatMap((task) => (task.reported === undefined ? [] : [task.reported])));
	const reports = run.reports.filter((report) => !(isRecord(report.item) && carried.has(singleKey(report.item) ?? "")));
	if (reports.length === 0) return undefined;
	const leftOut = reports.slice(REPORT_LIMIT);
	return {
		heading: `Reported items (${reports.length}):`,
		lines: reports.slice(0, REPORT_LIMIT).map((report) => reportLine(report, run)),
		omitted: { count: leftOut.length, chars: leftOut.reduce((sum, report) => sum + reportChars(report), 0) },
	};
}

/**
 * The text of a notice: its lines, with the block of its reported items before the last one, which
 * is the call the model is to make next. The whole text stays under the ceiling of a notice: when
 * the items would run it past the ceiling, the newest lines give way first and the marker of the
 * block counts what was left out; when the rest alone runs past it all the same, the body of the
 * notice is cut instead. What either cut leaves out, the call the notice ends with returns: it reads
 * the whole record of the run.
 */
function noticeText(lines: string[], reports: ReportBlock | undefined, run: RunRecord): string {
	const next = lines.at(-1) ?? "";
	const body = lines.slice(0, -1);
	const heading = reports?.heading;
	const omitted = reports === undefined ? { count: 0, chars: 0 } : { ...reports.omitted };
	const kept = [...(reports?.lines ?? [])];
	const size = (): number =>
		[
			...body,
			...(heading === undefined ? [] : [heading]),
			...kept.map((line) => line.text),
			...(omitted.count === 0 ? [] : [overflowLine(omitted, kept.length > 0)]),
			next,
		].join("\n").length;
	// The items give way first, newest first, until the text fits or none is left to drop.
	while (kept.length > 0 && size() > NOTICE_TEXT_CHARS) {
		const line = kept.pop();
		if (line === undefined) break;
		omitted.count += 1;
		omitted.chars += line.chars;
	}
	const rest = [...(heading === undefined ? [] : [heading]), ...kept.map((line) => line.text)];
	if (omitted.count > 0) rest.push(overflowLine(omitted, kept.length > 0));
	const text = [...body, ...rest, next].join("\n");
	if (text.length <= NOTICE_TEXT_CHARS) return text;
	const cut = cutMarker(NOTICE_TEXT_CHARS, `${getRunCall(run)} returns the full record of the run`);
	const above = body.join("\n");
	const under = rest.join("\n");
	// `under` already holds the block's internal separators; three more join the head, the cut, and the next line.
	const budget = Math.max(NOTICE_TEXT_CHARS - cut.length - under.length - next.length - (rest.length === 0 ? 2 : 3), 0);
	const head = headOf(above, budget);
	return [...(head === "" ? [] : [head]), cut, ...rest, next].join("\n");
}

/** The marker line of a notice for the reported items it left out: how many, and how much; `shown` says whether any item line remains above it. */
function overflowLine(omitted: { count: number; chars: number }, shown: boolean): string {
	const items = omitted.count === 1 ? "reported item" : "reported items";
	const size = shortSize(omitted.chars);
	return shown ? `… +${omitted.count} more ${items} (${size} left out)` : `… ${omitted.count} ${items} left out (${size})`;
}

/** A size of left-out report text as a marker line says it: characters under a kilobyte, or one decimal of KB, MB, GB, or TB. */
export function shortSize(chars: number): string {
	if (chars < 1_000) return `${chars} characters`;
	// Each band stops where one decimal would read 1000.0 of the one below.
	if (chars < 999_950) return `${(chars / 1_000).toFixed(1)} KB`;
	if (chars < 999_950_000) return `${(chars / 1_000_000).toFixed(1)} MB`;
	if (chars < 999_950_000_000) return `${(chars / 1_000_000_000).toFixed(1)} GB`;
	return `${(chars / 1_000_000_000_000).toFixed(1)} TB`;
}

/** The one key of an object that has exactly one, or `undefined`. The script of a delegation reports an answer as `{ task<n>: answer }`. */
function singleKey(value: Record<string, unknown>): string | undefined {
	const [key, ...more] = Object.keys(value);
	return more.length === 0 ? key : undefined;
}

/** What became of one task of a delegation whose run completed or errored. */
type TaskOutcome = "answered" | "failed" | "unanswered";

/** One task of a delegation as its notice lists it. */
interface TaskLine {
	outcome: TaskOutcome;
	/** Its key, the name of its subagent when the record has one, and its answer or why it has none. */
	text: string;
	/** The key of the report that carried the answer of the task, when one did. */
	reported?: string;
}

/**
 * What became of each task of a delegation, in the order of the script, as its notice lists it when
 * the run completed or errored: a completed run has every answer in its return value,
 * under the key of its task; a run that errored keeps no return value, so its script reported each
 * answer that came before it threw, and its steps say which task failed. `undefined` for a run that
 * is no delegation: a workflow is told by its return value.
 */
function tasksOf(run: RunRecord): TaskLine[] | undefined {
	if (run.source.kind !== "delegate") return undefined;
	const reported = new Map<string, unknown>();
	for (const { item } of run.reports) {
		if (!isRecord(item)) continue;
		const key = singleKey(item);
		if (key !== undefined) reported.set(key, item[key]);
	}
	const returned = isRecord(run.result?.value) ? run.result.value : undefined;
	return run.phases.map((phase, index) => {
		// One phase per task, named with the first line of the task; the ask step of the phase names the subagent.
		const asks = run.steps.filter((step) => step.kind === "ask" && step.phase === phase.name);
		const key = `task${index + 1}`;
		const agent = asks[0]?.agent;
		const named = agent === undefined ? key : `${key} (${agent})`;
		const inReturn = returned !== undefined && Object.hasOwn(returned, key);
		if (inReturn || reported.has(key)) {
			const fromReport = !inReturn;
			const answer = answerLine(inReturn ? returned[key] : reported.get(key), run);
			return { outcome: "answered", text: `${named}: ${answer}`, ...(fromReport ? { reported: key } : {}) };
		}
		const failed = asks.find((step) => step.state === "failed");
		return failed === undefined
			? {
					outcome: "unanswered",
					text: `${named}: no answer (the run ended before the task answered or before the script reported it)`,
				}
			: { outcome: "failed", text: `${named}: failed: ${failed.error ?? "its ask failed"}` };
	});
}

/** The lines of the tasks of a delegation: how many ended how, then one line each. */
function taskLines(tasks: readonly TaskLine[]): string[] {
	const count = (outcome: TaskOutcome): number => tasks.filter((task) => task.outcome === outcome).length;
	return [
		`Tasks: ${count("answered")} answered · ${count("failed")} failed · ${count("unanswered")} without an answer.`,
		...tasks.map((task) => `  ${task.text}`),
	];
}

/** The characters a reported item holds as its line carries them, before the line is cut: its tag and its JSON. */
function reportChars(report: ReportRecord): number {
	return (report.tag === undefined ? 0 : report.tag.length) + json(report.item).length;
}

/** One reported item: its tag in brackets when it has one, then the item as one line, cut when it runs long. */
function reportLine(report: ReportRecord, run: RunRecord): ReportLine {
	return {
		text: `  ${report.tag === undefined ? "" : `[${report.tag}] `}${answerLine(report.item, run)}`,
		chars: reportChars(report),
	};
}

/** The most characters of the return value of a run, of the answer of one task, and of one reported item, that a notice carries. */
export const ANSWER_CHARS = 2_000;

/**
 * The return value of a run as the line of the notice of its completion: `none`, the value as JSON
 * when it fits, or its first characters with the tool call that returns all of it.
 * A run can return a document, and a notice is unbounded context for the model.
 */
function returnValueLine(run: RunRecord): string {
	return run.result === undefined ? "none" : answerLine(run.result.value, run);
}

/**
 * The line of a notice for a record that could not be written: the run is over as the session
 * holds it, and a notice that said no more would read as one the disk confirms.
 */
function unkeptLines(extra: NoticeExtra): string[] {
	return extra.unkept === undefined
		? []
		: [
				`Record: could not be written to ${extra.unkept.path}: ${extra.unkept.error}. Nothing on the disk says the run ended; after a restart it is offered as interrupted.`,
			];
}

/** The record that could not be written, as the details of the notice carry it for whatever reads them. */
function unkeptDetails(extra: NoticeExtra): Pick<NoticeDetails, "unkept"> {
	return extra.unkept === undefined ? {} : { unkept: extra.unkept };
}

/**
 * A value as the text of a list: its JSON on one line when it fits in 2,000 characters, or its
 * first characters with the call that returns all of it. A notice writes a return value and the
 * answer of a task so, and so does an answer that has no snapshot to carry a value.
 */
export function shortAnswer(value: unknown, run: { id: string }): string {
	return answerLine(value, run);
}

/** A value as the text of a list: its JSON on one line when it fits, or its first characters with the call that returns all of it. */
function answerLine(value: unknown, run: { id: string }): string {
	return cutText(json(value), ANSWER_CHARS, `${getRunCall(run)} returns all of it`);
}

/** The call that reads the whole record of a run. */
function getRunCall(run: { id: string }): string {
	return toolCall("workflow_run", { action: q("get"), run_id: q(run.id) });
}

/** The marker of a text cut after `max` characters: what returns all of it. */
function cutMarker(max: number, source: string): string {
	return `… (cut after ${max} characters; ${source})`;
}

/** A text as one line: whole when it fits, or its first characters and the marker of the cut. */
export function cutText(text: string, max: number, source: string): string {
	return text.length <= max ? text : `${headOf(text, max)}${cutMarker(max, source)}`;
}

/** The first `max` units of a text, whole characters only: a character that takes two units is left out when the cut would split it. */
function headOf(text: string, max: number): string {
	const head = text.slice(0, max);
	return HIGH_SURROGATE.test(head.at(-1) ?? "") ? head.slice(0, -1) : head;
}

/** The first unit of a character that takes two. */
const HIGH_SURROGATE = /[\uD800-\uDBFF]/;

/** The error of a run as one line: its name, where in the script, and its message. */
function errorLine(error: RunRecord["error"]): string {
	if (error === undefined) return "none";
	return `${error.name}${error.location === undefined ? "" : ` at ${error.location}`}: ${error.message}`;
}

/** A tool call as a notice writes it: the tool and its arguments as JSON. Placeholders in angle brackets are for the model to fill. */
function toolCall(tool: string, args: Readonly<Record<string, string>>): string {
	const fields = Object.entries(args).map(([key, value]) => `${JSON.stringify(key)}: ${value}`);
	return `${tool} {${fields.join(", ")}}`;
}

/** A text as JSON writes it in the arguments of a tool call; a placeholder in angle brackets stands for what the model writes. */
function q(text: string): string {
	return JSON.stringify(text);
}

/** A value as one line of a notice. */
function json(value: unknown): string {
	return JSON.stringify(value) ?? String(value);
}

/** How a notice reaches the model: a turn now, or held until the next user prompt. */
export interface NoticeDelivery {
	triggerTurn: boolean;
	deliverAs: "followUp" | "nextTurn";
}

/**
 * How a notice is delivered. One that needs the main agent starts a turn: pi hands it to the model at
 * once when no turn runs, and as a follow-up when one does. That the user aborted the main agent
 * before holds nothing: the completion of a run the abort left in the background, and the question of
 * a subagent, are news the model is woken for. A stop that was asked for, by the user or by the model,
 * is held until the next user prompt instead, since it is no news to the agent it would wake.
 */
export function noticeDelivery(notice: Notice): NoticeDelivery {
	const askedFor = notice.kind === "stopped" && (notice.details.stopReason === "user" || notice.details.stopReason === "model");
	if (askedFor) return { triggerTurn: false, deliverAs: "nextTurn" };
	return { triggerTurn: true, deliverAs: "followUp" };
}

/** What the notifier needs of the `pi` object an extension receives. */
export interface TranscriptApi {
	sendMessage(
		message: { customType: string; content: string; display: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void;
	appendEntry(customType: string, data?: unknown): void;
}

/**
 * Hands a notice to pi as a custom message for the model. It is always sent with `display: false`,
 * so it enters the context of the model and never the transcript.
 */
export function sendNotice(pi: TranscriptApi, notice: Notice, delivery: NoticeDelivery): void {
	pi.sendMessage(
		{ customType: NOTICE_CUSTOM_TYPE, content: notice.text, display: false, details: notice.details },
		{ triggerTurn: delivery.triggerTurn, deliverAs: delivery.deliverAs },
	);
}

/** The line a reminder puts above a notice that went out before a manual compaction. */
const REMINDER = "Reminder: the session compacted after this was announced, and it still waits.";

/**
 * The notice of a question or a hole said again after a manual compaction. A `/compact` aborts the
 * main turn, so the turn that carried the first announcement may have gone before it answered; the
 * model is woken again, under a key of its own. The key is the first one `notified` does not hold,
 * which keeps a reminder from going out twice after a resume.
 */
export function remindNotice(notice: Notice, notified: readonly string[]): Notice {
	let count = 1;
	let key = `${notice.key}:again${count}`;
	while (notified.includes(key)) key = `${notice.key}:again${++count}`;
	return { key, kind: notice.kind, text: `${REMINDER}\n${notice.text}`, details: notice.details };
}

/** What a card shows: a run that started, a run that settled, or one that waits on the user. */
export type CardKind = "started" | "settled" | "question" | "hole";

/** What every card carries. */
export interface CardBase {
	kind: CardKind;
	runId: string;
	/** The name of the run. */
	name: string;
	/** The run is a delegation, which the cards call by that name and count in tasks. */
	delegation: boolean;
}

/** A card of a run that starts without a tool row to record it. */
export interface StartedCardData extends CardBase {
	kind: "started";
	/** Phases of the run. A delegation has one per task. */
	phases: number;
	/** Asks the run makes in all. */
	asks: number;
}

/** A phase of a settled run, with the state it ended in and the phases that can follow it, so that the graph of the card can mark a loop. */
export interface CardPhase {
	index: number;
	/** The name, cut where it runs long. */
	name: string;
	state: PhaseState["state"];
	/** Indices of the phases that can follow this one; one not greater than `index` is an edge back. */
	successors: number[];
}

/** A reported item of a settled run. */
export interface CardReport {
	at: number;
	/** The phase, cut where it runs long. */
	phase: string;
	/** The tag, cut where it runs long. */
	tag?: string;
	/** The item as it was reported, or its flattened text cut when it runs long; `workflow_run` with action `get` returns all of it. */
	item: unknown;
}

/** An artifact of a settled run, in its latest version. */
export interface CardArtifact {
	id: string;
	kind: ArtifactRecord["kind"];
	/** The title, cut where it runs long. */
	title: string;
	path?: string;
	primary: boolean;
}

/** A card of a run that settled: completed, errored, or stopped. */
export interface SettledCardData extends CardBase {
	kind: "settled";
	status: "completed" | "errored" | "stopped";
	stopReason?: StopReason;
	/** From the start to the end, without the time the run was paused. */
	elapsedMs: number;
	/** Asks that ended with an answer, and how many the run makes in all. */
	asksDone: number;
	asksTotal: number;
	/** What the run cost, in US dollars. */
	costUsd: number;
	/** How many items the run reported. */
	reported: number;
	/** The last reports of the run, at most ten, newest last. */
	reports: CardReport[];
	/** How many artifacts the run has, one per id. */
	artifactCount: number;
	/** The artifacts of the run, in the order they were first published. */
	artifacts: CardArtifact[];
	/** The title of the primary artifact, when the run has one. */
	primaryArtifact?: string;
	phases: CardPhase[];
	/** What a completed run returned, when its JSON fits. */
	returnValue?: unknown;
	/** What a completed run returned as one text, cut where it runs long; `workflow_run` with action `get` returns all of it. */
	returnValueText?: string;
	/** The error of an errored run, or of a stopped run that has one, with a message cut where it runs long. */
	error?: { name: string; message: string; location?: string };
}

/** A card of a question a subagent asks. */
export interface QuestionCardData extends CardBase {
	kind: "question";
	/** The id of the question, which `workflow_reply` answers with. */
	id: string;
	agent: string;
	question: string;
	evidence: string;
	/** When the question was asked, in epoch ms. */
	askedAt: number;
}

/** A card of a hole that waits to be filled. */
export interface HoleCardData extends CardBase {
	kind: "hole";
	/** The id of the hole, which `workflow_reply` fills with. */
	id: string;
	holeName: string;
	type: string;
	prompt: string;
	line: number;
	column: number;
	bindings: { name: string; type: string }[];
	/** The file the fill is written into. */
	scriptPath: string;
}

/** The data of a card, by what it shows. */
export type CardData = StartedCardData | SettledCardData | QuestionCardData | HoleCardData;

/** How many reports a settled card carries. */
const CARD_REPORT_LIMIT = 10;

/** A text of a settled card: whole when it fits, or its first characters with the call that returns all of it. */
function cardText(text: string, run: RunRecord): string {
	return cutText(text, ANSWER_CHARS, `${getRunCall(run)} returns all of it`);
}

/** A reported item as a settled card carries it: the item when its flattened text fits, or that text cut when it runs long. */
function cardReportItem(item: unknown, run: RunRecord): unknown {
	const text = flattenItem(item);
	return text.length <= ANSWER_CHARS ? item : cardText(text, run);
}

/** The error of a settled card, with a message cut where it runs long. */
function cardError(error: NonNullable<RunRecord["error"]>, run: RunRecord): NonNullable<RunRecord["error"]> {
	return { ...error, message: cardText(error.message, run) };
}

/** The return value of a settled card: the value when its JSON fits, or its cut text when it runs long. */
function cardReturnValue(run: RunRecord): Pick<SettledCardData, "returnValue" | "returnValueText"> {
	const result = run.result;
	if (result === undefined) return {};
	const text = json(result.value);
	return text.length <= ANSWER_CHARS ? { returnValue: result.value } : { returnValueText: cardText(text, run) };
}

/** The states of an ask that ended with an answer. */
const ANSWERED: ReadonlySet<string> = new Set(["done", "cached", "replayed"]);

/** The card of a run that starts without a tool row to record it. */
export function startedCard(run: RunRecord): StartedCardData {
	return { ...cardBase("started", run), phases: run.phases.length, asks: asksTotal(run) };
}

/**
 * The card of a run that settled: completed, errored, or stopped. It is a snapshot of that moment.
 *
 * @throws When the run did not settle.
 */
export function settledCard(run: RunRecord): SettledCardData {
	if (run.status !== "completed" && run.status !== "errored" && run.status !== "stopped") {
		throw new Error(`The card of a settled run needs a run that settled, and ${run.id} is ${run.status}.`);
	}
	const artifacts = latestArtifacts(run);
	const primary = artifacts.find((artifact) => artifact.primary);
	return {
		...cardBase("settled", run),
		status: run.status,
		...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
		elapsedMs: elapsedMs(run),
		asksDone: asksDone(run),
		asksTotal: asksTotal(run),
		costUsd: run.usage.cost,
		reported: run.reports.length,
		reports: run.reports.slice(-CARD_REPORT_LIMIT).map(({ at, phase, tag, item }) => ({
			at,
			phase: cardText(phase, run),
			...(tag ? { tag: cardText(tag, run) } : {}),
			item: cardReportItem(item, run),
		})),
		artifactCount: artifacts.length,
		artifacts,
		...(primary === undefined ? {} : { primaryArtifact: primary.title }),
		phases: run.phases.map((phase, index) => ({
			index,
			name: cardText(phase.name, run),
			state: run.phaseStates[index]?.state ?? "pending",
			successors: [...phase.successors],
		})),
		...cardReturnValue(run),
		...(run.error === undefined ? {} : { error: cardError(run.error, run) }),
	};
}

/** The card of a question a subagent asks. */
export function questionCard(run: RunRecord, question: QuestionRecord): QuestionCardData {
	return {
		...cardBase("question", run),
		id: question.id,
		agent: question.agent,
		question: question.question,
		evidence: question.evidence,
		askedAt: question.askedAt,
	};
}

/** The card of a hole that waits to be filled. */
export function holeCard(run: RunRecord, hole: HoleRecord): HoleCardData {
	return {
		...cardBase("hole", run),
		id: hole.id,
		holeName: hole.name,
		type: hole.typeName,
		prompt: hole.prompt,
		line: hole.line,
		column: hole.column,
		bindings: hole.bindings.map(({ name, type }) => ({ name, type })),
		scriptPath: run.scriptPath,
	};
}

/** Puts a card into the transcript where it happened. It is appended once and never updated. */
export function appendCard(pi: TranscriptApi, data: CardData): void {
	pi.appendEntry(CARD_ENTRY_TYPE, data);
}

/** Puts what a command printed into the transcript. It never enters the context of the model. */
export function commandOutput(pi: TranscriptApi, lines: readonly string[]): void {
	pi.appendEntry(OUTPUT_ENTRY_TYPE, { lines: [...lines] });
}

/** Where a session runs, as far as what a command prints is concerned. */
export type SessionMode = "tui" | "rpc" | "print" | "json";

/** What becomes of the lines a command prints, given the `pi` object of the extension and the mode of the session. */
export type CommandOutput = (pi: TranscriptApi, lines: readonly string[], mode: SessionMode) => void;

/** Writes to the standard output of pi itself. Nothing is done about a write that cannot be made, as to a closed pipe. */
function writeToStdout(text: string): void {
	try {
		writeSync(1, text);
	} catch {
		// Nobody is left to read the lines.
	}
}

/**
 * Gives what a command printed to the user, as the mode of the session allows.
 *
 * In the terminal UI and in RPC mode the lines are an entry of the transcript, which the renderer
 * of the package draws. In json mode the same entry goes out as one line of the stream on the
 * standard output, so the stream stays valid JSON. In print mode nothing handles an entry: the
 * lines are written to the standard output of pi itself, one text of their own, as the answer of
 * a turn is written in that mode. pi keeps that output for its own text there and sends what an
 * extension writes through `process.stdout` to the standard error, so the output is written to
 * directly. `write` is what does that, for a test to read.
 */
export function commandOutputFor(
	pi: TranscriptApi,
	lines: readonly string[],
	mode: SessionMode,
	write: (text: string) => void = writeToStdout,
): void {
	if (mode !== "print") {
		commandOutput(pi, lines);
		return;
	}
	write(`${lines.join("\n")}\n`);
}

/** What every card of a run carries, with the kind it was built for. */
function cardBase<K extends CardKind>(kind: K, run: RunRecord): CardBase & { kind: K } {
	return { kind, runId: run.id, name: run.name, delegation: run.source.kind === "delegate" };
}

/** How many asks the run makes in all: those its phases own. */
function asksTotal(run: RunRecord): number {
	return run.phases.reduce((total, phase) => total + phase.asks, 0);
}

/** How many asks of the run ended with an answer. */
function asksDone(run: RunRecord): number {
	return run.steps.filter((step) => step.kind === "ask" && ANSWERED.has(step.state)).length;
}

/** From the start of a run to its end, without the time it was paused. */
function elapsedMs(run: RunRecord): number {
	const started = Date.parse(run.startedAt ?? run.createdAt);
	const ended = Date.parse(run.endedAt ?? run.startedAt ?? run.createdAt);
	if (!Number.isFinite(started) || !Number.isFinite(ended)) return 0;
	return Math.max(0, ended - started - run.pausedMs);
}

/** The artifacts of a run, the latest version of each id, in the order they were first published. */
function latestArtifacts(run: RunRecord): CardArtifact[] {
	const latest = new Map<string, ArtifactRecord>();
	for (const artifact of run.artifacts) {
		const known = latest.get(artifact.id);
		if (known === undefined || artifact.version > known.version) latest.set(artifact.id, artifact);
	}
	return [...latest.values()].map((artifact) => ({
		id: artifact.id,
		kind: artifact.kind,
		title: cardText(artifact.title, run),
		...(artifact.path === undefined ? {} : { path: artifact.path }),
		primary: artifact.primary,
	}));
}
