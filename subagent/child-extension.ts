/**
 * The extension pi loads into every subagent.
 *
 * It is the only code of this package that runs inside a child. The parent starts a child with
 * `PI_SUBFLOW_CHILD=1` and the path of a configuration file; everywhere else, the session of the
 * parent included, the extension does nothing at all. In a child it registers the two tools that
 * carry the protocol between the subagent and the parent, and, when the ask has a budget of tool
 * calls, the hook that stops a subagent at that budget. Files carry the protocol, because the
 * parent and the child share the run directory: a question is a file the parent polls for, and an
 * answer is a file the child polls for. Once its session started, the child reports the tools it
 * has the same way, in `tools.json` of the ask, for the parent to hold against what it asked for.
 * The mark in the environment is removed as soon as it is read, so that nothing the subagent
 * starts, a pi of its own included, is taken for a subagent.
 *
 * Everything imported from pi is a type, so loading this file needs nothing from pi at run time.
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { AgentToolResult, ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

import { newQuestionId } from "../runtime/keys.ts";
import {
	ASK_TOOL,
	CHILD_CONFIG_ENV,
	CHILD_ENV,
	type ChildConfig,
	hasToolBudget,
	MAX_QUESTIONS_PER_ASK,
	PROTOCOL_TOOLS,
	RESULT_FILE,
	RESULT_TOOL,
	resultParameters,
	TOOLS_FILE,
	unwrapResult,
	writeJsonFile,
} from "./invocation.ts";

/** How often a child looks for the answer to its question. */
export const ANSWER_POLL_MS = 250;

/** The parameters of `workflow_ask`: what a subagent may say to the main agent. */
const AskParameters = Type.Object({
	question: Type.String({ description: "The question in one or two sentences, saying what you need to decide." }),
	evidence: Type.Optional(
		Type.String({ description: "What you found that the question depends on, such as a command and its output." }),
	),
	blocking: Type.Optional(
		Type.Boolean({
			description:
				"true, the default: wait for the answer before you continue. false: leave the text as a note for the main agent and continue without waiting.",
		}),
	),
});

type AskParams = Static<typeof AskParameters>;

/** What the two tools record of a call next to the text the model reads. */
interface ProtocolDetails {
	/** The question or the note the call wrote. */
	id?: string;
}

/** What the child reads back from an answer file: the text the main agent wrote. */
type Answer = { ok: true; answer: string } | { ok: false; message: string };

/** What the extension needs to know beyond what the environment says. */
export interface RegisterOptions {
	/** The configuration file of the ask. Omitted is the file `PI_SUBFLOW_CHILD_CONFIG` names. */
	configPath?: string;
	/** How often to look for an answer. Omitted is `ANSWER_POLL_MS`. */
	pollMs?: number;
	/** The clock the questions are stamped with. Omitted is the system clock. */
	now?: () => number;
}

/**
 * The extension pi loads. It registers nothing unless the process was started as a subagent by
 * this extension, which the environment says, so it is inert in every other pi session.
 */
export default async function childExtension(pi: ExtensionAPI): Promise<void> {
	if (process.env[CHILD_ENV] !== "1") {
		return;
	}
	// Only this process is the subagent. Everything it starts inherits its environment, so a pi the
	// subagent started itself would find the mark, load this extension, and register the tools of a
	// subagent against no run. The mark is read here and goes; the tools need nothing more of it.
	delete process.env[CHILD_ENV];
	await registerChildTools(pi, {});
}

/**
 * Registers the tools and the hook of a subagent from its configuration file. Registers nothing,
 * after one line on stderr, when the file cannot be read or is not a configuration of this
 * package: a subagent that cannot submit still answers in its final reply.
 */
export async function registerChildTools(pi: ExtensionAPI, options: RegisterOptions): Promise<void> {
	const configPath = options.configPath ?? process.env[CHILD_CONFIG_ENV];
	if (configPath === undefined) {
		warn("no configuration file is named.");
		return;
	}
	const config = await loadConfig(configPath);
	if (config === undefined) {
		return;
	}
	const askDir = dirname(configPath);
	const now = options.now ?? Date.now;
	const pollMs = options.pollMs ?? ANSWER_POLL_MS;

	const result = config.result;
	if (result.kind === "json") {
		// One ask is answered once, and the flag is set before the first write is awaited: two calls
		// issued in parallel cannot both pass it, so which of their answers the rename leaves in the
		// file is never up to the scheduler.
		let answered = false;
		pi.registerTool({
			name: RESULT_TOOL,
			label: "Submit result",
			description:
				"Submit the final answer of this task. Call it once, with the answer as the arguments of the tool. The task ends with this call, so make the answer complete before you call it.",
			parameters: Type.Unsafe(resultParameters(result.schema)),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				if (answered) {
					return failure("The result for this ask was already submitted. The submitted answer stands; make no further calls.");
				}
				answered = true;
				// The file holds the answer itself, taken out of the arguments of the tool: the one unwrap
				// of the protocol happens here (unwrapResult of invocation.ts), and the runner reads
				// result.json as it stands (readSubmitted of runner.ts), so nothing unwraps it twice.
				await writeProtocolFile(join(askDir, RESULT_FILE), unwrapResult(params, result.schema));
				// A tool call issued in parallel must not keep the subagent working after its answer is in.
				ctx.abort();
				return { content: [{ type: "text", text: "The result was submitted and the task is complete." }], details: {} };
			},
		});
	}

	let asked = 0;
	pi.registerTool({
		name: ASK_TOOL,
		label: "Ask the main agent",
		description:
			"Ask the main agent of the run a question, or leave it a note. A question blocks until the main agent answers, and one task may ask only a few times, so ask only what you cannot decide yourself. A note (blocking: false) reaches the main agent without waking it and never blocks.",
		parameters: AskParameters,
		async execute(_toolCallId, params, signal) {
			if (params.blocking === false) {
				return leaveNote(config, params, now);
			}
			if (asked >= config.maxQuestions) {
				return failure(
					`This task has asked its ${count(config.maxQuestions, "question")}, so the main agent is not asked again. Proceed on your best judgment and say in your answer that you did.`,
				);
			}
			asked += 1;
			const id = newQuestionId();
			await writeProtocolFile(join(config.questionsDir, `${id}.json`), said(config, params, id, now()));
			const answer = await waitForAnswer(join(config.answersDir, `${id}.json`), signal, pollMs);
			return answer.ok ? { content: [{ type: "text", text: answer.answer }], details: { id } } : failure(answer.message, id);
		},
	});

	// pi binds no tool query to an extension until the session starts, so that is when the tools the
	// child has are known. A name it was started with that it does not have, pi drops without a word:
	// the runner holds this report against what it asked for and tells the log what was dropped.
	pi.on("session_start", () => reportTools(pi, join(askDir, TOOLS_FILE)));

	// The budget counts working tools only. Without `terminate`: that would end the run with no
	// further call to the model, and the subagent would never see the reason nor give its answer.
	const budget = config.maxToolCalls;
	if (hasToolBudget(budget)) {
		// The count starts where the attempts of the ask that are over left it, so the limit holds for
		// the whole ask: an attempt that starts again, after a pause or a failed request, gets no new one.
		let calls = config.toolCallsUsed ?? 0;
		pi.on("tool_call", (event: ToolCallEvent): ToolCallEventResult | undefined => {
			if (PROTOCOL_TOOLS.includes(event.toolName)) {
				return undefined;
			}
			if (calls < budget) {
				calls += 1;
				return undefined;
			}
			const reason = `This task has run its limit of ${count(budget, "tool call")}, so this call and every later one is blocked. Stop using tools and give your final answer now, with what you have.`;
			return { block: true, reason: result.kind === "json" ? `${reason} Submit it with the \`${RESULT_TOOL}\` tool.` : reason };
		});
	}
}

/** A configuration file that could be read, or `undefined` after a warning that says why it could not. */
async function loadConfig(configPath: string): Promise<ChildConfig | undefined> {
	let value: unknown;
	try {
		value = JSON.parse(await readFile(configPath, "utf8"));
	} catch (error) {
		warn(`the configuration file ${configPath} could not be read: ${messageOf(error)}`);
		return undefined;
	}
	if (!isConfig(value)) {
		warn(`the configuration file ${configPath} is not one of this package: ${configProblem(value)}.`);
		return undefined;
	}
	// A file may leave the limit of questions out. The parent always writes it, so what is left out is the default limit.
	return value.maxQuestions === undefined ? { ...value, maxQuestions: MAX_QUESTIONS_PER_ASK } : value;
}

function isConfig(value: unknown): value is ChildConfig {
	return configProblem(value) === undefined;
}

/** Why a value is not a configuration of an ask, or `undefined` when it is one. */
function configProblem(value: unknown): string | undefined {
	if (!isRecord(value)) {
		return "it is not an object";
	}
	for (const field of ["runId", "askId", "agentKey", "questionsDir", "answersDir", "notesDir"] as const) {
		if (typeof value[field] !== "string" || value[field] === "") {
			return `\`${field}\` must be a non-empty text`;
		}
	}
	if (value.maxToolCalls !== undefined && !isCount(value.maxToolCalls)) {
		return "`maxToolCalls` must be a whole number of tool calls, 0 or more";
	}
	if (value.toolCallsUsed !== undefined && !isCount(value.toolCallsUsed)) {
		return "`toolCallsUsed` must be a whole number of tool calls, 0 or more";
	}
	if (value.maxQuestions !== undefined && !isCount(value.maxQuestions)) {
		return "`maxQuestions` must be a whole number, 0 or more";
	}
	if (!isRecord(value.result) || (value.result.kind !== "text" && value.result.kind !== "json")) {
		return '`result` must be an object whose `kind` is "text" or "json"';
	}
	if (value.result.kind === "json" && !("schema" in value.result)) {
		return '`result` of kind "json" must have a `schema`';
	}
	return undefined;
}

/** Writes the names of the tools the child has, each once and sorted, where the runner reads them. One that cannot be written costs a line on stderr and nothing else. */
async function reportTools(pi: ExtensionAPI, path: string): Promise<void> {
	try {
		if (typeof pi.getAllTools !== "function") {
			return;
		}
		const tools = [...new Set(pi.getAllTools().map((tool) => tool.name))].sort();
		await writeJsonFile(path, { tools });
	} catch (error) {
		process.stderr.write(`pi-subflow: the tools of the subagent could not be reported: ${messageOf(error)}.\n`);
	}
}

/** Writes a note for the main agent and answers at once: a note wakes nobody, so nothing waits for it. */
async function leaveNote(config: ChildConfig, params: AskParams, now: () => number): Promise<AgentToolResult<ProtocolDetails>> {
	const id = newQuestionId();
	await writeProtocolFile(join(config.notesDir, `${id}.json`), said(config, params, id, now()));
	return {
		content: [{ type: "text", text: "The note was left for the main agent. It wakes nobody, so continue without waiting." }],
		details: { id },
	};
}

/**
 * Writes one file of the protocol, creating its directory first. The parent makes the directories
 * of a run before it starts a child, but a question that cannot be written is lost without a
 * trace, so the child does not rely on that.
 */
async function writeProtocolFile(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeJsonFile(path, value);
}

/** What a call of `workflow_ask` says, in the shape the parent reads a question or a note back in. */
function said(config: ChildConfig, params: AskParams, id: string, askedAt: number) {
	return {
		id,
		askId: config.askId,
		agent: config.agentKey,
		question: params.question,
		evidence: params.evidence ?? "",
		askedAt,
	};
}

/** Waits for the answer to a question until the file is there or the run is aborted. */
async function waitForAnswer(answerPath: string, signal: AbortSignal | undefined, pollMs: number): Promise<Answer> {
	while (signal?.aborted !== true) {
		const answer = await readAnswer(answerPath);
		if (answer !== undefined) {
			return answer;
		}
		try {
			await delay(pollMs, undefined, { signal });
		} catch {
			break;
		}
	}
	return {
		ok: false,
		message:
			"The run was stopped before the main agent answered. Do not ask again: proceed on your best judgment and say that you did in your answer.",
	};
}

/**
 * The answer in a file: `undefined` while the file is not there yet. A file that is there but
 * cannot be read is reported, not waited for, because it will not change by itself.
 */
async function readAnswer(answerPath: string): Promise<Answer | undefined> {
	let text: string;
	try {
		text = await readFile(answerPath, "utf8");
	} catch {
		return undefined;
	}
	let answer: unknown;
	try {
		answer = JSON.parse(text)?.answer;
	} catch {
		// Read as what it is below: a file that is not the JSON an answer is written as.
	}
	if (typeof answer === "string") {
		return { ok: true, answer };
	}
	return {
		ok: false,
		message: "The answer of the main agent could not be read. Proceed on your best judgment and say that you did in your answer.",
	};
}

function failure(message: string, id?: string): AgentToolResult<ProtocolDetails> {
	return { content: [{ type: "text", text: message }], details: { id }, isError: true };
}

/** A number with the noun it counts, in the singular when there is one: `1 question`, `3 questions`. */
function count(n: number, noun: string): string {
	return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function warn(message: string): void {
	process.stderr.write(`pi-subflow: the tools of a subagent are not registered, because ${message}.\n`);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
