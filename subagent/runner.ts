/**
 * The subagent runner: one pi child process per ask, driven over the RPC mode of pi.
 *
 * An ask starts a child, waits until it has loaded its session, sends the instructions as one
 * prompt, and reads the records the child writes until its run settles. What the child reports
 * along the way becomes events: its tool calls, the text of its reply, its usage, a question it
 * asks, a note it leaves. Questions and notes are files the child writes into the run directory,
 * which the runner looks for while the ask runs. The report of the tools the child has is a file
 * too: held against the tools the child was asked for, it becomes one note about those it lacks.
 *
 * The runner decides nothing beyond its own process. Whether a transient provider error is worth
 * another attempt is for the driver. The answer of a typed ask, though, is held against its schema
 * here, on every path it can arrive by, so a malformed answer is one failed ask and never a value
 * the script trips over. Whatever ends an ask, the child is gone and every timer is cleared by the
 * time `ask` resolves, and `ask` always resolves: it never rejects. Nothing waits for a child for
 * good: one that reports nothing at its start, or that does not leave when its stdin is closed, is
 * killed after a grace.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import type { JsonAgentSessionEvent, RpcCommand, RpcResponse } from "@earendil-works/pi-coding-agent";

import type { JsonSchema } from "../compiler/schema.ts";
// The validator is imported directly: compiler/schema.ts re-exports the TypeScript-backed schema
// reader, whose load would pull the compiler into every session start.
import { validateSchema } from "../compiler/schema-validate.ts";
import { DEFAULT_SETTINGS, type WorkflowSettings } from "../settings.ts";
import type { QuestionRecord, UsageTotals } from "../types.ts";
import { classifyProviderError } from "./errors.ts";
import {
	ANSWERS_DIRECTORY,
	type AskRequest,
	askDirectory,
	buildInvocation,
	effectiveTools,
	findSessionFile,
	formatInstructions,
	type Invocation,
	NOTES_DIRECTORY,
	PROTOCOL_TOOLS,
	QUESTIONS_DIRECTORY,
	RESULT_FILE,
	relocateSession,
	runDirectoryOf,
	STDERR_FILE,
	sessionIdOf,
	TOOLS_FILE,
	writeAskFiles,
	writeJsonFile,
} from "./invocation.ts";

/** What one ask is. It lives with the files of an ask and is exported here too, because the driver takes it from the runner. */
export type { AskRequest } from "./invocation.ts";

/** The code of a failure the script can catch, in the outcome of an ask. */
export type AskErrorCode = "AgentFailed" | "ResultValidation" | "BudgetExceeded" | "Cancelled" | "ProviderError" | "Transient";

/** Token, cost, and turn totals of one ask, with the tool calls it made. */
export interface AskUsage extends UsageTotals {
	/**
	 * Tool calls of working tools this attempt of the ask made; the two protocol tools are not
	 * counted. What an attempt reports is what it spent alone: the driver keeps the sum over the
	 * attempts of the ask and hands it to the next one as `toolCallsUsed`.
	 */
	toolCalls: number;
}

/** What a running ask reports to the driver as it goes. */
export type AskEvent =
	| { type: "activity"; activity: string }
	| { type: "text"; delta: string }
	/** The tail of what the subagent writes once it makes no tool call: its thinking, or its reply. */
	| { type: "writing"; kind: "thinking" | "text"; tail: string }
	| { type: "usage"; usage: AskUsage }
	| { type: "waiting-provider"; message?: string }
	| { type: "note"; agent: string; message: string }
	| { type: "question"; question: Omit<QuestionRecord, "answeredAt" | "answer"> }
	| { type: "touched"; touched: "read" | "write" };

/** How much of the workspace an ask touched: nothing, files it only read, or files it changed. */
export type Touched = "none" | "read" | "write";

/** How an ask ended: with its answer, or with the code the script can catch and a message. */
export type AskOutcome =
	| { ok: true; value: unknown; text: string; usage: AskUsage; touched: Touched; sessionFile: string }
	| { ok: false; code: AskErrorCode; message: string; usage: AskUsage; touched: Touched };

/** What the driver asks of the subagents of a run. */
export interface SubagentRunner {
	/** Runs one ask and ends when its child is gone. Never rejects. */
	ask(request: AskRequest, onEvent: (event: AskEvent) => void, signal: AbortSignal): Promise<AskOutcome>;
	/** Sends a message to the running ask. `false` when no ask of that id is running that could still take one, so the driver holds the message for its next ask. */
	steer(askId: string, message: string, mode: "steer" | "follow_up"): Promise<boolean>;
	/** Answers a question a running ask asked. `false` when no ask of that id is running. */
	answer(askId: string, questionId: string, message: string): Promise<boolean>;
	/** Where the files of an ask go, when a test wants them somewhere else. Omitted is `<runDir>/asks/<askId>`. */
	createAskDir?(runDir: string, askId: string): string;
}

/** What a test, or a session with other needs, changes about how children are started and watched. */
export interface RunnerOverrides {
	/** The executable and the arguments that replace `pi` on the command line, such as `[process.execPath, "fake-pi.mjs"]`. */
	piCommand?: string[];
	/** The child extension pi loads. Omitted is the one of this package. */
	childExtensionPath?: string;
	/** How often a running ask is looked for a question or a note. Omitted is `QUESTION_POLL_MS`. */
	pollMs?: number;
	/** How long the pipes of a child that exited are given before they are destroyed, when a process it started holds them open. Omitted is `CLOSE_GRACE_MS`. */
	closeGraceMs?: number;
	/** How long a child whose stdin was closed may take to leave before it is killed, whether it settled or failed at its start. Omitted is `EXIT_GRACE_MS`. */
	exitGraceMs?: number;
	/** How long an ask is given to end at the latest once its child has exited. Omitted is `EXIT_DEADLINE_MS`. */
	exitDeadlineMs?: number;
	/** How long a child is given to report its state, and then to say whether it took the prompt, each once. Omitted is `STARTUP_TIMEOUT_MS`. */
	startupTimeoutMs?: number;
	/** The settings of the session: the tools a subagent starts with and the extensions it loads. Omitted is the defaults. */
	settings?: WorkflowSettings;
}

/** How often the runner looks for a question or a note of a running ask. */
export const QUESTION_POLL_MS = 500;

/**
 * How long a child is given to report its state, and then to say whether it took the prompt. A
 * child that says nothing in that time fails the ask with what it did not report, for without it a child that hangs while loading would hold the ask until its time limit,
 * and for good when it has none.
 */
export const STARTUP_TIMEOUT_MS = 30_000;

/** How long a child whose stdin was closed may take to leave before it is killed. */
const EXIT_GRACE_MS = 5_000;

/** How long a child that exited may keep its pipes held open by a process it started before its streams are destroyed. */
const CLOSE_GRACE_MS = 500;

/** How long an ask may take to end at the latest once its child has exited, even when its close is never reported. */
const EXIT_DEADLINE_MS = 5_000;

/** How long a child that was told to abort may take to settle before it is sent SIGTERM. */
const ABORT_GRACE_MS = 2_000;

/** How long a child that was sent SIGTERM may take to exit before it is sent SIGKILL. */
const KILL_GRACE_MS = 5_000;

/** How much of what a child wrote to stderr is kept, counted from its end, in characters. */
const STDERR_TAIL_LENGTH = 64 * 1024;

/** How long the activity of a step is, the name of the tool included. */
const ACTIVITY_LENGTH = 120;

/** How much of what a subagent writes the panel is shown, and after how many characters a new tail is reported. */
const WRITING_TAIL_LENGTH = 120;
const WRITING_REPORT_CHARS = 40;

/** The ids of the two commands whose answer the runner waits for. */
const STATE_COMMAND_ID = "pi-subflow-state";
const PROMPT_COMMAND_ID = "pi-subflow-prompt";

/** The working tools that only read the workspace; every other one counts as a write. */
const READ_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

const TOUCHED_RANK: Record<Touched, number> = { none: 0, read: 1, write: 2 };

/** The argument of a tool call that says what it works on, for the tools that have such an argument. */
const PRIMARY_ARGUMENTS = ["command", "path", "pattern", "query", "file_path", "url"];

/** The file name an answer may be written under: an id, which is never a path. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The key of the report of the tools among the files a tracker has raised. */
const TOOLS_KEY = "tools";

/** The tools of MCP that reach every server, which pi names without the prefix of a server. */
const MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set([
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

const CANCELLED_BEFORE_START = "The ask was cancelled before its subagent started.";

/** An ask the driver can still reach while its child runs. */
interface RunningAsk {
	/** Writes a command to the child. `false` when the child can no longer take one. */
	send: (command: RpcCommand) => boolean;
	answersDir: string;
	/** Whether the run of the child is still going: once it settled or is being ended, a message or an answer would reach nobody who could act on it. */
	isLive: () => boolean;
}

/** Why the runner itself ends the child before its run settled. */
type Stop = "cancelled" | "timeout" | "failed";

/** What one child reported, kept as it comes in. */
interface AskState {
	usage: AskUsage;
	touched: Touched;
	/** The text of the last assistant message that made no tool call. */
	finalText: string;
	stopReason?: string;
	errorMessage?: string;
	/** The session file of the agent, as the child reported it once it had loaded it. */
	sessionFile?: string;
	settled: boolean;
	settledAborted: boolean;
}

/** What is known once the child of an ask is gone, from which its outcome is read. */
interface RunEnd {
	request: AskRequest;
	askDir: string;
	state: AskState;
	listenerError: Error | undefined;
	stop: Stop | undefined;
	spawnError: Error | undefined;
	protocolError: string | undefined;
	/**
	 * Whether the ask had to be ended at its deadline once the child was gone, while a process it
	 * started may still have been holding its pipes: the one case in which they were held for sure.
	 */
	pipesHeld: boolean;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stderrTail: string;
}

/** A question or a note the child wrote, as far as the runner can trust it. */
interface ProtocolFile {
	id?: unknown;
	askId?: unknown;
	agent?: unknown;
	question?: unknown;
	evidence?: unknown;
	askedAt?: unknown;
}

/** Reads what one child writes and keeps what matters for its ask. */
interface Tracker {
	state: AskState;
	/** The error a listener of the driver threw, which ends the ask as a failure. */
	readonly listenerError: Error | undefined;
	/** Reads one session event. */
	onSessionEvent(event: JsonAgentSessionEvent): void;
	/** Raises every question and note the child wrote since the last look, each once. */
	lookForFiles(): Promise<void>;
	/** Waits for a look that is going on, then looks once more. */
	finalLook(): Promise<void>;
}

/** What the tracker holds the tools of the child against: what it was asked for, and where the child reports what it has. */
interface ToolWatch {
	/** The working tools the child was started with. */
	askedFor: readonly string[];
	/** The file the child extension writes the names of the tools it has to, once it loaded. */
	report: string;
}

/** What `driveChild` needs, which `createSubagentRunner` knows. */
interface DriveOptions {
	request: AskRequest;
	askDir: string;
	invocation: Invocation;
	/** The working tools the child was started with, without the two of the protocol. */
	tools: readonly string[];
	onEvent: (event: AskEvent) => void;
	signal: AbortSignal;
	pollMs: number;
	closeGraceMs: number;
	exitGraceMs: number;
	exitDeadlineMs: number;
	startupTimeoutMs: number;
	running: Map<string, RunningAsk>;
}

/** An assistant message as pi reports it in `message_end`. */
type AssistantMessage = Extract<Extract<JsonAgentSessionEvent, { type: "message_end" }>["message"], { role: "assistant" }>;

/**
 * The runner of a session: it starts one pi child per ask and keeps the running ones reachable
 * for steering and for answers.
 */
export function createSubagentRunner(overrides: RunnerOverrides = {}): SubagentRunner {
	const settings = overrides.settings ?? DEFAULT_SETTINGS;
	const pollMs = overrides.pollMs ?? QUESTION_POLL_MS;
	const command = overrides.piCommand;
	const driver = command !== undefined && command.length > 0 ? { command: command[0], prefix: command.slice(1) } : undefined;
	const running = new Map<string, RunningAsk>();

	/** The running ask of an id, while its child can still be reached. */
	const liveAsk = (askId: string): RunningAsk | undefined => {
		const ask = running.get(askId);
		return ask?.isLive() === true ? ask : undefined;
	};

	const runner: SubagentRunner = {
		async ask(request, onEvent, signal) {
			if (signal.aborted) {
				return { ok: false, code: "Cancelled", message: CANCELLED_BEFORE_START, usage: emptyUsage(), touched: "none" };
			}
			try {
				const askDir =
					runner.createAskDir?.(runDirectoryOf(request), request.askId) ?? askDirectory(runDirectoryOf(request), request.askId);
				await mkdir(askDir, { recursive: true });
				await writeAskFiles(request, askDir);
				// An agent that moved to another directory, as an amend makes a worktree agent move, keeps its conversation.
				await relocateSession(request);
				const tools = effectiveTools(request, settings);
				const invocation = buildInvocation(
					request,
					{
						tools,
						excluded: settings.childExcludeTools,
						childExtensions: settings.childExtensions,
						childExtensionPath: overrides.childExtensionPath,
						askDir,
					},
					driver,
				);
				return await driveChild({
					request,
					askDir,
					invocation,
					tools,
					onEvent,
					signal,
					pollMs,
					closeGraceMs: overrides.closeGraceMs ?? CLOSE_GRACE_MS,
					exitGraceMs: overrides.exitGraceMs ?? EXIT_GRACE_MS,
					exitDeadlineMs: overrides.exitDeadlineMs ?? EXIT_DEADLINE_MS,
					startupTimeoutMs: overrides.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
					running,
				});
			} catch (error) {
				// Only the preparation of the ask can end here: once a child is started, its own errors are read from its
				// records and its exit, never thrown. So the ask is reported, not thrown, and nothing is left running.
				return {
					ok: false,
					code: "AgentFailed",
					message: `The ask could not be run: ${messageOf(error)}`,
					usage: emptyUsage(),
					touched: "none",
				};
			}
		},

		steer(askId, message, mode) {
			return Promise.resolve(liveAsk(askId)?.send({ type: mode, message }) === true);
		},

		async answer(askId, questionId, message) {
			const ask = liveAsk(askId);
			if (ask === undefined || !SAFE_ID.test(questionId)) {
				return false;
			}
			await mkdir(ask.answersDir, { recursive: true });
			await writeJsonFile(join(ask.answersDir, `${questionId}.json`), {
				id: questionId,
				answer: message,
				answeredAt: Date.now(),
			});
			return true;
		},
	};

	return runner;
}

/**
 * Keeps what one child reports for its ask: the usage and the text of its messages, what it
 * touched, and the questions and notes it wrote as files. It holds the tools
 * the child says it has against the tools it was asked for.
 *
 * `onFailure` is called when a listener of the driver throws: that must fail this one ask and
 * must never reach the session that runs it.
 */
async function createTracker(
	request: AskRequest,
	onEvent: (event: AskEvent) => void,
	onFailure: (error: Error) => void,
	tools: ToolWatch,
): Promise<Tracker> {
	const runDir = runDirectoryOf(request);
	const questionsDir = join(runDir, QUESTIONS_DIRECTORY);
	const answersDir = join(runDir, ANSWERS_DIRECTORY);
	const notesDir = join(runDir, NOTES_DIRECTORY);
	const state: AskState = { usage: emptyUsage(), touched: "none", finalText: "", settled: false, settledAborted: false };
	let listenerError: Error | undefined;
	let looking: Promise<void> | undefined;

	// The child and this runner both write into these, so they exist before either can.
	await Promise.all([questionsDir, answersDir, notesDir].map((directory) => mkdir(directory, { recursive: true })));
	// A question of an earlier attempt of the same ask is still on disk; it must not be raised again.
	const seen = new Set<string>();
	for (const [directory, kind] of [
		[questionsDir, "question"],
		[notesDir, "note"],
	] as const) {
		for (const name of await jsonFiles(directory)) {
			seen.add(`${kind}:${name}`);
		}
	}

	const emit = (event: AskEvent): void => {
		if (listenerError !== undefined) {
			return;
		}
		try {
			onEvent(event);
		} catch (error) {
			listenerError = error instanceof Error ? error : new Error(String(error));
			onFailure(listenerError);
		}
	};
	// What the subagent writes once it makes no tool call, as the panel is shown it: a tool call ends it.
	let writing: WritingTail | undefined;

	function onAssistantMessage(message: AssistantMessage): void {
		const usage: Record<string, unknown> = isRecord(message.usage) ? message.usage : {};
		const cost: Record<string, unknown> = isRecord(usage.cost) ? usage.cost : {};
		const blocks: Record<string, unknown>[] = Array.isArray(message.content) ? message.content.map(asRecord) : [];
		const { usage: totals } = state;
		// Every assistant message counts, whatever stopped it: the provider was paid for each.
		totals.turns += 1;
		totals.input += count(usage.input);
		totals.output += count(usage.output);
		totals.cacheRead += count(usage.cacheRead);
		totals.cacheWrite += count(usage.cacheWrite);
		totals.cost += count(cost.total);
		state.stopReason = message.stopReason;
		state.errorMessage = message.errorMessage;
		// The final text is the text of the last assistant message that made no tool call.
		if (!blocks.some((block) => block.type === "toolCall")) {
			state.finalText = blocks
				.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
				.join("");
		}
		emit({ type: "usage", usage: { ...totals } });
	}

	function onToolStart(toolName: string, args: Record<string, unknown>): void {
		emit({ type: "activity", activity: formatActivity(toolName, args) });
		// A tool call is what the step does now; the thought that led to it is behind it.
		writing = undefined;
		// The two protocol tools touch nothing in the workspace, so they decide nothing here.
		if (PROTOCOL_TOOLS.includes(toolName)) {
			return;
		}
		state.usage.toolCalls += 1;
		const touched: Touched = READ_TOOLS.has(toolName) ? "read" : "write";
		if (TOUCHED_RANK[touched] > TOUCHED_RANK[state.touched]) {
			state.touched = touched;
			emit({ type: "touched", touched });
		}
	}

	function onSessionEvent(event: JsonAgentSessionEvent): void {
		switch (event.type) {
			case "message_update": {
				// A record of a known type may come in any shape a broken child makes of it; whatever it does
				// not carry as the protocol says is ignored, the way an unknown type is.
				const update = asRecord(event.assistantMessageEvent);
				const kind = update.type === "thinking_delta" ? "thinking" : update.type === "text_delta" ? "text" : undefined;
				if (kind !== undefined) {
					const delta = textOf(update.delta);
					if (delta === undefined) return;
					// The reply keeps its stream of deltas, and both kinds build the tail the panel shows.
					if (kind === "text") emit({ type: "text", delta });
					const fresh = writing === undefined || writing.kind !== kind;
					writing = withDelta(writing, kind, delta);
					if (fresh || writing.unreported >= WRITING_REPORT_CHARS) {
						writing = { ...writing, unreported: 0 };
						emit({ type: "writing", kind: writing.kind, tail: writing.tail });
					}
					return;
				}
				// The block ended: what the last deltas added is reported before the tail would go stale.
				if ((update.type === "text_end" || update.type === "thinking_end") && writing !== undefined && writing.unreported > 0) {
					writing = { ...writing, unreported: 0 };
					emit({ type: "writing", kind: writing.kind, tail: writing.tail });
				}
				return;
			}
			case "message_end": {
				const message = asRecord(event.message);
				if (message.role === "assistant") {
					onAssistantMessage(asRecord(message) as unknown as AssistantMessage);
					// The message ended: the block a later one starts is a tail of its own, not the end of this.
					writing = undefined;
				}
				return;
			}
			case "tool_execution_start": {
				if (!isSayingSomething(event.toolName)) {
					return;
				}
				onToolStart(event.toolName, asRecord(event.args));
				return;
			}
			case "auto_retry_start": {
				const message = textOf(event.errorMessage);
				// The attempt ended and another starts: what it wrote is not the tail of the one that comes.
				writing = undefined;
				emit(message === undefined ? { type: "waiting-provider" } : { type: "waiting-provider", message });
				return;
			}
			default: {
				return;
			}
		}
	}

	/** Looks once for a question or a note that was not there at the last look, and for the report of the tools. */
	async function look(): Promise<void> {
		await lookForTools();
		for (const [directory, kind] of [
			[questionsDir, "question"],
			[notesDir, "note"],
		] as const) {
			for (const name of await jsonFiles(directory)) {
				const key = `${kind}:${name}`;
				if (seen.has(key)) {
					continue;
				}
				const file = await readProtocolFile(join(directory, name));
				// A file that is not complete yet is looked at again; one of another ask is left alone.
				if (file === undefined || file.askId !== request.askId) {
					continue;
				}
				seen.add(key);
				const agent = textOf(file.agent) ?? request.agentKey;
				const question = textOf(file.question) ?? "";
				const evidence = textOf(file.evidence) ?? "";
				if (kind === "question") {
					emit({
						type: "question",
						question: {
							id: textOf(file.id) ?? name.slice(0, -".json".length),
							askId: request.askId,
							agent,
							question,
							evidence,
							askedAt: count(file.askedAt) || Date.now(),
						},
					});
				} else {
					emit({ type: "note", agent, message: evidence === "" ? question : `${question} Evidence: ${evidence}` });
				}
			}
		}
	}

	/**
	 * Says once, as a note for the log, which tools the child was asked for it does not have. pi
	 * drops a name it does not know without a word, so the child extension reports the tools it
	 * has once it loaded, and this reads that report. Until a whole one is
	 * there nothing is said; one that names no tools says nothing either.
	 */
	async function lookForTools(): Promise<void> {
		if (seen.has(TOOLS_KEY)) {
			return;
		}
		let report: unknown;
		try {
			report = JSON.parse(await readFile(tools.report, "utf8"));
		} catch {
			// The child wrote no report yet, or not a whole one: the next look reads it.
			return;
		}
		seen.add(TOOLS_KEY);
		if (!isRecord(report) || !Array.isArray(report.tools)) {
			return;
		}
		const lacking = toolsTheChildLacks(tools.askedFor, report.tools.filter(isSayingSomething), request.mcp);
		if (lacking.length > 0) {
			emit({ type: "note", agent: request.agentKey, message: lackingToolsNote(lacking) });
		}
	}

	/** Looks unless a look is going on, so two looks never raise the same file. */
	const lookForFiles = (): Promise<void> => {
		looking ??= look().finally(() => {
			looking = undefined;
		});
		return looking;
	};

	const finalLook = async (): Promise<void> => {
		while (looking !== undefined) {
			await looking;
		}
		await look();
	};

	return {
		state,
		get listenerError() {
			return listenerError;
		},
		onSessionEvent,
		lookForFiles,
		finalLook,
	};
}

/**
 * Starts the child of one ask, reads it until it is gone, and says how the ask ended. The
 * directories of the run exist and hold nothing of this ask when the child starts. Gone is the
 * close of the child, which a process that kept its pipes open may hold back past the exit: the
 * streams are let go after a short wait, and at a deadline past the exit the ask ends however the
 * run went.
 */
async function driveChild(options: DriveOptions): Promise<AskOutcome> {
	const { request, askDir, invocation, signal, pollMs, closeGraceMs, exitGraceMs, exitDeadlineMs, startupTimeoutMs, running } =
		options;
	const answersDir = join(runDirectoryOf(request), ANSWERS_DIRECTORY);
	// A directory that is gone would make the spawn fail with an error that blames the executable.
	const directory = await directoryProblem(request.cwd);
	if (directory !== undefined) {
		return {
			ok: false,
			code: "AgentFailed",
			message: `The subagent could not be started: its working directory ${directory}: ${request.cwd}.`,
			usage: emptyUsage(),
			touched: "none",
		};
	}
	const tracker = await createTracker(request, options.onEvent, () => stopChild("failed"), {
		askedFor: options.tools,
		report: join(askDir, TOOLS_FILE),
	});

	let child: ChildProcess;
	try {
		child = spawn(invocation.command, invocation.args, {
			cwd: request.cwd,
			env: invocation.env,
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
		});
	} catch (error) {
		return {
			ok: false,
			code: "AgentFailed",
			message: `The subagent could not be started: ${messageOf(error)}`,
			usage: emptyUsage(),
			touched: "none",
		};
	}
	const { stdin, stdout, stderr } = child;
	if (stdin === null || stdout === null || stderr === null) {
		child.kill("SIGKILL");
		return {
			ok: false,
			code: "AgentFailed",
			message: "The subagent could not be started with piped streams.",
			usage: emptyUsage(),
			touched: "none",
		};
	}
	// The functions below are hoisted, so they name a stream that is not null by its type instead of relying on the check above.
	const input = stdin;
	const output = stdout;
	const errors = stderr;

	const timers = new Set<ReturnType<typeof setTimeout>>();
	// The timers the exit of the child arms, which only the end of the ask stops: the settling of the
	// run leaves them alone, for they are what ends the ask when the close of the child never comes.
	const exitTimers = new Set<ReturnType<typeof setTimeout>>();
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let exited = false;
	let pipesHeld = false;
	let spawnError: Error | undefined;
	let protocolError: string | undefined;
	let stop: Stop | undefined;
	/** The time the child has left to say what the start of the ask still waits for. */
	let startupTimer: ReturnType<typeof setTimeout> | undefined;
	let stdoutBuffer = "";
	let stderrTail = "";
	let resolveClosed = (): void => {};
	const closed = new Promise<void>((resolve) => {
		resolveClosed = resolve;
	});

	function clearTimers(): void {
		if (pollTimer !== undefined) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
		for (const timer of timers) {
			clearTimeout(timer);
		}
		timers.clear();
		for (const timer of exitTimers) {
			clearTimeout(timer);
		}
		exitTimers.clear();
	}

	function isLive(): boolean {
		// A child that is being ended takes nothing: its abort has gone out and no run of it will act
		// on a message, so a steer or an answer for it is refused as for a child that is gone.
		return stop === undefined && !tracker.state.settled && child.exitCode === null && child.signalCode === null;
	}

	function send(command: RpcCommand): boolean {
		if (input.destroyed || input.writableEnded) {
			return false;
		}
		try {
			input.write(`${JSON.stringify(command)}\n`);
			return true;
		} catch {
			// A pipe that closed under the write fails here; the exit of the child is what ends the ask.
			return false;
		}
	}

	/** Lets the pipes of the child go: a process it started may still hold them, and the close they hold back is what the ask waits for. */
	function destroyStreams(): void {
		input.destroy();
		output.destroy();
		errors.destroy();
	}

	/**
	 * Ends the child the way pi leaves on its own, by the end of its stdin, and kills it when it has
	 * not left by the grace: without that, a child that ignores the end of its input would hold the
	 * ask for as long as it lives.
	 */
	function letGo(): void {
		if (input.destroyed || input.writableEnded) {
			return;
		}
		input.end();
		timers.add(setTimeout(() => child.kill("SIGKILL"), exitGraceMs));
	}

	/**
	 * Gives the child the time of the startup barrier to say what the ask waits for: first its
	 * state, then whether it took the prompt. A child that says nothing in
	 * that time fails the ask with what it did not report, and is stopped like any other.
	 */
	function awaitStartup(owed: "state" | "prompt"): void {
		clearTimeout(startupTimer);
		startupTimer = setTimeout(() => {
			if (stop !== undefined || tracker.state.settled || exited) {
				return;
			}
			const what = owed === "state" ? "report its state" : "say whether it took the prompt";
			protocolError = `pi did not ${what} within ${startupTimeoutMs} ms of being ${owed === "state" ? "asked" : "given it"}, so it was stopped.`;
			stopChild("failed");
		}, startupTimeoutMs);
		timers.add(startupTimer);
	}

	/** The barrier of the start was passed, or failed for good: nothing more is waited for. */
	function endStartupWait(): void {
		clearTimeout(startupTimer);
		startupTimer = undefined;
	}

	/** Tells the child to end its run, and escalates to signals when it does not. */
	function stopChild(why: Stop): void {
		if (stop !== undefined) {
			return;
		}
		stop = why;
		if (tracker.state.settled || exited) {
			return;
		}
		send({ type: "abort" });
		timers.add(
			setTimeout(() => {
				if (exited) {
					return;
				}
				child.kill("SIGTERM");
				timers.add(
					setTimeout(() => {
						if (!exited) {
							child.kill("SIGKILL");
						}
					}, KILL_GRACE_MS),
				);
			}, ABORT_GRACE_MS),
		);
	}

	/** The run settled: nothing can come for this ask any more, so the child is let go and given time to exit. */
	function settle(aborted: boolean): void {
		if (tracker.state.settled) {
			return;
		}
		tracker.state.settled = true;
		tracker.state.settledAborted = aborted;
		// The time limit and the stop ladder have nothing left to stop. The timers of the exit stay armed:
		// they are what ends the ask if a process the child started holds its close back. The look for
		// files goes on until the child is gone.
		for (const timer of timers) {
			clearTimeout(timer);
		}
		timers.clear();
		endStartupWait();
		// pi exits when its stdin is closed, which is why that is done only now that nothing is left to settle.
		letGo();
	}

	function keepStderr(text: string): void {
		stderrTail = `${stderrTail}${text}`.slice(-STDERR_TAIL_LENGTH);
	}

	function consume(line: string): void {
		const text = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (text.trim() === "") {
			return;
		}
		let record: unknown;
		try {
			record = JSON.parse(text);
		} catch {
			// Not a record. It is kept with the stderr of a child that talks on the wrong stream.
			keepStderr(`${text}\n`);
			return;
		}
		if (!isRecord(record)) {
			return;
		}
		if (record.type === "response") {
			onResponse(record as unknown as RpcResponse);
		} else if (record.type === "agent_settled") {
			settle(record.aborted === true);
		} else if (record.type === "extension_error") {
			// An RPC record that is not a session event, and the one sign that the child extension itself failed.
			keepStderr(`extension error in ${textOf(record.event) ?? "a handler"}: ${textOf(record.error) ?? "no message"}\n`);
		} else {
			tracker.onSessionEvent(record as unknown as JsonAgentSessionEvent);
		}
	}

	function onResponse(response: RpcResponse): void {
		if (!response.success) {
			const error = textOf(response.error) ?? "no message";
			// Only the two commands the start of the ask waits for can fail it. A steering message or an
			// abort that pi refuses is no reason to end a run that may be going well: the refusal is kept
			// with the stderr, and the ask goes on.
			if (response.id !== STATE_COMMAND_ID && response.id !== PROMPT_COMMAND_ID) {
				keepStderr(`pi refused the ${textOf(response.command) ?? "command"} command: ${error}\n`);
				return;
			}
			protocolError =
				response.id === STATE_COMMAND_ID ? `pi did not report its state: ${error}` : `pi did not take the prompt: ${error}`;
			endStartupWait();
			letGo();
			return;
		}
		// The data of an answer is read as a record first: an answer without the data of its kind answers nothing.
		const data = asRecord((response as { data?: unknown }).data);
		if (response.id === STATE_COMMAND_ID && response.command === "get_state") {
			// A child the runner is ending because the ask failed gets no prompt.
			if (stop === "failed") {
				return;
			}
			tracker.state.sessionFile = textOf(data.sessionFile);
			// The child is up, so its report of the tools it has is written, when it writes one: a look now
			// lets the note about a tool it lacks go out with the start of the ask and not at the next look.
			void tracker.lookForFiles();
			// The session is loaded: the instructions can go in, and the child now owes their answer.
			awaitStartup("prompt");
			send({ id: PROMPT_COMMAND_ID, type: "prompt", message: formatInstructions(request) });
			return;
		}
		if (response.id === PROMPT_COMMAND_ID && response.command === "prompt") {
			// The barrier of the start is passed: what the child does from here is its run, which the time limit bounds.
			endStartupWait();
			if (data.disposition === "handled") {
				protocolError = "pi handled the prompt without starting a run.";
				letGo();
			}
		}
	}

	const onAbort = (): void => stopChild("cancelled");
	child.on("error", (error) => {
		// A child that could not be spawned reports it here, has no pid, and is followed by `close`.
		if (child.pid === undefined) {
			spawnError = error;
		}
	});
	child.on("exit", () => {
		exited = true;
		// A process the child started may keep its pipes open past the exit, so the close the ask waits
		// for never comes on its own: after a short grace the streams are destroyed, which makes the
		// close come, and at the deadline the ask ends however the run went. Only the deadline marks
		// the pipes as held: a close that arrives past the grace may be an honest one of a slow flush,
		// and a message that claimed the pipes were held anyway would say what nobody knows.
		exitTimers.add(
			setTimeout(() => {
				destroyStreams();
			}, closeGraceMs),
		);
		exitTimers.add(
			setTimeout(() => {
				pipesHeld = true;
				destroyStreams();
				resolveClosed();
			}, exitDeadlineMs),
		);
	});
	child.on("close", () => {
		exited = true;
		resolveClosed();
	});
	// A write that fails because the child closed its end is not an error of the ask: its exit ends the ask.
	input.on("error", () => {
		// Nothing to do: the exit of the child is what is waited for.
	});
	stdout.setEncoding("utf8");
	// Split on the line feed only: a paragraph separator inside a JSON string does not end a record.
	stdout.on("data", (chunk: string) => {
		stdoutBuffer += chunk;
		for (let end = stdoutBuffer.indexOf("\n"); end !== -1; end = stdoutBuffer.indexOf("\n")) {
			const line = stdoutBuffer.slice(0, end);
			stdoutBuffer = stdoutBuffer.slice(end + 1);
			try {
				consume(line);
			} catch {
				// A record that cannot be read is kept with the stderr, like a line that is no record at all:
				// one broken record must not end the session through a throw in this listener.
				keepStderr(`${line}\n`);
			}
		}
	});
	stderr.setEncoding("utf8");
	stderr.on("data", keepStderr);

	running.set(request.askId, { send, answersDir, isLive });

	const { timeoutMs } = request;
	if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
		timers.add(setTimeout(() => stopChild("timeout"), timeoutMs));
	}
	signal.addEventListener("abort", onAbort, { once: true });
	pollTimer = setInterval(() => void tracker.lookForFiles(), pollMs);
	void tracker.lookForFiles();
	// The startup barrier: the pipe holds the command until the child reads it, and its answer says the session is loaded.
	awaitStartup("state");
	send({ id: STATE_COMMAND_ID, type: "get_state" });
	if (signal.aborted) {
		onAbort();
	}

	await closed;

	signal.removeEventListener("abort", onAbort);
	running.delete(request.askId);
	exited = true;
	clearTimers();
	// A question or a note written after the last look is still raised, once.
	await tracker.finalLook();
	await writeStderrLog(join(askDir, STDERR_FILE), stderrTail);
	return outcomeOf({
		request,
		askDir,
		state: tracker.state,
		listenerError: tracker.listenerError,
		stop,
		spawnError,
		protocolError,
		pipesHeld,
		exitCode: child.exitCode,
		signal: child.signalCode,
		stderrTail,
	});
}

/** Reads how an ask ended from what is known once its child is gone. */
async function outcomeOf(end: RunEnd): Promise<AskOutcome> {
	const { request, state } = end;
	const usage = state.usage;
	const touched = state.touched;
	const failure = (code: AskErrorCode, message: string): AskOutcome => ({ ok: false, code, message, usage, touched });
	const withStderr = (message: string): string =>
		end.stderrTail.trim() === "" ? message : `${message}\nWhat the subagent last wrote to stderr:\n${end.stderrTail.trimEnd()}`;
	const result = request.result;
	const typed = result.kind === "json";

	const sessionFile = await sessionFileOf(end);
	const succeeded = (value: unknown): AskOutcome => ({ ok: true, value, text: state.finalText, usage, touched, sessionFile });

	// A result that was submitted counts whatever the abort says: submitting one aborts the run by
	// design, so the answer is read before any stop is classified, and a complete submission is not
	// lost to a time limit or a cancel that raced it. It is held against the schema of the ask here
	// as well, so a malformed answer fails the ask instead of reaching the script.
	if (typed) {
		const submitted = await readSubmitted(join(end.askDir, RESULT_FILE));
		if (submitted !== undefined) {
			const problem = schemaProblemOf(submitted, result.schema);
			if (problem === undefined) {
				return succeeded(submitted);
			}
			return failure("ResultValidation", `The answer did not match the schema: ${problem}.`);
		}
	}

	// Why the runner itself stopped the child comes first: the driver already knows the ask did not finish.
	if (end.stop === "timeout") {
		return failure(
			"BudgetExceeded",
			`The ask ran out of time: its limit is ${request.timeoutMs} ms, and its subagent was stopped.`,
		);
	}
	if (end.stop === "cancelled") {
		return failure("Cancelled", "The ask was cancelled and its subagent was stopped.");
	}
	if (end.listenerError !== undefined) {
		return failure("AgentFailed", `The ask failed in a listener of its events: ${end.listenerError.message}`);
	}
	if (end.spawnError !== undefined) {
		return failure("AgentFailed", `The subagent could not be started: ${end.spawnError.message}`);
	}
	if (end.protocolError !== undefined) {
		return failure("AgentFailed", withStderr(end.protocolError));
	}
	if (!state.settled) {
		const held = end.pipesHeld ? ", and a process it started held its pipes open until the runner let them go" : "";
		return failure("AgentFailed", withStderr(`The subagent ended before its run settled: ${describeExit(end)}${held}.`));
	}

	if (state.stopReason === "error") {
		return providerFailure(state.errorMessage ?? "", failure);
	}
	if (state.settledAborted) {
		return failure("Cancelled", "The run of the subagent was aborted before it finished.");
	}
	if (typed) {
		const parsed = parseJsonReply(state.finalText);
		if (!parsed.ok) {
			return failure(
				"ResultValidation",
				state.finalText.trim() === ""
					? "The subagent settled without submitting an answer of the requested type and without a reply."
					: `The subagent settled without submitting an answer of the requested type, and its reply is not JSON:\n${state.finalText}`,
			);
		}
		// A reply that parses is not yet an answer: it is held against the schema like a submission is.
		const problem = schemaProblemOf(parsed.value, result.schema);
		if (problem !== undefined) {
			return failure("ResultValidation", `The answer did not match the schema: ${problem}.`);
		}
		return succeeded(parsed.value);
	}
	return succeeded(state.finalText);
}

/** A final assistant message that stopped with an error: the driver decides what to do from the class of the error. */
function providerFailure(message: string, failure: (code: AskErrorCode, message: string) => AskOutcome): AskOutcome {
	const code = classifyProviderError(message) === "deterministic" ? "ProviderError" : "Transient";
	return failure(code, message === "" ? "The provider ended the run with an error and gave no message." : message);
}

/** The session file of the agent, relative to the run directory, as the child reported it or as pi named it. */
async function sessionFileOf(end: RunEnd): Promise<string> {
	const { request, state } = end;
	const file = state.sessionFile ?? (await findSessionFile(request.sessionDir, sessionIdOf(request)));
	return file === undefined ? "" : relative(runDirectoryOf(request), file);
}

/**
 * The answer a typed ask submitted, or `undefined` when nothing was submitted: the file is not
 * there yet, or holds no JSON at all. The file holds the answer itself — the result tool of the
 * child extension writes it already taken out from behind the `value` the parameters of the tool
 * wrapped it in — so it is read as it stands, and nothing unwraps it a second time. Whatever came
 * out of it is held against the schema of the ask before it becomes the answer, in `outcomeOf`.
 */
async function readSubmitted(path: string): Promise<unknown | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * The first problem a value has against the schema of a typed ask, as one line: the place of the
 * value that was rejected, then what was expected of it and what it holds instead. `undefined` when
 * the value matches, or when there is no schema to hold it against.
 */
function schemaProblemOf(value: unknown, schema: unknown): string | undefined {
	const checked = validateSchema(value, schema as JsonSchema);
	if (checked.ok) {
		return undefined;
	}
	return checked.path === "" ? checked.message : `${checked.path}: ${checked.message}`;
}

/**
 * The reply of a typed ask that submitted nothing, read as JSON once a code fence is stripped:
 * an opening line that may name a language, then the JSON, then a closing fence.
 */
function parseJsonReply(text: string): { ok: true; value: unknown } | { ok: false } {
	const trimmed = text.trim();
	if (trimmed === "") {
		return { ok: false };
	}
	const fenced = trimmed.startsWith("```") && trimmed.endsWith("```");
	const body = fenced ? trimmed.slice(3, -3).replace(/^[^\n{[]*\n?/, "") : trimmed;
	try {
		return { ok: true, value: JSON.parse(body.trim()) };
	} catch {
		return { ok: false };
	}
}

function describeExit(end: RunEnd): string {
	return end.signal === null ? `it exited with code ${end.exitCode}` : `it was killed by ${end.signal}`;
}

function emptyUsage(): AskUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, toolCalls: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A number as the wire carries it, and 0 for anything else, so one malformed record cannot make a total NaN. */
function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Why a directory cannot be the working directory of a child: it is not there, or it is not a
 * directory. `undefined` when it can be, and when the file system says nothing against it here, in
 * which case the spawn reports whatever it meets.
 */
async function directoryProblem(cwd: string): Promise<string | undefined> {
	try {
		return (await stat(cwd)).isDirectory() ? undefined : "is not a directory";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR" ? "does not exist" : undefined;
	}
}

function textOf(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** A text that is not blank: what an argument says, as opposed to an argument left empty. */
function isSayingSomething(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

/** The tools a child was asked for and does not have, of those that are there or missing once the child has loaded. */
function toolsTheChildLacks(askedFor: readonly string[], has: readonly string[], mcp: boolean): string[] {
	return askedFor.filter((name) => !has.includes(name) && isKnownOnceLoaded(name, mcp));
}

/**
 * Whether a tool a child was asked for is there or not once the child has loaded. A pattern with a
 * `*` names no one tool. The tools of an MCP server are registered only once their server
 * connected, which is after that, so they are held against nothing while the ask wants MCP; when
 * it wants none, a name of such a tool is simply missing.
 */
function isKnownOnceLoaded(name: string, mcp: boolean): boolean {
	return !name.includes("*") && !(mcp && (name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(name)));
}

/** The note for the log that says which tools the subagent was started without. */
function lackingToolsNote(lacking: readonly string[]): string {
	const one = lacking.length === 1;
	return `pi has no tool${one ? "" : "s"} named ${lacking.map((name) => `\`${name}\``).join(", ")}, so the subagent was started without ${
		one ? "it" : "them"
	}.`;
}

/** Reads anything that is not an object with named fields as an object with none, so one malformed block cannot throw. */
function asRecord(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The files of a directory that end in `.json`, by name. A directory that cannot be listed holds none. */
async function jsonFiles(directory: string): Promise<string[]> {
	try {
		return (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
	} catch {
		return [];
	}
}

/** Reads a question or a note. `undefined` while the file is not there or not complete. */
async function readProtocolFile(path: string): Promise<ProtocolFile | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

async function writeStderrLog(path: string, tail: string): Promise<void> {
	try {
		await writeFile(path, tail, "utf8");
	} catch {
		// The log is for a person looking at a failed ask; an ask whose directory cannot be written keeps its outcome.
	}
}

/**
 * The tail of what a subagent writes, as a report of it: a delta extends the tail of its kind, and a
 * change of kind starts a tail of its own. The tail stays on one line and keeps its last characters.
 */
type WritingKind = "thinking" | "text";

interface WritingTail {
	kind: WritingKind;
	tail: string;
	/** The characters added since the last report, so a long reply is not reported delta by delta. */
	unreported: number;
}

function withDelta(writing: WritingTail | undefined, kind: WritingKind, delta: string): WritingTail {
	const same = writing !== undefined && writing.kind === kind;
	const tail = `${same ? writing.tail : ""}${delta}`.replaceAll(/\s+/g, " ").slice(-WRITING_TAIL_LENGTH);
	return { kind, tail, unreported: (same ? writing.unreported : 0) + delta.length };
}

/** The activity of a step: the tool and what it works on, on one line and never longer than `ACTIVITY_LENGTH`. */
function formatActivity(tool: string, args: unknown): string {
	const primary = isRecord(args) ? PRIMARY_ARGUMENTS.map((name) => args[name]).find(isSayingSomething) : undefined;
	const shown = (primary ?? JSON.stringify(args) ?? "").replaceAll(/\s+/g, " ").trim();
	const room = ACTIVITY_LENGTH - tool.length - 1;
	return `${tool} ${shown.length > room ? `${shown.slice(0, Math.max(room - 1, 0))}…` : shown}`;
}
