/**
 * The engine of one run: `RunDriver`.
 *
 * A driver owns one `RunRecord` and mutates it in place. It never writes the record and owns no
 * store: whoever starts the run gives it `persist`, which sees the record on every change batch,
 * and listens through `onChange`, which is coalesced. Everything else a run needs from its
 * session is handed in too, so a test needs neither pi nor a store: the subagent runner, what
 * the runs of a session share, the definitions of the agents, the clock, and the timers.
 *
 * The script runs in the sandbox of `runtime/sandbox.ts` behind the facade of
 * `runtime/prelude.ts`. Every request the script makes passes the same way: its key is computed.
 * A replay answers it from the journal, and an amend from the cache of the predecessor when
 * they hold an unused entry with that key, and otherwise the handler runs against the world. A
 * live result is appended to the journal before it is delivered, and deliveries are numbered in
 * the order the sandbox applies them. The one result without a line of its own is a log line past
 * what the journal records: it is answered all the same, since the sandbox waits for an answer to
 * every call.
 *
 * A stop, a pause, the timeout of the run, and its end reach everything the run started through
 * one abort signal: the children of the asks and the commands of `world.run`.
 */

import { mkdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { CodemodeHostCall, CodemodeResult } from "@earendil-works/pi-codemode";

import type { CompiledScript, HoleInfo } from "../compiler/types.ts";
import { DEFAULT_SETTINGS, MAX_TIMER_MS, type WorkflowSettings } from "../settings.ts";
import { writeFileAtomic } from "../store/fs.ts";
import { forkSession, forkSessionId } from "../subagent/fork.ts";
import { findSessionFile } from "../subagent/invocation.ts";
import type {
	AgentRecord,
	ArtifactRecord,
	HoleRecord,
	Limits,
	PhaseNode,
	QuestionRecord,
	ReportRecord,
	RunRecord,
	StepKind,
	StepRecord,
	StopReason,
	UsageTotals,
	WorktreeRecord,
} from "../types.ts";
import { type ArtifactOptions, type ArtifactStore, createArtifactStore } from "./artifacts.ts";
import {
	CACHEABLE_OPS,
	type CacheIndex,
	type Journal,
	type JournalEntry,
	type Outcome,
	type ReplayClaim,
	ReplayPlan,
} from "./journal.ts";
import { agentKey, argsKey, artifactKey, askKey, holeIdOf, parseSite, runKey, siteKey, steerKey } from "./keys.ts";
import { isStallError, type SandboxSession, scriptFrames, startSandbox } from "./sandbox.ts";
import { type AdaptiveLimit, type Backoff, createAdaptiveLimit, createBackoff, createSlots, type Slots } from "./slots.ts";
import { allocateWorktree, capturePatch, removeWorktree } from "./worktrees.ts";
import {
	CancelledError,
	gitChangedFiles,
	gitDiff,
	gitLog,
	gitStatus,
	globFiles,
	grepFiles,
	KILL_FALLBACK_MS,
	KILL_GRACE_MS,
	type RunCommandOptions,
	readFileIn,
	runCommand,
} from "./world.ts";

/**
 * The compiler pulls in the TypeScript package, which would cost every session start a good slice
 * of its load time, so the driver imports it the first time a script error has to be mapped back
 * to its place in the script, and every mapping after that shares the one load.
 */
let compilerModule: Promise<typeof import("../compiler/index.ts")> | undefined;

/** Loads the compiler once per process: the first mapping pays for the load, the rest reuse it. */
function loadCompiler(): Promise<typeof import("../compiler/index.ts")> {
	compilerModule ??= import("../compiler/index.ts");
	return compilerModule;
}

// ---------- The subagent runner ----------

/** One ask of a subagent, as the driver hands it to the runner. */
export interface AskRequest {
	runId: string;
	/** The same for every attempt of the ask, so a paused ask that starts again writes to the same directory. */
	askId: string;
	/** The agent key of `runtime/keys.ts`, which is also the id of the agent's pi session. */
	agentKey: string;
	/** The display name of the agent. */
	name: string;
	/** The position of the ask among the asks of its agent. */
	ordinal: number;
	instructions: string;
	/** The system prompt: the persona the script wrote, or the body of the agent's definition. */
	persona?: string;
	model?: string;
	result: { kind: "text" } | { kind: "json"; schema: unknown };
	/** Tool calls this ask may make, all its attempts together; omitted is no limit. */
	maxToolCalls?: number;
	/**
	 * Tool calls of working tools the attempts of the ask that are over made, a paused one included.
	 * The child counts its own calls from this number, so the limit holds for the whole ask and no
	 * attempt starts with the budget again. Omitted is none.
	 */
	toolCallsUsed?: number;
	/**
	 * Wall-clock limit of the whole ask, retries included, without the time the ask is paused;
	 * omitted is bounded only by the run.
	 */
	timeoutMs?: number;
	mcp: boolean;
	/** `<runDir>/sessions`. */
	sessionDir: string;
	/** The directory the child works in: the persona's, the workspace, or the agent's worktree. */
	cwd: string;
	/** The file the subagent writes its full report to, taken from its working directory. */
	outputPath?: string;
	/**
	 * The pi session id the child is started with, when it is not the agent key: a subagent that
	 * runs in the fork context runs in a session of its own, the copy of the host conversation.
	 */
	sessionId?: string;
	/** From an agent definition: the tools that replace `childTools` for this agent. */
	tools?: string[];
	/** From an agent definition: the thinking level of the ask. */
	thinking?: string;
	defaultModel?: string;
	defaultThinking?: string;
	trusted: boolean;
}

/** What an ask consumed: the usage totals and its tool calls. */
export interface AskUsage extends UsageTotals {
	toolCalls: number;
}

/** What the runner reports while an ask goes on. */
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

/** Why an ask did not succeed, as the runner names it. */
export type AskFailureCode = "AgentFailed" | "ResultValidation" | "BudgetExceeded" | "Cancelled" | "ProviderError" | "Transient";

/** How an ask ended. */
export type AskOutcome =
	| {
			ok: true;
			value: unknown;
			text: string;
			usage: AskUsage;
			touched: "none" | "read" | "write";
			/** Relative to the run directory. */
			sessionFile: string;
	  }
	| {
			ok: false;
			code: AskFailureCode;
			message: string;
			usage: AskUsage;
			touched: "none" | "read" | "write";
	  };

/** The subagents of a run: one pi child per ask. */
export interface SubagentRunner {
	ask(request: AskRequest, onEvent: (event: AskEvent) => void, signal: AbortSignal): Promise<AskOutcome>;
	/** Sends `steer` or `follow_up` to the running child; `false` when no ask of that id is running. */
	steer(askId: string, message: string, mode: "steer" | "follow_up"): Promise<boolean>;
	/** Passes the answer to the child that asked; `false` when the question cannot be answered. */
	answer(askId: string, questionId: string, message: string): Promise<boolean>;
	createAskDir?(runDir: string, askId: string): string;
}

// ---------- What a run is started with ----------

/** The timers a run waits on. Every timer is unref'd, so a run that waits never keeps the process alive. */
export interface DriverTimers {
	/** Runs `callback` once `ms` have passed and returns what `clear` stops. */
	set(callback: () => void, ms: number): unknown;
	clear(timer: unknown): void;
}

/** The timers by default: `setTimeout` without a reference to the event loop, and `clearTimeout`. */
export function unrefTimers(): DriverTimers {
	return {
		set(callback, ms) {
			const timer = setTimeout(callback, ms);
			timer.unref();
			return timer;
		},
		clear(timer) {
			clearTimeout(timer as NodeJS.Timeout);
		},
	};
}

/**
 * What every run of one session shares. The session makes it once with `createDriverSession` and
 * hands it to each of its drivers, so the slots bound the child processes of all the runs together.
 */
export interface DriverSession {
	/** The session's ask slots, made with `createSlots(settings.maxConcurrentSubagentsPerSession)`. */
	slots: Slots;
	/** The limit those slots were created with; a provider back-off halves it for a minute. */
	limit: AdaptiveLimit;
	/** Child asks every run of the session started so far. */
	spawns: { used: number };
	/** Whether the project is trusted, which the child of an ask is told. */
	trusted: boolean;
	/** The model of the main agent, the default of a subagent that names none. */
	model?: string;
	/** The thinking level of the main agent, the default of a subagent that names none. */
	thinking?: string;
}

/** What `createDriverSession` reads besides the settings. */
export interface DriverSessionOptions {
	/** Milliseconds since the epoch for the back-off penalty; `Date.now` by default. */
	now?: () => number;
	/** How long a provider back-off halves the session's slots, in ms; one minute by default. */
	penaltyMs?: number;
	trusted?: boolean;
	model?: string;
	thinking?: string;
}

/** Makes what the runs of one session share, from the settings of the session. */
export function createDriverSession(settings: WorkflowSettings, options: DriverSessionOptions = {}): DriverSession {
	const max = settings.maxConcurrentSubagentsPerSession;
	return {
		slots: createSlots(max),
		limit: createAdaptiveLimit(max, { now: options.now, penaltyMs: options.penaltyMs }),
		spawns: { used: 0 },
		trusted: options.trusted === true,
		...(options.model === undefined ? {} : { model: options.model }),
		...(options.thinking === undefined ? {} : { thinking: options.thinking }),
	};
}

/** What the driver takes from the definition file of an agent. */
export interface AgentDefinitionView {
	/** The body of the file, which is the system prompt of the subagent. */
	systemPrompt: string;
	/** The file the definition was read from. */
	path: string;
	/** Replaces the subagent tools of the settings for this agent. */
	tools?: string[];
	model?: string;
	thinking?: string;
	mcp?: boolean;
	/** Tool calls per ask; `0`, which an omitted field also means, is no limit. */
	maxToolCalls?: number;
	/** Where the agent starts, when its ask does not say: a fresh session, or a fork of the host one. */
	context?: "fresh" | "fork";
	/** The short display name of the agent, at most 40 characters. */
	label?: string;
}

/** Where the driver reads the definition of an agent the script names by a literal. */
export interface AgentDefinitionSource {
	/** The definition of that name, or `undefined` when no file that can be used has it. */
	resolve(name: string): AgentDefinitionView | undefined;
	/** The message of `AgentDefinitionNotFound` for that name. */
	notFound(name: string): string;
}

/** An ask that settled, as the driver reports it to the usage ledger. */
export interface SettledAsk {
	runId: string;
	askId: string;
	/** The display name of the subagent. */
	agent: string;
	agentKey: string;
	phase: string;
	model?: string;
	/** The part before the slash of the model id. */
	provider?: string;
	/** What the ask consumed; nothing for a replayed or cached ask that reported none. */
	usage: UsageTotals;
	/** Relative to the run directory. */
	sessionFile?: string;
	cwd: string;
	/** `replayed` and `cached` for an ask answered from the journal or from the cache. */
	state: StepRecord["state"];
}

/** A subagent that reported nothing for `stallMinutes`. Reported once per ask. */
export interface StallNotice {
	askId: string;
	agentKey: string;
	/** The display name of the subagent. */
	agent: string;
	phase: string;
	/** When the ask started, in ms since the epoch. */
	startedAt: number;
	/** How long the subagent has reported nothing, in ms. */
	silentMs: number;
	/** Its last tool call. */
	activity?: string;
}

/** What compileHoleFill produced for one fill. The driver does everything else. */
export interface HoleFill {
	fillText: string;
	effectiveText: string;
	bodyJs: string;
	schemas: Record<string, unknown>;
	script: CompiledScript;
}

/** How a run ended. */
export interface RunOutcome {
	status: "completed" | "errored" | "stopped";
	stopReason?: StopReason;
	value?: unknown;
	error?: { name: string; message: string; location?: string };
}

/** What the driver needs to run one script. */
export interface DriverOptions {
	run: RunRecord;
	script: CompiledScript;
	/** The workspace: where commands run, files are read, and git is asked. */
	cwd: string;
	sessionId: string;
	/** The directory of the run, which holds its sessions, fills, worktrees, and artifacts. */
	runDir: string;
	runner: SubagentRunner;
	journal: Journal;
	/** The budgets of the run. They replace what the record holds, and the record is what is enforced. */
	limits?: Limits;
	/** The options of the run. They replace what the record holds. */
	options?: RunRecord["options"];
	/** A resume: replay this run's journal in order. */
	replay: boolean;
	/** An amend: reuse the predecessor's results by key. */
	cache?: CacheIndex;
	/** Milliseconds since the epoch; `Date.now` by default. */
	now?: () => number;
	/** Sees the record on every change batch. A rejected promise is ignored: nothing in the run depends on it. */
	persist: (run: RunRecord) => void | Promise<void>;
	settings: WorkflowSettings;
	/** What every run of the session shares. */
	session: DriverSession;
	timers?: DriverTimers;
	/** What the script reads as `args`; `{}` when omitted. */
	args?: Readonly<Record<string, unknown>>;
	/** A number from 0 inclusive to 1 exclusive, for the jitter of a back-off; `Math.random` by default. */
	random?: () => number;
	/** Where the definitions of the agents are read. Without it an agent that reads a definition fails its first ask. */
	definitions?: AgentDefinitionSource;
	/** Reports each ask as it settles, also one that was cancelled. */
	onAskSettled?: (ask: SettledAsk) => void;
	/** Reports a subagent that reported nothing for `stallMinutes`, once per ask. */
	onStall?: (stall: StallNotice) => void;
}

// ---------- Requests ----------

type AgentIdentity = { name: string } | { anon: { site: string; count: number } };

interface Persona {
	system?: string;
	mcp?: boolean;
	maxToolCalls?: number;
	timeoutMs?: number;
	cwd?: string;
	outputPath?: string;
	model?: string;
	worktree?: true;
	/** Where the subagent starts: an empty session, or a copy of the host one. */
	context?: string;
	/** The short display name of the subagent. */
	label?: string;
}

interface AskScriptRequest {
	op: "ask";
	agent: AgentIdentity;
	persona?: Persona;
	model?: string;
	ordinal: number;
	instructions: string;
	schemaRef: string;
	site: string;
	phase: string;
	worktree?: true;
	cwd?: string;
	timeoutMs?: number;
	outputPath?: string;
}

interface SteerScriptRequest {
	op: "steer";
	agent: AgentIdentity;
	message: string;
	mode: "steer" | "follow_up";
	phase: string;
}

interface RunScriptRequest {
	op: "run";
	cmd: string;
	args: string[];
	opts: RunCommandOptions;
	site: string;
	phase: string;
}

interface ReadScriptRequest {
	op: "glob" | "read" | "grep";
	args: unknown[];
	site: string;
	phase: string;
}

interface GitScriptRequest {
	op: "git";
	fn: "changedFiles" | "diff" | "status" | "log";
	args: unknown[];
	site: string;
	phase: string;
}

interface LogScriptRequest {
	op: "log";
	message: string;
	site: string;
	phase: string;
}

interface ReportScriptRequest {
	op: "report";
	item: unknown;
	tag?: string;
	site: string;
	phase: string;
}

interface PhaseScriptRequest {
	op: "phase";
	name: string;
	site: string;
	phase: string;
}

interface ArtifactScriptRequest {
	op: "artifact";
	kind: "file" | "markdown";
	id: string;
	path?: string;
	content?: string;
	opts?: ArtifactOptions;
	site: string;
	phase: string;
}

interface DeclareScriptRequest {
	op: "declare";
	kind: "chart" | "table" | "metrics" | "board";
	id: string;
	spec: unknown;
	site: string;
	phase: string;
}

interface ChanScriptRequest {
	op: "chan";
	channelId: number;
	name?: string;
	event: "create" | "wait" | "send" | "receive" | "leave" | "close";
	site: string;
	phase: string;
}

interface HoleScriptRequest {
	op: "hole";
	site: string;
	name: string;
	prompt: string;
	snapshotKeys: string[];
	phase: string;
}

/**
 * What the facade sends when a `future()` rejected and nothing had handled it by the time the
 * microtask queue drained. It is no request to answer: it ends the run.
 */
interface UnhandledScriptRequest {
	op: "unhandled";
	name: string;
	message: string;
	stack?: string;
}

type ScriptRequest =
	| AskScriptRequest
	| SteerScriptRequest
	| RunScriptRequest
	| ReadScriptRequest
	| GitScriptRequest
	| LogScriptRequest
	| ReportScriptRequest
	| PhaseScriptRequest
	| ArtifactScriptRequest
	| DeclareScriptRequest
	| ChanScriptRequest
	| HoleScriptRequest
	| UnhandledScriptRequest;

// ---------- Inside the driver ----------

/** One request the script made, from the moment it arrives until it is answered or dropped. */
interface Call {
	/** The sandbox's number for the call. */
	readonly id: number;
	readonly op: string;
	readonly request: ScriptRequest;
	key: string;
	/** Answered, or dropped by a stop or by the end of the run. */
	settled: boolean;
	step: StepRecord | undefined;
	/** The ask a live handler is running, for what only it knows. */
	ask: AskState | undefined;
	/** Answered from the journal or from the cache rather than by a handler. */
	reuse: "replayed" | "cached" | undefined;
	/** What the journal says about the result. */
	meta: Record<string, unknown> | undefined;
	/** What a stop says to a call that waits for the main agent: a hole that is not filled. */
	cancel: (() => void) | undefined;
}

/** What the journal holds about a result, over its key and its outcome. */
interface EntryMeta {
	[field: string]: unknown;
	agent?: string;
	instructions?: string;
	persona?: string;
	touched?: "none" | "read" | "write";
	usage?: UsageTotals;
	/** Tool calls of the attempt, which the usage totals do not hold. */
	toolCalls?: number;
	cmd?: string;
	askId?: string;
	sessionFile?: string;
	model?: string;
	worktree?: WorktreeRecord;
	artifact?: ArtifactRecord;
}

/**
 * The extra fields an ask keeps in its step record, beside the fields `StepRecord` declares: the
 * key it answers under, and the active time it has run, which the record of the run persists so
 * that a resume continues the limit of the ask instead of giving it a fresh one.
 */
type AskStep = StepRecord & { askKey?: string; activeMs?: number };

/** One ask while the driver runs it. */
interface AskState {
	readonly id: string;
	readonly key: string;
	readonly agent: AgentRecord;
	readonly step: StepRecord;
	readonly backoff: Backoff;
	/** What the script asked for, as the runner needs it. */
	readonly given: {
		ordinal: number;
		instructions: string;
		persona: string | undefined;
		model: string | undefined;
		/** The JSON Schema of a typed ask; `undefined` for one that answers with text. */
		schema: unknown;
		maxToolCalls: number | undefined;
		timeoutMs: number | undefined;
		mcp: boolean;
		outputPath: string | undefined;
		/** The short display name of the subagent: the ask's, its definition's, or its record's. */
		label: string | undefined;
		/** Where the conversation starts: an empty session, or a copy of the host one. */
		context: "fresh" | "fork";
	};
	/** Aborted by a stop or by a pause; the child and the back-off listen to its signal. */
	controller: AbortController;
	unlink: () => void;
	/** Whether the ask started a child already, which the next start after a pause is told of. */
	spawned: boolean;
	/** The child reported something since it started, so it is on its turn. */
	inTurn: boolean;
	/** The steering messages held for this ask were sent, as far as the child took them. */
	steered: boolean;
	paused: boolean;
	/** Resolved when a pause of this ask alone is lifted; the hold of its drive loop waits on it. */
	gate: Promise<void>;
	openGate: () => void;
	/** How long a pause made this ask start again. */
	restarts: number;
	/** Children the ask started so far, the first one and every later one. */
	attempts: number;
	/** Attempts that followed a transient provider error. */
	retries: number;
	/** The attempt that starts next runs after a pause, so its time runs from there. */
	freshStart: boolean;
	/**
	 * The session id of the fork the ask runs in, once its conversation was copied: the ask, its
	 * retries, and every later ask of the agent start this session again instead of forking once more.
	 */
	forkSessionId: string | undefined;
	/** The active time of the whole ask before the stretch that is going on, without the time it was paused. */
	clockBeforeMs: number;
	/** When the stretch of the ask that is going on began; `undefined` while it is paused. */
	clockSince: number | undefined;
	settled: boolean;
	stalled: boolean;
	/** The whole ask so far. */
	usage: UsageTotals;
	/** The attempt that is going on. */
	attemptUsage: UsageTotals;
	/**
	 * Tool calls of working tools the attempts of the ask that are over made: a paused one, and
	 * what a resume carries on from the execution before, included.
	 */
	toolCalls: number;
	/** Tool calls the attempt that is going on made so far: each counts from zero, as its child does. */
	attemptToolCalls: number;
	lastSignalAt: number;
	stallTimer: unknown;
	cwd: string;
	definition: AgentDefinitionView | undefined;
}

/** How one attempt of an ask ended for the driver. */
type Attempt =
	| { kind: "settled"; outcome: AskOutcome }
	| { kind: "again" }
	| { kind: "retry"; outcome: AskOutcome }
	| { kind: "dropped" };

/** A steering message that waits for the next ask of its agent. */
interface Steering {
	message: string;
	mode: "steer" | "follow_up";
}

/** The body of a filled hole, with which the host answers every reach of the site. */
interface Fill {
	bodyJs: string;
	schemas: Record<string, unknown>;
	/** The commands the body names by a literal, which a request of the fill may run. */
	commands: string[];
}

interface ChannelState {
	id: number;
	name: string | undefined;
	site: string;
	open: boolean;
	/** Receivers that wait for an item. */
	waiting: number;
}

interface PhaseTally {
	steps: number;
	/** Steps of the phase that are not settled yet. */
	active: number;
	/** Steps answered from the journal or from the cache. */
	reused: number;
}

/** How the driver itself is ending the run, which it alone knows when the sandbox reports an abort. */
interface Ending {
	status: "errored" | "stopped";
	stopReason?: StopReason;
	error?: RunOutcome["error"];
}

/** A failure the script can catch or the run can name: a code and a message. */
class CodedError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = code;
		this.code = code;
	}
}

/** What the script gets when a request has nothing to hand back. */
const NOTHING: Outcome = { ok: true, value: null };

/** The answer that closes a question whose attempt ended before it was answered. */
const CANCELLED_ATTEMPT = "Cancelled: the attempt that asked ended.";

/** The answer that closes a question the run ended before it was answered. */
const CANCELLED_RUN = "Cancelled: the run ended before the question was answered.";

const AGAIN: Attempt = { kind: "again" };
const DROPPED: Attempt = { kind: "dropped" };

/** How often the record is persisted and the listeners are told, at the most. */
const COALESCE_MS = 100;

/**
 * How much longer than the grace periods of a stopped command a settle waits for the commands in
 * flight: what is left of a group is polled, and a loaded event loop lands the timers late, so the
 * bound of the wait is the grace and its escalation plus this much. A promise that outlives its
 * child all the same must not hold the settle past it.
 */
const COMMAND_SETTLE_MARGIN_MS = 2_000;

/** The longest label of a step. */
const MAX_LABEL_LENGTH = 200;

/** The most items one run may report, and the most one item may hold. */
const MAX_REPORTS = 65_536;
const MAX_REPORT_BYTES = 1024 * 1024;

/** The most lines the record of a run keeps: the latest ones. A script that logs without end must not grow the record without end. */
const MAX_LOGS = 2_000;

/** The most log results the journal of a run records: the first ones, and as many as a run may report items. */
const MAX_JOURNALED_LOGS = 65_536;

/**
 * The requests the script does not wait for, which the facade sends without looking at the answer:
 * a log line, a phase marker, a reported item, a preset declaration, and the mirror of a channel
 * event. Resolving one lets the script progress by nothing.
 */
const FIRE_AND_FORGET: ReadonlySet<string> = new Set(["log", "phase", "report", "declare", "chan", "unhandled"]);

/**
 * The requests the facade sends without a call site by design: a steer, which the plan gives a
 * phase and no site. The report of a rejected future has neither, and it ends
 * the run before a call is routed. Every other request carries the site of the call it was made from.
 */
const WITHOUT_SITE: ReadonlySet<string> = new Set(["steer"]);

const SEPARATOR = "\x1f";
const MIB = 1024 * 1024;
const MINUTE_MS = 60_000;

/** The kinds of step a request makes. The four functions of `git` are kinds of their own. */
const CALL_KINDS: ReadonlyMap<string, StepKind> = new Map<string, StepKind>([
	["ask", "ask"],
	["run", "run"],
	["glob", "glob"],
	["read", "read"],
	["grep", "grep"],
]);
const GIT_KINDS: ReadonlySet<string> = new Set(["changedFiles", "diff", "status", "log"]);

/** The final states of a step: one it never leaves. */
const FINAL_STATES: ReadonlySet<StepRecord["state"]> = new Set<StepRecord["state"]>(["done", "failed", "replayed", "cached"]);

/** The usage fields, in the order of the record. */
const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"] as const;

/** The codes the driver itself gives an error, by which it reads a name the sandbox reports. */
const RUN_ERRORS: ReadonlySet<string> = new Set([
	"DuplicateAgent",
	"ResultValidation",
	"AgentFailed",
	"BudgetExceeded",
	"Cancelled",
	"WorldError",
	"ReadError",
	"GitError",
	"ChannelClosed",
	"WorktreeUnavailable",
	"OutputMissing",
	"ArtifactError",
	"AgentDefinitionNotFound",
	"ScriptStalled",
	"ChannelDeadlock",
	"JournalDivergence",
	"ProviderError",
	"JournalError",
	"SandboxError",
	"ReportLimit",
	"CommandNotAllowed",
	"InvalidLimit",
	"CallSiteMissing",
]);

/** The codes a failed ask may carry. */
const ASK_FAILURES: ReadonlySet<string> = new Set([
	"AgentFailed",
	"ResultValidation",
	"BudgetExceeded",
	"Cancelled",
	"ProviderError",
	"Transient",
]);

/** The innermost frame of a stack that lies in the body of a fill: `<input>:line:column`. */
const FILL_FRAME = /^\s*at\s.*\(<input>:(\d+):(\d+)\)\s*$/;

/** Does nothing: keeps a rejection nobody handles from being one nobody sees. */
function nothing(): void {}

/** The message of an error, or its text. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The code of an error: its own `code`, or its `name` when that names a failure the driver raises. */
function codeOf(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const { code, name } = error as { code?: unknown; name?: unknown };
	if (typeof code === "string" && code !== "") return code;
	if (typeof name === "string" && RUN_ERRORS.has(name)) return name;
	return undefined;
}

/** What the script gets for an error a handler raised: its code when it has one, which the script can catch. */
function toOutcome(error: unknown): Outcome {
	const message = messageOf(error);
	const code = codeOf(error);
	return code === undefined ? { ok: false, message } : { ok: false, message, code };
}

/** The text of a value the script sent, or `""` when it is none. */
function textOf(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** The whole number of a value the script sent, or `0` when it is none. */
function numberOf(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** How many tool calls a report of an ask says its attempt made: never below zero. */
function toolCallsOf(reported: unknown): number {
	return Math.max(0, numberOf(reported));
}

/** A text on one line, with single spaces. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * A failure of an ask, with the usage, the tool calls, and the `touched` of the attempt it belongs
 * to. What the attempt made counts for the ask whatever came of it.
 */
function askFailure(
	code: AskFailureCode,
	message: string,
	seen: { usage: Partial<AskUsage> | undefined; touched: "none" | "read" | "write" },
): AskOutcome {
	return {
		ok: false,
		code,
		message,
		usage: { ...usageOf(seen.usage), toolCalls: toolCallsOf(seen.usage?.toolCalls) },
		touched: seen.touched,
	};
}

/** The usage of nothing. */
function noUsage(): UsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

/** The usage totals of what an ask reported, whatever shape it came in. */
function usageOf(reported: Partial<UsageTotals> | undefined): UsageTotals {
	const usage = noUsage();
	for (const field of USAGE_FIELDS) usage[field] = Math.max(0, numberOf(reported?.[field]));
	return usage;
}

/** What the runner answered, made an `AskOutcome` whatever it sent: an answer that is none is a failure of the subagent. */
function askOutcomeOf(answer: AskOutcome): AskOutcome {
	if (typeof answer === "object" && answer !== null) {
		if (answer.ok === true) {
			const seen = { usage: answer.usage, touched: answer.touched };
			return {
				ok: true,
				value: answer.value,
				text: textOf(answer.text),
				touched: answer.touched,
				sessionFile: textOf(answer.sessionFile),
				usage: { ...usageOf(seen.usage), toolCalls: toolCallsOf(answer.usage?.toolCalls) },
			};
		}
		if (answer.ok === false && typeof answer.message === "string") {
			const code = ASK_FAILURES.has(textOf(answer.code)) ? answer.code : "AgentFailed";
			return askFailure(code, answer.message, { usage: answer.usage, touched: answer.touched });
		}
	}
	return askFailure("AgentFailed", "The runner of the subagents answered the ask with nothing usable.", {
		usage: undefined,
		touched: "none",
	});
}

/** The text of a value the script sent, or `undefined` when it sent none. */
function optionalText(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** The first of the numbers that is above zero, or `undefined`: an omitted or zero limit is no limit. */
function firstPositive(...values: Array<number | undefined>): number | undefined {
	return values.find((value) => value !== undefined && value > 0);
}

/** Whether `path` is a file that can be read. */
async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/** Whether `path` is a directory one can work in. */
async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

/** Whether `target` is `root` itself or below it. */
function isUnder(root: string, target: string): boolean {
	const within = relative(root, target);
	return within === "" || (!within.startsWith("..") && !isAbsolute(within));
}

/**
 * What a record that keeps no active time of its own says of it: from the first start of the run to
 * its last end, without the time it was paused. Nothing for a run without an end, as a crash leaves one.
 */
function activeTimeBefore(record: RunRecord): number {
	const firstStart = Date.parse(record.startedAt ?? "");
	const lastEnd = Date.parse(record.endedAt ?? "");
	if (!Number.isFinite(firstStart) || !Number.isFinite(lastEnd)) return 0;
	return Math.max(0, lastEnd - firstStart - record.pausedMs);
}

/**
 * How many attempts an ask gets when the provider fails it in a way that passes: what the setting
 * says, and its default for anything that is not a whole number from 1 to 100.
 */
function attemptsOf(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100
		? value
		: DEFAULT_SETTINGS.transientMaxAttempts;
}

/**
 * What an ask says that failed transiently one attempt too many: `attempts` counts
 * every child it started, `transient` those that followed a transient failure of the provider.
 */
function exhausted(message: string, attempts: number, transient: number, max: number): string {
	const count = attempts === 1 ? "1 attempt" : `${attempts} attempts`;
	const counted = attempts === transient ? count : `${count}, ${transient} of them after the provider failed it`;
	return `${message} The ask made ${counted}, the most that subflow.transientMaxAttempts (${max}) allows. Wait for the provider to recover and resume the run, or raise the setting.`;
}

/** What says that a timeout is longer than any timer can wait, so that it is refused instead of armed. */
function tooLong(what: string, timeoutMs: number): string {
	return `${what} is ${timeoutMs} ms: the most a limit can be is ${MAX_TIMER_MS} ms (about 24.8 days), since no timer can wait longer. Lower the limit, or leave it out for no limit at all.`;
}

/** The line and the column of a call site as the record writes a location: `L<line>:C<column>`. */
function locationOfSite(site: string): string | undefined {
	try {
		const { line, column } = parseSite(site);
		return `L${line}:C${column}`;
	} catch {
		return undefined;
	}
}

/** The display name of an agent: its name, or where an unnamed one was created. */
function displayName(identity: AgentIdentity): string {
	if (typeof identity === "object" && identity !== null && "name" in identity) return textOf(identity.name);
	return `agent-${numberOf(identity?.anon?.count)}@${textOf(identity?.anon?.site)}`;
}

/** The short name a persona gives a subagent, on one line and never longer than a step label; `undefined` for none. */
function shortName(value: unknown): string | undefined {
	const name = oneLine(textOf(value));
	return name === "" ? undefined : name.slice(0, MAX_LABEL_LENGTH);
}

/** Where a persona says a conversation starts: `"fresh"` or `"fork"`, and nothing for anything else. */
function contextOf(value: unknown): "fresh" | "fork" | undefined {
	return value === "fresh" || value === "fork" ? value : undefined;
}

/** The kind of step a request makes, or `undefined` when it makes none. */
function stepKindOf(request: ScriptRequest): StepKind | undefined {
	if (request.op === "git") return GIT_KINDS.has(textOf(request.fn)) ? (textOf(request.fn) as StepKind) : undefined;
	return CALL_KINDS.get(request.op);
}

/** What a step says about its request: its instructions, or its call with its arguments. */
function labelOf(request: ScriptRequest): string {
	const label =
		request.op === "ask"
			? textOf(request.instructions)
			: request.op === "run"
				? [textOf(request.cmd), ...(Array.isArray(request.args) ? request.args : [])].join(" ")
				: request.op === "git"
					? `git ${textOf(request.fn)}`
					: [request.op, ...("args" in request && Array.isArray(request.args) ? request.args : [])].join(" ");
	const line = oneLine(label);
	return line.length > MAX_LABEL_LENGTH ? line.slice(0, MAX_LABEL_LENGTH) : line;
}

/** The call site of a request, or `""` when it has none. */
function siteOf(request: ScriptRequest): string {
	return "site" in request ? textOf(request.site) : "";
}

/**
 * Whether a request should carry a call site and carries none: it did not come from a call the
 * compiler could see (see `RunDriver.refuseWithoutSite`).
 */
function lacksSite(request: ScriptRequest): boolean {
	return !WITHOUT_SITE.has(request.op) && siteOf(request) === "";
}

/** The phase a request was made in; `""` before the first marker. */
function phaseOf(request: ScriptRequest): string {
	return "phase" in request ? textOf(request.phase) : "";
}

/** The object of a value the script sent, or `{}` when it is none. */
function recordOf(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The command names a recorded fill carries; none when it carries none, as one recorded before it kept them. */
function commandsOf(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((command): command is string => typeof command === "string") : [];
}

/** What a deterministic provider error asks the user to do, by what its message mentions. */
function providerFix(message: string): string {
	const said = message.toLowerCase();
	if (/sign[ -]?in|log[ -]?in|authenticat|api[ _-]?key|unauthori[sz]ed|forbidden|(?<![a-z0-9])40[13](?![a-z0-9])/.test(said)) {
		return "Sign in to the provider again or set a valid API key, then resume the run.";
	}
	if (/model/.test(said)) return "Name a model the provider offers, in the persona or in subagentModel, then resume the run.";
	return "The plan cannot pay for more requests: top it up or name another model, then resume the run.";
}

/**
 * The engine of one run.
 *
 * `start` runs the script and resolves when the run has settled; `stop`, `pause`, and `resume`
 * control it while it goes; `answer`, `fillHole`, and `steer` are what the main agent does about
 * it; `onChange` is how anything else watches it.
 */
export class RunDriver {
	private readonly options: DriverOptions;
	private readonly run: RunRecord;
	private readonly script: CompiledScript;
	private readonly cwd: string;
	private readonly runDir: string;
	private readonly settings: WorkflowSettings;
	private readonly now: () => number;
	private readonly timers: DriverTimers;
	private readonly random: () => number;
	private readonly plan: ReplayPlan | undefined;
	private readonly cache: CacheIndex | undefined;
	private readonly artifacts: ArtifactStore;
	private readonly stallMs: number;
	private readonly watchdogMs: number;
	/** Attempts an ask gets after a transient provider error, the first included. */
	private readonly transientMaxAttempts: number;
	private readonly listeners = new Set<(run: RunRecord) => void>();
	private readonly calls = new Map<number, Call>();
	/** How many requests were made under an id: a site with an operation, or an artifact. */
	private readonly counts = new Map<string, number>();
	private readonly seenAsks = new Set<string>();
	/** What each ask of the last execution ran of its active time, by the key it answers under: what a resume carries on. */
	private readonly askClocks = new Map<string, number>();
	/** What each ask of the last execution spent on tool calls, by the key it answers under: a resume counts on from it. */
	private readonly askToolCalls = new Map<string, number>();
	private readonly agents = new Map<string, AgentRecord>();
	private readonly definitions = new Map<string, AgentDefinitionView>();
	private readonly asks = new Map<string, AskState>();
	private readonly steerQueue = new Map<string, Steering[]>();
	private readonly fills = new Map<string, Fill>();
	private readonly parked = new Map<string, Array<(outcome: Outcome | undefined) => void>>();
	private readonly channels = new Map<number, ChannelState>();
	/** What the compiler found about each hole: its type and its bindings, by id. A fill adds the holes inside it. */
	private readonly holes = new Map<string, HoleInfo>();
	private readonly tallies = new Map<string, PhaseTally>();
	private readonly drainWaiters: Array<() => void> = [];
	/** The schema of every typed ask the script can make, by reference: those of the script and those of its fills. */
	private readonly schemas: Record<string, unknown>;
	/** Every command a request may run: those the script names by a literal, and those its fills name. */
	private readonly commands = new Set<string>();
	/**
	 * The commands of the run that are in flight. A settle waits for these to be over: ending a
	 * command takes signals and a grace period, and a run that is settled with a command only
	 * signalled would leave a process alive behind a stop that reports the run ended.
	 */
	private readonly runningCommands = new Set<Promise<unknown>>();
	private readonly settled: Promise<RunOutcome>;
	private resolveSettled: (outcome: RunOutcome) => void = () => undefined;
	private state: "new" | "running" | "settled" = "new";
	private cacheOpen: boolean;
	private sandbox: SandboxSession | undefined;
	/** The compiled script with the lines the facade takes before it, which `mapLocation` subtracts. */
	private located: CompiledScript | undefined;
	private runSlots: Slots | undefined;
	/** The signal of the sandbox: aborted only when the run ends for good, since a pause keeps the script loaded. */
	private readonly vm = new AbortController();
	/** Aborted by a stop and by a pause: what the asks and the commands of the run listen to. */
	private activity = new AbortController();
	private gate: Promise<void> = Promise.resolve();
	private openGate: () => void = () => undefined;
	private paused = false;
	private stopReason: StopReason | undefined;
	private ending: Ending | undefined;
	private lock: Promise<void> = Promise.resolve();
	private currentPhase = "";
	private lastFailure: { code: string; site: string } | undefined;
	private startedAt = 0;
	/** Whether `begin` ran: until it does, the run has no time of this attempt. */
	private begun = false;
	/**
	 * When the driver ended the run, in ms since the epoch; `undefined` until then. From that moment
	 * the clock of the run stands still (`clock`): ending it takes awaits, the sandbox has to confirm
	 * a stop, and the journal closes before the record is written last, none of which is time the run
	 * was active.
	 */
	private ended: number | undefined;
	private activeBeforeMs = 0;
	/** What the record held as paused time when this attempt began. */
	private pausedBeforeMs = 0;
	/** The jitter the next reading of a back-off delay uses, so that two readings of one delay agree. */
	private pinnedJitter: number | undefined;
	/** Results the sandbox was handed and has not reported idle for: while there are, it is computing. */
	private computing = 0;
	/** Log results the journal recorded so far; it records no more once these reach `MAX_JOURNALED_LOGS`. */
	private journaledLogs: number;
	/** Results handed to the sandbox so far, journaled or not: a delivery is numbered by the next one. */
	private deliveries = 0;
	private watchdogTimer: unknown;
	private timeoutTimer: unknown;
	private quietTimer: unknown;
	private flushTimer: unknown;
	private lastFlushAt = Number.NEGATIVE_INFINITY;
	private persisting: Promise<void> = Promise.resolve();
	/** The outcome of the run, once it has settled. */
	/** The outcome of the run, once it has settled. */
	private outcome: RunOutcome | undefined;
	/** The mapping of the place of an unhandled rejection, under way while the run ends for it. */
	private locating: Promise<void> = Promise.resolve();
	/** The error of a rejected future nothing handles, which ends the run whatever the script finished with. */
	private rejection: RunOutcome | undefined;

	constructor(options: DriverOptions) {
		this.options = options;
		this.run = options.run;
		this.script = options.script;
		this.cwd = resolve(options.cwd);
		this.runDir = resolve(options.runDir);
		this.settings = options.settings;
		this.now = options.now ?? Date.now;
		this.timers = options.timers ?? unrefTimers();
		this.random = options.random ?? Math.random;
		this.plan = options.replay ? new ReplayPlan(options.journal.entries) : undefined;
		this.journaledLogs = options.journal.entries.filter((entry) => entry.op === "log").length;
		this.cache = options.cache;
		this.cacheOpen = options.cache !== undefined;
		this.artifacts = createArtifactStore(this.runDir, this.cwd);
		this.stallMs = options.settings.stallMinutes * MINUTE_MS;
		this.watchdogMs = options.settings.syncWatchdogMs;
		this.transientMaxAttempts = attemptsOf(options.settings.transientMaxAttempts);
		this.schemas = { ...options.script.schemas };
		for (const hole of options.script.holes) this.holes.set(hole.id, hole);
		for (const command of options.script.commands) this.commands.add(command);
		this.run.options = { ...this.run.options, ...options.options };
		this.run.limits = { ...this.run.limits, ...options.limits };
		const max = this.run.options.maxConcurrency;
		const wanted = Number.isInteger(max) && max >= 1 ? max : options.settings.maxConcurrentSubagentsPerRun;
		this.run.options.maxConcurrency = Math.min(wanted, options.settings.maxConcurrentSubagentsPerSession);
		this.settled = new Promise<RunOutcome>((resolveSettled) => {
			this.resolveSettled = resolveSettled;
		});
		for (const agent of this.run.agents) this.agents.set(agent.key, agent);
	}

	// ---------- Control ----------

	/**
	 * Runs the script and resolves when the run has settled, with its outcome. The record holds the
	 * same outcome by then, and it has been persisted.
	 *
	 * @throws An `Error` when the run was started already: a run that stopped is resumed by a new driver.
	 */
	async start(): Promise<RunOutcome> {
		if (this.state !== "new") throw new Error("A driver starts its run once; a stopped run is resumed by a new driver.");
		// A journal with entries is one a run continues: without a replay the results would be numbered
		// from 1 while the journal goes on where it stopped, and the script would wait for results that
		// never reach it. A resume is started with `replay`, so a run that was not is refused here.
		const recorded = this.options.journal.entries;
		if (!this.options.replay && recorded.length > 0) {
			await this.settle({
				status: "errored",
				error: {
					name: "JournalError",
					message: `The journal at ${this.options.journal.path} already holds ${recorded.length} entries, and the run was started without a replay: its results would be numbered from 1 where the journal continues at ${recorded.length + 1}, so the script would wait for results that never come. A run whose journal holds entries is a resume: start it with replay.`,
				},
			});
			return this.outcome as RunOutcome;
		}
		// A timeout above what a timer can wait would not be a longer limit but a far shorter one: the
		// timer of the run fires after a millisecond. The run is refused before anything starts.
		const timeoutMs = this.run.limits.timeoutMs;
		if (timeoutMs !== undefined && timeoutMs > MAX_TIMER_MS) {
			await this.settle({
				status: "errored",
				error: { name: "InvalidLimit", message: tooLong("The timeout of the run", timeoutMs) },
			});
			return this.outcome as RunOutcome;
		}
		this.state = "running";
		this.begin();
		// A resume reads the fills it was handed back before the script runs: one whose journal line
		// was lost is still recorded under fills/. A run that owes no
		// fill to a hole starts without reading the disk.
		if (this.run.holes.some((hole) => hole.status === "filled")) await this.seedFills();
		try {
			this.sandbox = startSandbox({
				js: this.script.js,
				memoryLimitBytes: this.settings.sandboxMemoryMiB * MIB,
				onCall: (call) => this.onCall(call),
				onIdle: () => this.onIdle(),
				// A report of the sandbox is not proof that it computes: the one that it went idle ends a stretch of
				// computing. The watchdog is armed where a result goes to the sandbox and where the sandbox makes a call.
				onVmEvent: nothing,
				signal: this.vm.signal,
				args: this.options.args,
				run: {
					id: this.run.id,
					...(this.run.resumedFrom === undefined ? {} : { resumedFrom: this.run.resumedFrom }),
					...(this.run.importedFrom === undefined ? {} : { amendedFrom: this.run.importedFrom }),
				},
				startedAt: this.clockStart(),
			});
		} catch (error) {
			await this.settle({
				status: "errored",
				error: { name: error instanceof Error && error.name !== "" ? error.name : "Error", message: messageOf(error) },
			});
			return this.outcome as RunOutcome;
		}
		// The first run of the script ends with an idle report or with the end of the script.
		this.computing = 1;
		this.located = { ...this.script, preludeLines: this.sandbox.preludeLines };
		this.armWatchdog();
		this.touch();
		const result = await this.sandbox.result;
		await this.settle(await this.outcomeOf(result));
		return this.outcome as RunOutcome;
	}

	/** Ends the run, also a paused one. Resolves when it has settled and its record is persisted. */
	async stop(reason: "user" | "model" | "interrupted" | "budget"): Promise<void> {
		if (this.state === "new") return;
		this.requestStop(reason);
		await this.settled;
	}

	/** Holds the whole run, or every live ask of one agent, without ending it. */
	pause(agentKey?: string): Promise<void> {
		return this.exclusive(async () => {
			if (this.state !== "running" || this.stopReason !== undefined || this.ending !== undefined) return;
			if (agentKey !== undefined) {
				for (const ask of this.asks.values()) {
					if (ask.key !== agentKey) continue;
					// An ask that waits for a slot has no child to end, but the pause must reach it all
					// the same: left alone, it is admitted when a slot frees, and it runs to its end while
					// its agent is paused.
					if (ask.step.state === "queued") this.pauseQueuedAsk(ask);
					else this.pauseAsk(ask);
				}
				this.touch();
				return;
			}
			if (this.paused) return;
			this.paused = true;
			this.gate = new Promise<void>((open) => {
				this.openGate = open;
			});
			this.run.status = "paused";
			this.run.pausedAt = this.now();
			// Every child and every command is ended; each ask starts again on the same session.
			this.activity.abort(new Error("The run was paused"));
			this.activity = new AbortController();
			for (const ask of this.asks.values()) this.pauseAsk(ask);
			for (const call of this.calls.values()) {
				if (call.step?.kind === "run" && call.step.state === "running") call.step.state = "paused";
			}
			this.clearTimeoutTimer();
			this.touch();
		});
	}

	/** Lifts a pause: the queued asks are admitted and each paused ask starts again. A stopped run is resumed by a new driver. */
	resume(): Promise<void> {
		return this.exclusive(async () => {
			if (this.state !== "running" || this.stopReason !== undefined) return;
			let held = this.paused;
			for (const ask of this.asks.values()) {
				if (!ask.paused) continue;
				held = true;
				ask.paused = false;
				// The ask takes a slot again before it starts, so until then it is queued like any ask that waits for one.
				ask.step.state = "queued";
				ask.agent.state = "idle";
				// Whatever held the ask for its pause goes on from here.
				ask.openGate();
			}
			if (!held) return;
			if (this.paused) {
				this.paused = false;
				if (this.run.pausedAt !== undefined) {
					this.run.pausedMs += Math.max(0, this.now() - this.run.pausedAt);
					delete this.run.pausedAt;
				}
				this.run.status = "running";
				this.armTimeout();
			}
			this.openGate();
			this.touch();
		});
	}

	/**
	 * Passes the main agent's answer to the child that asked. Returns `false`
	 * for a question that is closed, which is not pending: no child waits for its answer.
	 */
	async answer(questionId: string, message: string): Promise<boolean> {
		const question = this.run.questions.find((candidate) => candidate.id === questionId);
		if (this.state !== "running" || question === undefined || question.answeredAt !== undefined) return false;
		const ask = this.asks.get(question.askId);
		if (ask === undefined || ask.settled || ask.paused) return false;
		let accepted = false;
		try {
			accepted = await this.options.runner.answer(question.askId, questionId, message);
		} catch {
			accepted = false;
		}
		// The ask may have ended or have been started again while the runner was asked: its question
		// was closed then, and the answer is no longer the driver's to record.
		if (!accepted || ask.settled || ask.paused || question.answeredAt !== undefined || this.state !== "running") return false;
		question.answer = message;
		question.answeredAt = this.now();
		if (ask.step.state === "waiting-answer") ask.step.state = "running";
		this.armStall(ask);
		this.touch();
		return true;
	}

	/**
	 * Fills a hole that waits: writes the fill and the effective script, marks
	 * the hole filled, and answers every reach of the site that waits. Returns `false` and writes
	 * nothing when the hole is not waiting.
	 */
	fillHole(holeId: string, fill: HoleFill): Promise<boolean> {
		return this.exclusive(async () => {
			const hole = this.run.holes.find((candidate) => candidate.id === holeId);
			if (this.state !== "running" || this.stopReason !== undefined || hole === undefined || hole.status !== "waiting")
				return false;
			const directory = join(this.runDir, "fills");
			const fillPath = join(directory, `${holeId}.ts`);
			const kept: Fill = { bodyJs: fill.bodyJs, schemas: fill.schemas, commands: [...fill.script.commands] };
			// What a resume reads back: the body of the fill, its schemas, and the commands it may run.
			const stored = `${JSON.stringify(kept, null, "\t")}\n`;
			await mkdir(directory, { recursive: true });
			await writeFileAtomic(fillPath, fill.fillText);
			await writeFileAtomic(join(directory, `${holeId}.json`), stored);
			await writeFileAtomic(this.run.effectivePath, fill.effectiveText);
			// The file the main agent reads before the next fill or amend is the script that is
			// running. A saved workflow and a delegation are never rewritten: there scriptPath is effectivePath.
			if (this.run.scriptPath !== this.run.effectivePath) await writeFileAtomic(this.run.scriptPath, fill.effectiveText);
			// A stop may have come while the files were written: one whose journal entry the stop skips
			// must not be recorded as a fill either, so that a resume asks the hole again.
			if (this.state !== "running" || this.stopReason !== undefined || hole.status !== "waiting") return false;
			this.mergePhases(fill.script.phases);
			for (const info of fill.script.holes) this.holes.set(info.id, info);
			this.keepFill(holeId, kept);
			hole.status = "filled";
			hole.filledAt = this.now();
			hole.fillPath = relative(this.runDir, fillPath);
			this.touch();
			const value: Outcome = { ok: true, value: this.fillValue(kept) };
			for (const answer of this.parked.get(holeId) ?? []) answer(value);
			this.parked.delete(holeId);
			return true;
		});
	}

	/** Sends guidance to the running ask of an agent, or holds it for the agent's next ask. */
	steer(agentKey: string, message: string, mode: "steer" | "follow_up" = "steer"): Promise<"delivered" | "queued" | "missed"> {
		const key = this.agentKeyOf(agentKey);
		if (this.state !== "running" || this.stopReason !== undefined || key === undefined) return Promise.resolve("missed");
		return this.steerAgent(key, message, mode);
	}

	/**
	 * Sets how many asks the run may have in flight; a running run takes the new limit at its next
	 * ask, and one already waiting for a slot is admitted when the limit rises.
	 *
	 * @throws A `RangeError` when `limit` is not a whole number from 1 to the session's `maxConcurrentSubagentsPerSession`.
	 */
	setConcurrency(limit: number): void {
		const max = this.settings.maxConcurrentSubagentsPerSession;
		if (!Number.isInteger(limit) || limit < 1 || limit > max) {
			throw new RangeError(
				`The concurrency of a run must be a whole number from 1 to ${max}, the session's maxConcurrentSubagentsPerSession; ${limit} was given.`,
			);
		}
		this.run.options.maxConcurrency = limit;
		this.runSlots?.setLimit(this.runLimit());
		this.touch();
	}

	/** Adds a listener that sees the record on every change batch, at most once per 100 ms. Returns what removes it. */
	onChange(listener: (run: RunRecord) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	// ---------- Starting and ending ----------

	/** Resets what one attempt of the run holds in the record and keeps what the run keeps across its attempts. */
	private begin(): void {
		const run = this.run;
		this.startedAt = this.now();
		// From here this process drives the run, whatever the record says of the one that made it or last
		// ran it: a resume in another process must not go on reading as interrupted.
		run.ownerPid = process.pid;
		this.begun = true;
		// What the run was active before this attempt counts against its timeout; the time it lay
		// stopped, or paused, does not. The record keeps that time from write to write, so that a second
		// resume counts no time the run lay stopped, and a resume after a crash keeps the time before it.
		const kept = run.activeMs;
		this.activeBeforeMs = typeof kept === "number" && Number.isFinite(kept) ? Math.max(0, kept) : activeTimeBefore(run);
		if (Number.isFinite(Date.parse(run.startedAt ?? "")) && run.pausedAt !== undefined) {
			run.pausedMs += Math.max(0, this.startedAt - run.pausedAt);
			delete run.pausedAt;
		}
		run.startedAt ??= new Date(this.startedAt).toISOString();
		this.pausedBeforeMs = run.pausedMs;
		delete run.endedAt;
		delete run.stopReason;
		delete run.error;
		delete run.result;
		run.status = "running";
		// What the asks of the last execution ran of their active time counts against their limits
		// here as well, and so does what they spent on tool calls: the step of an ask keeps both, and this attempt makes its own steps, so they are read
		// before the steps are replaced.
		for (const step of run.steps) {
			if (step.kind !== "ask") continue;
			const { askKey, activeMs } = step as AskStep;
			if (typeof askKey !== "string") continue;
			if (typeof activeMs === "number" && Number.isFinite(activeMs) && activeMs > 0) {
				this.askClocks.set(askKey, activeMs);
			}
			if (typeof step.toolCalls === "number" && step.toolCalls > 0) this.askToolCalls.set(askKey, step.toolCalls);
		}
		// The steps, the phases, and the agents describe this execution of the script: a replay makes its own.
		run.steps.length = 0;
		for (const [index, state] of run.phaseStates.entries()) {
			state.index = index;
			state.state = "pending";
			state.entered = 0;
		}
		for (const agent of run.agents) {
			agent.state = "idle";
			agent.asks = 0;
			delete agent.activity;
		}
		for (const hole of run.holes) hole.reaches = 0;
		// The asks of the execution that went before are gone, and no child waits for the answer of a
		// question they asked: left pending, it would stop every wait at once.
		this.closeQuestions(undefined, CANCELLED_ATTEMPT);
		this.runSlots = createSlots(this.runLimit());
		this.armTimeout();
	}

	/**
	 * Seeds the fills of a run from the files under `fills/`: the record
	 * of the run says a hole was filled even when the line of its answer was lost from the journal,
	 * and the body the fill wrote is still on the disk, so every reach of the site is answered with
	 * it instead of the hole being asked again. What a replay reads from the journal wins: it hands
	 * the same body back, and it is read later.
	 */
	private async seedFills(): Promise<void> {
		const owed = this.run.holes.filter((hole) => hole.status === "filled" && !this.fills.has(hole.id));
		if (owed.length === 0) return;
		const directory = join(this.runDir, "fills");
		for (const hole of owed) {
			let record: unknown;
			try {
				record = JSON.parse(await readFile(join(directory, `${hole.id}.json`), "utf8"));
			} catch {
				// The file of the fill is gone or unreadable: the hole is asked again when its site is reached.
				continue;
			}
			if (typeof record !== "object" || record === null || Array.isArray(record)) continue;
			const { bodyJs, schemas, commands } = record as { bodyJs?: unknown; schemas?: unknown; commands?: unknown };
			if (typeof bodyJs !== "string" || typeof schemas !== "object" || schemas === null || Array.isArray(schemas)) continue;
			this.keepFill(hole.id, { bodyJs, schemas: schemas as Record<string, unknown>, commands: commandsOf(commands) });
			hole.fillPath ??= `fills/${hole.id}.ts`;
			this.touch();
		}
	}

	/** Keeps a fill, with the schemas it declares and the commands its body may run, so that every reach of its site is answered with it. */
	private keepFill(holeId: string, fill: Fill): void {
		this.fills.set(holeId, fill);
		Object.assign(this.schemas, fill.schemas);
		for (const command of fill.commands) this.commands.add(command);
	}

	/** What a script is handed for a reach of a filled site: the body to run, its schemas, and the commands it may run. */
	private fillValue(fill: Fill): { body: string; schemas: Record<string, unknown>; commands: string[] } {
		return { body: fill.bodyJs, schemas: fill.schemas, commands: [...fill.commands] };
	}

	/** The most asks this run may have in flight: its own limit, never above the session's. */
	private runLimit(): number {
		return Math.max(1, Math.min(this.run.options.maxConcurrency, this.settings.maxConcurrentSubagentsPerSession));
	}

	/** Where the clock of the sandbox starts: where the run first started, so that a resumed script reads the same time. */
	private clockStart(): number {
		const firstStart = Date.parse(this.run.startedAt ?? "");
		return Number.isFinite(firstStart) ? firstStart : this.startedAt;
	}

	/** What a finished script means for the run. */
	private async outcomeOf(result: CodemodeResult): Promise<RunOutcome> {
		if (result.ok) {
			// A rejected future that nothing handles ends the run, even when the rest of the script had
			// come to its end by then. What stays out of reach is a report the sandbox
			// queues after the script's own return: the sandbox posts its `done` from the turn that sees
			// the script's promise settle and drops whatever comes after it, so that report never
			// reaches the host.
			await this.locating;
			return this.rejection ?? { status: "completed", value: result.value };
		}
		const error = result.error;
		switch (error.kind) {
			case "script":
				if (isStallError(error)) return this.stalled();
				return {
					status: "errored",
					error: {
						name: textOf(error.name) === "" ? "Error" : (error.name as string),
						message: error.message,
						...(await this.locationOf(error.stack, textOf(error.name))),
					},
				};
			case "aborted":
				// The driver alone aborts the sandbox, and it knows why. The place of an unhandled
				// rejection is still being mapped when the sandbox stops for it.
				await this.locating;
				return this.ending ?? { status: "stopped", stopReason: this.stopReason ?? "interrupted" };
			case "timeout":
				return { status: "stopped", stopReason: "budget", error: { name: "BudgetExceeded", message: error.message } };
			default:
				return { status: "errored", error: { name: "SandboxError", message: error.message } };
		}
	}

	/** What a script that waits on a promise nothing can settle means: a deadlock on a channel, or a stall. */
	private stalled(): RunOutcome {
		const waiting = [...this.channels.values()].filter((channel) => channel.open && channel.waiting > 0);
		if (waiting.length === 0) {
			return {
				status: "errored",
				error: {
					name: "ScriptStalled",
					message:
						"The script waits on a promise that nothing can settle: no ask, command, or read is in flight, and no channel has a waiting receiver.",
				},
			};
		}
		const named = waiting.map((channel) =>
			channel.name === undefined
				? `the unnamed channel created at ${channel.site}`
				: `the channel ${JSON.stringify(channel.name)} (created at ${channel.site})`,
		);
		return {
			status: "errored",
			error: {
				name: "ChannelDeadlock",
				message: `The script waits on ${named.join(" and ")} and nothing in flight can send to ${waiting.length === 1 ? "it" : "them"}: close the channel, or send to it from a branch that is still running.`,
			},
		};
	}

	/**
	 * The script location of an uncaught error. The innermost frame wins: a
	 * frame of a fill reads `<input>:L:C`, where `L - 1` is the line of the fill's JavaScript; a
	 * frame of the script is mapped back through the source map; a coded error that the sandbox
	 * reports without a stack is placed at the call that was answered with it.
	 */
	private async locationOf(stack: string | undefined, name: string): Promise<{ location?: string }> {
		const { mapLocation } = await loadCompiler();
		const text = stack ?? "";
		const innermost = text.split("\n").find((line) => /^\s*at\s/.test(line)) ?? "";
		const inFill = FILL_FRAME.exec(innermost);
		const located = this.located ?? this.script;
		if (inFill !== null) {
			const line = Number(inFill[1]) - 1;
			// The fill that runs is the one filled last whose body reaches that line: a nested hole is filled after the hole it sits in.
			const hole = this.run.holes
				.filter((candidate) => (this.fills.get(candidate.id)?.bodyJs.split("\n").length ?? 0) >= line)
				.at(-1);
			const file = hole?.fillPath ?? "fills/<input>";
			return { location: `${file}:L${Math.max(1, line - 1)}:C${Number(inFill[2])}` };
		}
		for (const frame of scriptFrames(text, located.preludeLines)) {
			const mapped = mapLocation(located, frame.line, frame.column);
			if (mapped !== undefined) return { location: `L${mapped.line}:C${mapped.column}` };
		}
		const location = this.lastFailure?.code === name ? locationOfSite(this.lastFailure.site) : undefined;
		return location === undefined ? {} : { location };
	}

	/** Asks the run to stop, also a paused one: the sandbox is aborted and everything in flight is ended. */
	private requestStop(reason: StopReason, error?: RunOutcome["error"]): void {
		if (this.state !== "running" || this.stopReason !== undefined) return;
		this.stopReason = reason;
		this.ending ??= { status: "stopped", stopReason: reason, ...(error === undefined ? {} : { error }) };
		this.halt();
	}

	/** Ends the run with a failure no script can catch: a stall, a journal that stopped, a limit that was reached. */
	private requestFailure(error: NonNullable<RunOutcome["error"]>, reason?: StopReason): void {
		if (this.state !== "running" || this.ending !== undefined) return;
		this.ending = reason === undefined ? { status: "errored", error } : { status: "stopped", stopReason: reason, error };
		if (reason !== undefined) this.stopReason = reason;
		this.halt();
	}

	/** Ends the run where it stands: everything it started is aborted, and from here its clock stands still. */
	private halt(): void {
		this.ended ??= this.now();
		const reason = new Error(this.ending?.error?.message ?? "The run was stopped");
		this.activity.abort(reason);
		this.vm.abort(reason);
	}

	/** Ends the run with `outcome`: nothing it started goes on, the record says how it ended, and that is persisted. */
	private async settle(outcome: RunOutcome): Promise<void> {
		if (this.state === "settled") return;
		this.state = "settled";
		this.paused = false;
		this.openGate();
		for (const timer of [this.watchdogTimer, this.timeoutTimer, this.quietTimer, this.flushTimer]) this.clear(timer);
		this.watchdogTimer = undefined;
		this.timeoutTimer = undefined;
		this.quietTimer = undefined;
		this.flushTimer = undefined;
		this.activity.abort(new Error("The run ended"));
		// Every command in flight is being ended through the signal: its death is part of the settle,
		// and a command that ended on its own is over already, so this never holds a settle that has
		// nothing to wait for. A stopped command settles at the latest when its escalation to SIGKILL
		// has had its time, so the waits are bounded by that grace and its escalation; the margin on
		// top of it is for the polling of what is left of a group and for a loaded event loop. A
		// command promise that outlives its child all the same, as one whose streams a grandchild the
		// command left behind still holds open can, must not hold the settle past the bound: past it
		// the settle proceeds regardless, as it did before the wait was added.
		let cap: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				Promise.allSettled([...this.runningCommands]),
				new Promise<void>((resolve) => {
					cap = setTimeout(resolve, KILL_GRACE_MS + KILL_FALLBACK_MS + COMMAND_SETTLE_MARGIN_MS);
					// The grace periods it bounds are real time, not the clock of the run, so this is too.
					cap.unref();
				}),
			]);
		} finally {
			clearTimeout(cap);
		}
		// The run ended when the driver ended it, or now, when the script did: from here its clock stands still.
		const now = this.clock();
		this.ended = now;
		// A question has no state of its own, and one nobody answers must leave the waiting set: its
		// time and its answer say that the run ended first, whichever ask was going to carry it.
		this.closeQuestions(undefined, CANCELLED_RUN);
		for (const ask of [...this.asks.values()]) this.endAsk(ask);
		this.asks.clear();
		for (const call of [...this.calls.values()]) this.drop(call);
		for (const resolve of this.drainWaiters.splice(0)) resolve();
		if (this.run.pausedAt !== undefined) {
			this.run.pausedMs += Math.max(0, now - this.run.pausedAt);
			delete this.run.pausedAt;
		}
		for (const hole of this.run.holes) {
			if (hole.status === "waiting") hole.status = "cancelled";
		}
		for (const agent of this.run.agents) {
			agent.state = "idle";
			delete agent.activity;
		}
		this.closePhases(outcome.status);
		this.run.status = outcome.status;
		if (outcome.stopReason !== undefined) this.run.stopReason = outcome.stopReason;
		this.run.error = outcome.error;
		this.run.result = outcome.status === "completed" ? { value: outcome.value } : undefined;
		this.run.endedAt = new Date(now).toISOString();
		this.outcome = outcome;
		if (outcome.status === "completed") await this.removeWorktrees();
		await this.options.journal.close().catch(nothing);
		void this.sandbox?.close().catch(nothing);
		this.flush();
		await this.persisting;
		this.resolveSettled(outcome);
	}

	/** Removes the worktrees of a completed run and keeps their patches. */
	private async removeWorktrees(): Promise<void> {
		for (const agent of this.run.agents) {
			if (agent.worktree === undefined) continue;
			await removeWorktree(this.cwd, agent.worktree, this.runDir).catch(nothing);
		}
	}

	// ---------- The sandbox ----------

	/** The script made a call: it is recorded, routed, and answered. */
	private onCall(hostCall: CodemodeHostCall): void {
		const request = hostCall.args;
		if (this.state !== "running" || typeof request !== "object" || request === null) return;
		const call: Call = {
			id: hostCall.id,
			op: textOf((request as ScriptRequest).op),
			request: request as ScriptRequest,
			key: "",
			settled: false,
			step: undefined,
			ask: undefined,
			reuse: undefined,
			meta: undefined,
			cancel: undefined,
		};
		// The sandbox reached the host: it is not stuck now. Should it compute without end from here, the
		// watchdog counts from now. Only a call the script waits for says that: a notification it does not
		// wait for lets it progress by nothing, and a loop that makes nothing else is a loop without an
		// await. Armed again at each of those, the watchdog would never fire for `for (;;) { log("x"); }`.
		if (!FIRE_AND_FORGET.has(call.op)) this.armWatchdog();
		this.calls.set(call.id, call);
		void this.route(call);
	}

	/** The sandbox processed a result and has nothing to run until the next one. */
	private onIdle(): void {
		this.computing = Math.max(0, this.computing - 1);
		// Results may still be with the sandbox, which computes with the oldest of them: the watchdog keeps the
		// deadline it has. Armed again from here, a report that reached the host late, after the clock had moved on,
		// would count as computing the time since the sandbox went idle, and so let a script that computes without
		// end run on for that much longer.
		if (this.computing === 0) this.clear(this.watchdogTimer);
		this.checkQuiet();
	}

	/**
	 * Arms the watchdog. It is armed when a result goes to the sandbox and again
	 * when the sandbox makes a call the script waits for, and it is cleared once the sandbox has
	 * reported idle for every result: so it never fires while the script waits on a result, only while
	 * the sandbox computes.
	 */
	private armWatchdog(): void {
		this.clear(this.watchdogTimer);
		this.watchdogTimer = undefined;
		if (this.state !== "running" || this.computing === 0 || this.watchdogMs <= 0) return;
		this.watchdogTimer = this.timers.set(() => {
			this.watchdogTimer = undefined;
			this.requestFailure({
				name: "ScriptStalled",
				message: `The script computed for ${this.watchdogMs} ms without awaiting: it loops without an ask, a command, a read, or a channel.`,
			});
		}, this.watchdogMs);
	}

	/**
	 * Looks for a replay that can move no further, once everything that was
	 * ready has been delivered: the journal is not drained, the sandbox waits, and the result
	 * recorded next has no call that asks for it.
	 */
	private checkQuiet(): void {
		if (this.plan === undefined || this.state !== "running") return;
		this.clear(this.quietTimer);
		this.quietTimer = this.timers.set(() => {
			this.quietTimer = undefined;
			const plan = this.plan;
			if (plan === undefined || this.state !== "running" || plan.drained || this.computing > 0) return;
			if (!plan.waitingForCall()) return;
			this.requestFailure({
				name: "JournalDivergence",
				message: `The script does not ask for what the journal recorded next, the result with the key ${JSON.stringify(plan.expectedKey())}, so the replay cannot go on. Amend the run instead of resuming it.`,
			});
		}, 0);
	}

	/** Stops a timer, when it is set. */
	private clear(timer: unknown): void {
		if (timer !== undefined) this.timers.clear(timer);
	}

	// ---------- Routing ----------

	/** Answers a call: from the journal, from the cache, or by its handler, whose result is journaled first. */
	private async route(call: Call): Promise<void> {
		try {
			// A call that reaches the host while the run is ending is dropped like the ones in flight.
			if (this.stopped(call)) return;
			// The report of a rejected future that nothing handles ends the run. It is
			// answered by nothing: the script does not look at the answer.
			if (call.op === "unhandled") {
				this.unhandled(call.request as UnhandledScriptRequest);
				return;
			}
			this.noteRequest(call);
			call.key = this.keyOf(call.request);
			// The step keeps the key the ask answers under, so that a resume finds the active time the step already holds.
			if (call.step !== undefined && call.step.kind === "ask") (call.step as AskStep).askKey = call.key;
			const plan = this.plan;
			if (plan !== undefined) {
				const claim = plan.claim(call.key);
				if (claim !== undefined) {
					await this.replay(call, claim);
					return;
				}
			}
			this.refuseWithoutSite(call);
			const cached = this.takeCached(call);
			if (cached !== undefined) {
				this.noteReused(call, cached, "cached");
				await this.commit(call, this.valueFor(call, cached, "cached"));
				return;
			}
			const outcome = await this.live(call);
			if (outcome !== undefined) await this.commit(call, outcome);
		} catch (error) {
			await this.commit(call, toOutcome(error));
		}
	}

	/**
	 * Refuses a live request that carries no call site. The transform ends every
	 * call it made with the site the call was written at, so a request without one reached the
	 * facade through a value the compiler could not follow, as `const h: any = agent(…); h.ask(…)`.
	 * It is answered with an error the script can catch, and nothing runs for it.
	 *
	 * It stands after the claim of a replay, which hands a recorded refusal back like any result,
	 * and before the cache of an amend, which must not answer it under the key of a call that was.
	 */
	private refuseWithoutSite(call: Call): void {
		if (!lacksSite(call.request)) return;
		throw new CodedError(
			"CallSiteMissing",
			`The ${call.op} reached the host without a call site, so the run does not serve it: a call the script makes where the compiler ` +
				"can see it carries the site it was made from, and this one reached the facade through a value the compiler could not " +
				"follow. Call the facade directly, where it is named.",
		);
	}

	/** A replay: the recorded result is delivered in its recorded order, and its step is marked `replayed`. */
	private async replay(call: Call, claim: ReplayClaim): Promise<void> {
		await claim.ready;
		if (this.gone(call)) return;
		const plan = this.plan;
		if (plan === undefined) return;
		this.noteReused(call, claim.entry, "replayed");
		this.deliver(call, claim.entry.now, this.valueFor(call, claim.entry, "replayed"));
		plan.markDelivered(call.key);
		// A live result waits until the journal is drained: the last recorded delivery lets them through.
		if (plan.drained) {
			for (const resolve of this.drainWaiters.splice(0)) resolve();
		}
	}

	/**
	 * The recorded result an amend reuses for a call, or `undefined` when the call runs live. Only finished work is reused: a recorded failure runs again. Once the cache is closed,
	 * nothing is reused that read or changed the world, and neither is an ask whose subagent touched
	 * anything; an ask whose subagent only answered keeps settling from the cache.
	 */
	private takeCached(call: Call): JournalEntry | undefined {
		if (this.cache === undefined || !CACHEABLE_OPS.includes(call.op)) return undefined;
		const entry = this.cache.take(call.key);
		if (entry === undefined || !entry.outcome.ok) return undefined;
		if (call.op === "ask") return (entry.meta as EntryMeta | undefined)?.touched === "none" ? entry : undefined;
		return this.cacheOpen ? entry : undefined;
	}

	/** Closes the cache of an amend: from here on nothing is reused that read or changed the world. */
	private closeCache(): void {
		this.cacheOpen = false;
	}

	/** The key of a request. */
	private keyOf(request: ScriptRequest): string {
		switch (request.op) {
			case "ask":
				return askKey(
					agentKey(request.agent),
					numberOf(request.ordinal),
					textOf(request.instructions),
					this.askContextOf(request),
				);
			case "steer":
				return steerKey(agentKey(request.agent), textOf(request.message), request.mode === "follow_up" ? "follow_up" : "steer");
			case "run":
				return runKey(textOf(request.cmd), request.args, request.opts);
			case "artifact": {
				const id = textOf(request.id);
				return artifactKey(id, this.nextCount(`artifact${SEPARATOR}${id}`));
			}
			default:
				break;
		}
		if (request.op === "glob" || request.op === "read" || request.op === "grep") return argsKey(request.op, request.args);
		if (request.op === "git") return argsKey("git", [textOf(request.fn), ...(Array.isArray(request.args) ? request.args : [])]);
		const site = siteOf(request);
		return siteKey(request.op, site, this.nextCount(`${request.op}${SEPARATOR}${site}`));
	}

	/**
	 * Everything an ask carries that changes what its answer means, as one deterministic string for
	 * its key. The persona and the request hold the model, the schema reference, the working
	 * directory, the worktree, and the ask's own budgets; the schema's definition is read from the
	 * compiled script, which is fixed for the whole run. State that grows while a run goes on (agent
	 * definitions, fills, the record) is left out: a replay has to compute the same key it wrote the
	 * first time. The fields are put into the object in a fixed order, so the JSON does not depend on
	 * the order in which a script wrote the persona.
	 */
	private askContextOf(request: AskScriptRequest): string {
		const persona = recordOf(request.persona);
		const reference = textOf(request.schemaRef);
		return JSON.stringify({
			persona: {
				system: persona.system,
				mcp: persona.mcp,
				maxToolCalls: persona.maxToolCalls,
				timeoutMs: persona.timeoutMs,
				cwd: persona.cwd,
				outputPath: persona.outputPath,
				model: persona.model,
				worktree: persona.worktree,
				context: persona.context,
				label: persona.label,
			},
			model: textOf(request.model),
			schemaRef: reference,
			schema: this.script.schemas[reference],
			worktree: request.worktree === true,
			cwd: textOf(request.cwd),
			timeoutMs: request.timeoutMs,
			outputPath: textOf(request.outputPath),
		});
	}

	/** The next request made under an id: the `n` of a key. */
	private nextCount(id: string): number {
		const count = (this.counts.get(id) ?? 0) + 1;
		this.counts.set(id, count);
		return count;
	}

	/** Whether a call can no longer be answered: it was dropped, or the run is over. */
	private gone(call: Call): boolean {
		return call.settled || this.state !== "running";
	}

	/**
	 * Whether a stop, a failure, or the end of the run made a call drop: one that arrives or goes on
	 * after that is answered by nothing and journaled by nothing.
	 */
	private stopped(call: Call): boolean {
		return this.gone(call) || this.stopReason !== undefined || this.ending !== undefined;
	}

	/**
	 * Ends the run for a rejected `future()` that nothing handles, as it ends for an
	 * error the script throws: with the name and the message of the error, and where its stack says.
	 * Everything the run started is ended at once; the place is mapped while the sandbox stops.
	 */
	private unhandled(request: UnhandledScriptRequest): void {
		const name = optionalText(request.name) ?? "Error";
		const error = { name, message: textOf(request.message) };
		this.rejection = { status: "errored", error };
		this.requestFailure(error);
		const stack = optionalText(request.stack);
		if (stack === undefined) return;
		this.locating = this.locationOf(stack, name).then((found) => {
			if (this.ending?.error === error && found.location !== undefined) this.ending.error.location = found.location;
		}, nothing);
	}

	/** A live result: appended to the journal first, and in a replay delivered only once the journal is drained. */
	private async commit(call: Call, outcome: Outcome): Promise<void> {
		// A stop drops the calls in flight without journaling them, so that a resume runs them again.
		if (this.stopped(call)) return;
		if (this.plan !== undefined && !this.plan.drained) {
			await new Promise<void>((resolve) => {
				this.drainWaiters.push(resolve);
			});
			if (this.stopped(call)) return;
		}
		// The journal records the first log lines of a run and no more: a script that logs without end
		// must not grow it without end. A line it no longer records is answered all the same, with no
		// line of its own, since the sandbox waits for an answer to every call.
		if (call.op === "log" && this.journaledLogs >= MAX_JOURNALED_LOGS) {
			this.deliver(call, this.now(), outcome);
			return;
		}
		// A log line is counted before its line is written: the calls queued behind it in the journal must
		// see it, or a flood would record every line that arrived before the first one was written.
		if (call.op === "log") this.journaledLogs++;
		let entry: JournalEntry;
		try {
			entry = await this.options.journal.append({ now: this.now(), op: call.op, key: call.key, outcome, meta: call.meta });
		} catch (error) {
			if (call.op === "log") this.journaledLogs--;
			this.requestFailure({
				name: "JournalError",
				message: `The result of the ${call.op} at ${siteOf(call.request)} could not be written to the journal: ${messageOf(error)}`,
			});
			return;
		}
		this.deliver(call, entry.now, outcome);
	}

	/**
	 * Hands a result to the sandbox, and ends the step of the call. The result is numbered by the order
	 * the sandbox is handed results in, one more than the last: a result the journal does not record
	 * takes a number all the same, since the sandbox applies them strictly in that order.
	 */
	private deliver(call: Call, now: number, outcome: Outcome): void {
		if (call.settled) return;
		call.settled = true;
		this.calls.delete(call.id);
		call.cancel = undefined;
		this.finishStep(call, outcome, now);
		const sandbox = this.sandbox;
		// The script may have ended before the result was ready: a branch that nobody waits for.
		if (sandbox === undefined || sandbox.finished) return;
		const seq = ++this.deliveries;
		try {
			sandbox.deliver(seq, now, call.id, outcome);
		} catch (error) {
			this.requestFailure({
				name: "SandboxError",
				message: `The sandbox refused result ${seq}, the ${call.op} at ${siteOf(call.request)}: ${messageOf(error)}`,
			});
			return;
		}
		// The sandbox computes with the result until it reports idle. A stretch of computing begins here only when
		// nothing else is with the sandbox; a stretch that goes on keeps its deadline, so that a result the journal
		// handed over late, after the clock moved on, does not stretch it.
		const waiting = this.computing === 0;
		this.computing++;
		if (waiting) this.armWatchdog();
	}

	/**
	 * The outcome a journal entry hands the script for an ask: `{ value, worktree? }` with the
	 * worktree of this run. The one the predecessor recorded points at its own directory.
	 */
	private valueFor(call: Call, entry: JournalEntry, how: "replayed" | "cached"): Outcome {
		const recorded = entry.outcome;
		if (!recorded.ok || call.op !== "ask") return recorded;
		const value = recordOf(recorded.value);
		const agent = this.agents.get(agentKey((call.request as AskScriptRequest).agent));
		const answer: Record<string, unknown> = {};
		for (const [field, held] of Object.entries(value)) {
			if (field !== "worktree") answer[field] = held;
		}
		if (agent?.worktree !== undefined) return { ok: true, value: { ...answer, worktree: this.worktreeValue(agent.worktree) } };
		return how === "cached" && Object.hasOwn(value, "worktree") ? { ok: true, value: answer } : recorded;
	}

	/** Drops a call without a result, as a stop does: nothing is journaled, so on a resume the same call runs again. */
	private drop(call: Call): void {
		if (call.settled) return;
		call.settled = true;
		this.calls.delete(call.id);
		const cancel = call.cancel;
		call.cancel = undefined;
		cancel?.();
		const step = call.step;
		if (step === undefined || FINAL_STATES.has(step.state)) return;
		step.state = "cancelled";
		step.endedAt = this.clock();
		delete step.activity;
		delete step.writing;
		delete step.retryAt;
		const tally = this.tallyOf(step.phase);
		tally.active = Math.max(0, tally.active - 1);
		if (step.kind === "ask") this.reportAsk(call, step);
	}

	// ---------- The record ----------

	/**
	 * Notes a request as it arrives: the phase it was made in is where the run is, the step it makes,
	 * and the mirror of a channel event.
	 *
	 * Where the script stands is told by every request, in the order they arrive, and by nothing
	 * else: a marker is one, and so is what follows a block or a function that held a marker, since
	 * the compiler writes the phase the plan gives each call site into the call itself. Told by
	 * markers alone the host went on reading the phase inside the block as the one the run was in,
	 * while the plan puts what follows in the phase around it. Two branches that interleave pass the
	 * run from one phase to the other with each request, as each request carries the phase of its own.
	 */
	private noteRequest(call: Call): void {
		const request = call.request;
		// A request without a call site is refused in `route`, or handed back from the journal: it makes
		// no step and moves no phase.
		if (lacksSite(request)) return;
		if (request.op === "phase") this.enterPhase(textOf(request.name));
		else this.followPhase(phaseOf(request));
		const kind = stepKindOf(request);
		if (kind !== undefined) {
			// An ask is listed by the label its task or its definition gave it, and by what it does otherwise.
			const label =
				kind === "ask"
					? (shortName(recordOf((request as AskScriptRequest).persona).label) ??
						this.definitionLabelOf(request as AskScriptRequest) ??
						labelOf(request))
					: labelOf(request);
			const step: StepRecord = {
				id: call.id,
				kind,
				phase: phaseOf(request),
				site: siteOf(request),
				label,
				state: "queued",
			};
			if (kind === "ask") step.agent = displayName((request as AskScriptRequest).agent);
			call.step = step;
			this.run.steps.push(step);
			const tally = this.tallyOf(step.phase);
			tally.steps++;
			tally.active++;
		}
		// The mirror is state of the host, which a replayed trail builds up again.
		if (request.op === "chan") this.mirror(request);
		this.touch();
	}

	/** The label the definition of the agent the ask reads gives it, when it has one and it is known here. */
	private definitionLabelOf(request: AskScriptRequest): string | undefined {
		if (!("name" in request.agent)) return undefined;
		return this.knownDefinition(agentKey(request.agent), request.agent.name)?.label;
	}

	/** Brings the record up to what a replayed or a cached result says, as its handler would have. */
	private noteReused(call: Call, entry: JournalEntry, how: "replayed" | "cached"): void {
		const meta = { ...recordOf(entry.meta) } as EntryMeta;
		call.reuse = how;
		call.meta = meta;
		const request = call.request;
		// A request without a call site was refused, and the journal hands a refusal back as it is: nothing
		// is brought up for it.
		if (lacksSite(request)) return;
		switch (request.op) {
			case "ask":
				this.noteReusedAsk(request, meta);
				break;
			case "artifact":
				// What a replay published is on the disk of this run; what a cached result named is in the directory of the predecessor.
				if (how === "replayed" && meta.artifact !== undefined) this.recordArtifact(meta.artifact);
				break;
			case "declare":
				this.declarePreset(request);
				break;
			case "hole":
				this.noteFilled(request, entry);
				break;
			case "steer": {
				// A message that waited for the next ask when the run stopped waits for it again. One
				// that an ask of the agent took before the stop does not: that ask is replayed with the
				// rest, and the message would reach the first ask that runs live a second time.
				const key = agentKey(request.agent);
				if (how === "replayed" && entry.outcome.ok && entry.outcome.value === "queued" && !this.steerTaken(entry, key)) {
					this.queueSteer(key, textOf(request.message), request.mode === "follow_up" ? "follow_up" : "steer");
				}
				break;
			}
			default:
				// A log line and a reported item are in the record of a resumed run already.
				break;
		}
	}

	/**
	 * Whether an ask of the agent ended after the steer was recorded to wait for its next ask. Such
	 * an ask is the one the message was held for: it took the message once it was on its turn.
	 */
	private steerTaken(steer: JournalEntry, key: string): boolean {
		return this.options.journal.entries.some(
			(entry) => entry.seq > steer.seq && entry.op === "ask" && (entry.meta as EntryMeta | undefined)?.agent === key,
		);
	}

	/** Brings an agent up to what the journal says about an ask of it that is answered again. */
	private noteReusedAsk(request: AskScriptRequest, meta: EntryMeta): void {
		const key = agentKey(request.agent);
		const agent = this.agentFor(key, request.agent);
		agent.asks++;
		if (meta.sessionFile !== undefined && agent.sessionFile === undefined) agent.sessionFile = meta.sessionFile;
		if (meta.worktree !== undefined && agent.worktree === undefined) {
			agent.worktree = meta.worktree;
			if (!this.run.worktreeAgents.includes(key)) this.run.worktreeAgents.push(key);
		}
		if (meta.persona !== undefined && agent.persona === undefined) agent.persona = meta.persona;
		if (meta.model !== undefined && agent.model === undefined) agent.model = meta.model;
	}

	/** Learns the body of a hole from the answer the journal recorded, so that every later reach is answered at once. */
	private noteFilled(request: HoleScriptRequest, entry: JournalEntry): void {
		const hole = this.holeRecord(request);
		hole.reaches++;
		const recorded = entry.outcome;
		if (!recorded.ok) return;
		const value = recordOf(recorded.value);
		if (typeof value.body !== "string") return;
		const schemas = recordOf(value.schemas);
		this.keepFill(hole.id, { bodyJs: value.body, schemas, commands: commandsOf(value.commands) });
		hole.status = "filled";
		hole.fillPath ??= `fills/${hole.id}.ts`;
		this.touch();
	}

	/** Ends the step of an answered call with what the answer says. */
	private finishStep(call: Call, outcome: Outcome, now: number): void {
		const step = call.step;
		if (step === undefined) return;
		const meta = call.meta as EntryMeta | undefined;
		step.endedAt = now;
		delete step.retryAt;
		if (call.reuse !== undefined) {
			step.state = call.reuse;
			step.startedAt = now;
			if (meta?.usage !== undefined) step.usage = usageOf(meta.usage);
			if (meta?.touched !== undefined) step.touched = meta.touched;
			if (meta?.toolCalls !== undefined) step.toolCalls = meta.toolCalls;
		} else {
			step.state = outcome.ok ? "done" : "failed";
			if (!outcome.ok) {
				step.error = outcome.message;
				if (outcome.code !== undefined) this.lastFailure = { code: outcome.code, site: step.site };
			}
		}
		delete step.activity;
		delete step.writing;
		const tally = this.tallyOf(step.phase);
		tally.active = Math.max(0, tally.active - 1);
		if (call.reuse !== undefined) tally.reused++;
		if (step.phase !== this.currentPhase && tally.active === 0) this.leavePhase(step.phase);
		if (step.kind === "ask") this.reportAsk(call, step);
		this.touch();
	}

	/** What the phases of the run count, by name. */
	private tallyOf(phase: string): PhaseTally {
		let tally = this.tallies.get(phase);
		if (tally === undefined) {
			tally = { steps: 0, active: 0, reused: 0 };
			this.tallies.set(phase, tally);
		}
		return tally;
	}

	/** The script entered a phase: it is the current one, and the one before it is closed when nothing of it is going on. */
	private enterPhase(name: string): void {
		let index = this.run.phases.findIndex((phase) => phase.name === name);
		if (index === -1) {
			// A phase first entered inside a fill is added to the run when it is entered.
			index = this.run.phases.length;
			this.run.phases.push({ index, name, successors: [], asks: 0, commands: 0, loop: false });
			this.run.phaseStates.push({ index, state: "pending", entered: 0 });
		}
		if (this.currentPhase !== "" && this.currentPhase !== name) this.leavePhase(this.currentPhase);
		this.currentPhase = name;
		const state = this.run.phaseStates[index];
		if (state === undefined) return;
		state.state = "active";
		state.entered++;
		this.touch();
	}

	/**
	 * Makes the phase a request was made in the current one, without a marker: the script came out
	 * of a block or a function that held one, or a branch went on in its own phase while another had
	 * asked in another. As the plan sees it that phase was never left, so it is not entered again:
	 * it is active once more, and the phase that was current is closed once none of its steps is
	 * going on. `""` is no phase, which is where a script stands after a block that held its first
	 * marker.
	 */
	private followPhase(name: string): void {
		if (name === this.currentPhase) return;
		if (this.currentPhase !== "") this.leavePhase(this.currentPhase);
		this.currentPhase = name;
		const state = this.run.phaseStates[this.run.phases.findIndex((phase) => phase.name === name)];
		if (state !== undefined && state.state !== "active") state.state = "active";
		this.touch();
	}

	/** Closes a phase once none of its steps is going on: every step of it was answered from the journal or the cache, or none was. */
	private leavePhase(name: string): void {
		const index = this.run.phases.findIndex((phase) => phase.name === name);
		const state = this.run.phaseStates[index];
		if (state === undefined || state.state !== "active") return;
		const tally = this.tallyOf(name);
		if (tally.active > 0) return;
		state.state = tally.steps > 0 && tally.reused === tally.steps ? "cached" : "done";
	}

	/** Gives every phase that is still active its last state: what a completed run finished, or where one that did not finish stood. */
	private closePhases(status: RunOutcome["status"]): void {
		const failed = status === "completed" ? -1 : this.run.phases.findIndex((phase) => phase.name === this.failedPhase());
		for (const [index, state] of this.run.phaseStates.entries()) {
			if (state.state !== "active") continue;
			if (status === "completed") {
				const tally = this.tallyOf(this.run.phases[index]?.name ?? "");
				state.state = tally.steps > 0 && tally.reused === tally.steps ? "cached" : "done";
			} else state.state = index === failed ? "failed" : "pending";
		}
	}

	/** The phase a run that did not finish stood in: that of the call answered with the failure, or the last one entered. */
	private failedPhase(): string {
		const site = this.lastFailure?.site;
		const failed = this.run.steps.find((step) => step.state === "failed" && (site === undefined || step.site === site));
		return failed?.phase ?? this.currentPhase;
	}

	/** Merges the phases of the effective script into the run, as a fill does: new ones are added, known ones keep their state. */
	private mergePhases(phases: CompiledScript["phases"]): void {
		if (phases.length === 0) return;
		const before = new Map(this.run.phases.map((phase, index) => [phase.name, this.run.phaseStates[index]] as const));
		const merged: PhaseNode[] = phases.map((info) => ({
			index: 0,
			name: info.name,
			successors: [...info.successors],
			asks: info.asks,
			commands: info.commands,
			loop: info.loop,
		}));
		// A phase the script entered that the compiled text does not name is kept.
		for (const phase of this.run.phases) {
			if (!merged.some((candidate) => candidate.name === phase.name))
				merged.push({ ...phase, successors: [...phase.successors] });
		}
		this.run.phases.length = 0;
		this.run.phaseStates.length = 0;
		for (const [index, phase] of merged.entries()) {
			const previous = before.get(phase.name);
			this.run.phases.push({ ...phase, index });
			this.run.phaseStates.push({ index, state: previous?.state ?? "pending", entered: previous?.entered ?? 0 });
		}
	}

	/** The record of a subagent, made when the host first hears of it: at its first ask, or when the script steers it. */
	private agentFor(key: string, identity: AgentIdentity): AgentRecord {
		const known = this.agents.get(key);
		if (known !== undefined) return known;
		const record: AgentRecord = { key, name: displayName(identity), asks: 0, state: "idle" };
		this.agents.set(key, record);
		this.run.agents.push(record);
		return record;
	}

	/** The one record of a hole site, made when the site is first reached. */
	private holeRecord(request: HoleScriptRequest): HoleRecord {
		const site = siteOf(request);
		const id = holeIdOf(site);
		const known = this.run.holes.find((hole) => hole.id === id);
		if (known !== undefined) return known;
		const info = this.holes.get(id);
		let position = { line: 0, column: 0 };
		try {
			position = parseSite(site);
		} catch {
			// A site that is not a call site has no line: the record keeps the site as it was sent.
		}
		const keys = Array.isArray(request.snapshotKeys) ? request.snapshotKeys : [];
		const record: HoleRecord = {
			id,
			site,
			name: textOf(request.name),
			typeName: info?.typeName ?? "",
			prompt: textOf(request.prompt),
			line: info?.line ?? position.line,
			column: info?.column ?? position.column,
			bindings:
				info?.bindings.map((binding) => ({ ...binding })) ?? keys.map((name) => ({ name: textOf(name), type: "unknown" })),
			status: "waiting",
			reaches: 0,
			askedAt: this.now(),
		};
		this.run.holes.push(record);
		return record;
	}

	/** Mirrors an event of a channel, by which a stall can name the channel. */
	private mirror(request: ChanScriptRequest): void {
		const id = numberOf(request.channelId);
		if (request.event === "create") {
			this.channels.set(id, {
				id,
				name: textOf(request.name) === "" ? undefined : request.name,
				site: siteOf(request),
				open: true,
				waiting: 0,
			});
			return;
		}
		const channel = this.channels.get(id);
		if (channel === undefined) return;
		switch (request.event) {
			case "wait":
				channel.waiting++;
				break;
			case "receive":
			// A receiver that goes away without a value leaves as many waiting as one that was given an item.
			case "leave":
				channel.waiting = Math.max(0, channel.waiting - 1);
				break;
			case "close":
				channel.open = false;
				channel.waiting = 0;
				break;
			default:
				break;
		}
	}

	/** Records a preset declaration as an artifact of its kind with its spec. */
	private declarePreset(request: DeclareScriptRequest): void {
		const id = textOf(request.id);
		if (this.run.artifacts.some((artifact) => artifact.id === id)) return;
		const spec = recordOf(request.spec);
		this.run.artifacts.push({
			id,
			kind: request.kind,
			title: typeof spec.title === "string" && spec.title !== "" ? spec.title : id,
			version: 1,
			primary: spec.primary === true,
			spec: request.spec,
			items: [],
		});
		this.touch();
	}

	/** Records what the artifact store holds for an id, keeping the items that were attached to it. */
	private recordArtifact(record: ArtifactRecord): void {
		const existing = this.run.artifacts.find((artifact) => artifact.id === record.id);
		if (existing === undefined) this.run.artifacts.push({ ...record, items: [] });
		else Object.assign(existing, record, { items: existing.items });
		this.touch();
	}

	/** The worktree of an agent with absolute paths, as the facade shows it. */
	private worktreeValue(record: WorktreeRecord): { path: string; branch: string; patchPath: string } {
		return { path: join(this.runDir, record.path), branch: record.branch, patchPath: join(this.runDir, record.patchPath) };
	}

	// ---------- The handlers ----------

	/** Runs what a live request asks for. Returns nothing when the call was dropped. */
	private async live(call: Call): Promise<Outcome | undefined> {
		const request = call.request;
		switch (request.op) {
			case "phase":
				// The phase was entered where the call arrived, as a replayed marker's is (see `noteRequest`).
				return NOTHING;
			case "log":
				this.keepLog(textOf(request.message), phaseOf(request));
				this.touch();
				return NOTHING;
			case "report":
				return this.report(request);
			case "artifact":
				return this.publish(call, request);
			case "declare":
				this.declarePreset(request);
				return NOTHING;
			case "chan":
				return NOTHING;
			case "hole":
				return this.hole(call, request);
			case "steer":
				return this.steered(request);
			case "run":
				return this.command(call, request);
			case "ask":
				return this.ask(call, request);
			case "unhandled":
				// Never reached: the report ends the run before a call is routed.
				return NOTHING;
			default:
				return this.read(call, request);
		}
	}

	/** Keeps a reported item, within the caps of the run: over one, the run fails. */
	private report(request: ReportScriptRequest): Outcome {
		const over = (message: string): Outcome => {
			this.requestFailure({ name: "ReportLimit", message });
			return NOTHING;
		};
		if (this.run.reports.length >= MAX_REPORTS) return over(`The run reported ${MAX_REPORTS} items, the most one run may.`);
		let bytes = 0;
		try {
			bytes = Buffer.byteLength(JSON.stringify(request.item) ?? "null", "utf8");
		} catch {
			// The facade sends what JSON can write; what cannot be measured is not kept.
			return over("A reported item cannot be written as JSON.");
		}
		if (bytes > MAX_REPORT_BYTES)
			return over(`A reported item is ${bytes} bytes; the most one item may hold is ${MAX_REPORT_BYTES}.`);
		const record: ReportRecord = { at: this.now(), phase: phaseOf(request), item: request.item };
		if (typeof request.tag === "string") record.tag = request.tag;
		this.run.reports.push(record);
		if (record.tag !== undefined) this.run.artifacts.find((artifact) => artifact.id === record.tag)?.items.push(request.item);
		this.touch();
		return NOTHING;
	}

	/** Keeps a line of the log of the run: the record holds the latest `MAX_LOGS` and counts the ones that made room. */
	private keepLog(message: string, phase: string): void {
		const logs = this.run.logs;
		logs.push({ at: this.now(), phase, message });
		const over = logs.length - MAX_LOGS;
		if (over <= 0) return;
		logs.splice(0, over);
		this.run.logsDropped = (this.run.logsDropped ?? 0) + over;
	}

	/** Publishes a file or a markdown document as the next version of an artifact. Its failures are the script's to catch. */
	private async publish(call: Call, request: ArtifactScriptRequest): Promise<Outcome> {
		const id = textOf(request.id);
		const opts = recordOf(request.opts) as ArtifactOptions;
		const ref =
			request.kind === "file"
				? await this.artifacts.publishFile(id, textOf(request.path), opts)
				: await this.artifacts.publishMarkdown(id, textOf(request.content), opts);
		const latest = this.artifacts.list().find((artifact) => artifact.id === ref.id);
		if (latest !== undefined) {
			this.recordArtifact(latest);
			call.meta = { artifact: latest };
		}
		return { ok: true, value: ref };
	}

	/**
	 * Parks the branch of a hole that is not filled and asks the main agent for the fill; the rest
	 * of the run goes on. A site that is filled answers every later reach at
	 * once with the same body.
	 */
	private hole(call: Call, request: HoleScriptRequest): Promise<Outcome | undefined> {
		const hole = this.holeRecord(request);
		hole.reaches++;
		const fill = this.fills.get(hole.id);
		if (hole.status === "filled" && fill !== undefined) {
			this.touch();
			return Promise.resolve({ ok: true, value: this.fillValue(fill) });
		}
		// A hole that was not filled, or one that a stop cancelled, asks the main agent again.
		hole.status = "waiting";
		hole.askedAt = this.now();
		this.touch();
		return new Promise<Outcome | undefined>((resolve) => {
			call.cancel = () => resolve(undefined);
			const waiting = this.parked.get(hole.id) ?? [];
			waiting.push(resolve);
			this.parked.set(hole.id, waiting);
		});
	}

	/**
	 * Runs a command of the script in the workspace with the signal of the run.
	 * The directory of the run puts the command on record in `<runDir>/commands.json` until nothing
	 * of it is left to end: a host that is lost meanwhile leaves a command the next one
	 * can find and end.
	 */
	private async command(call: Call, request: RunScriptRequest): Promise<Outcome | undefined> {
		const step = call.step;
		const cmd = textOf(request.cmd);
		// The analyzer lists every command the script names by a literal (9005), and a fill names its own.
		// A request that names another one did not come from the script as it was compiled, so the run
		// does not start it.
		if (!this.commands.has(cmd)) {
			const named = [...this.commands].map((name) => JSON.stringify(name)).join(", ");
			throw new CodedError(
				"CommandNotAllowed",
				`The command ${JSON.stringify(cmd)} is not one the script names, so the run does not start it: a run starts only the commands its world.run calls name by a literal (here: ${named}).`,
			);
		}
		call.meta = { cmd };
		for (;;) {
			if (this.stopped(call) || !(await this.hold(call))) return undefined;
			// A live command is the first mutation of the world: nothing is reused after it.
			this.closeCache();
			if (step !== undefined) {
				step.state = "running";
				if (step.endedAt !== undefined) {
					// The command runs again after a pause, and its time runs from there.
					step.startedAt = this.now();
					delete step.endedAt;
				} else step.startedAt ??= this.now();
			}
			this.touch();
			const ending = runCommand(this.cwd, cmd, request.args, request.opts, this.activity.signal, undefined, this.runDir);
			this.runningCommands.add(ending);
			try {
				const out = await ending;
				return { ok: true, value: out };
			} catch (error) {
				if (error instanceof CancelledError && !this.stopped(call)) {
					// A pause ended the command: the script stays loaded, and the command runs again on resume.
					if (step !== undefined) {
						step.state = "paused";
						step.endedAt = this.now();
					}
					continue;
				}
				return toOutcome(error);
			} finally {
				this.runningCommands.delete(ending);
			}
		}
	}

	/** Reads the workspace, or asks git, as the facade declares. */
	private async read(call: Call, request: ReadScriptRequest | GitScriptRequest): Promise<Outcome> {
		if (call.step !== undefined) call.step.state = "running";
		const [first, second] = Array.isArray(request.args) ? request.args : [];
		try {
			if (request.op === "git") {
				switch (request.fn) {
					case "changedFiles":
						return { ok: true, value: await gitChangedFiles(this.cwd, optionalText(first)) };
					case "diff":
						return { ok: true, value: await gitDiff(this.cwd, optionalText(first), optionalText(second)) };
					case "status":
						return { ok: true, value: await gitStatus(this.cwd) };
					default:
						return { ok: true, value: await gitLog(this.cwd, typeof first === "number" ? first : undefined) };
				}
			}
			if (request.op === "glob") return { ok: true, value: await globFiles(this.cwd, textOf(first)) };
			if (request.op === "read") return { ok: true, value: await readFileIn(this.cwd, textOf(first)) };
			return { ok: true, value: await grepFiles(this.cwd, textOf(first), optionalText(second)) };
		} catch (error) {
			return toOutcome(error);
		}
	}

	// ---------- Asks ----------

	/** Prepares a live ask and runs it to its outcome. The failures of the preparation are the script's to catch. */
	private async ask(call: Call, request: AskScriptRequest): Promise<Outcome | undefined> {
		const key = agentKey(request.agent);
		const ordinal = numberOf(request.ordinal);
		const mark = `${key}${SEPARATOR}${ordinal}`;
		// The host learns of a subagent at its first ask, so two agent() calls that share a name show here.
		if (this.seenAsks.has(mark)) {
			throw new CodedError(
				"DuplicateAgent",
				`Two subagents share the identity ${JSON.stringify(key)}: a name identifies one subagent for the whole run, so agent() must not be given the same name twice.`,
			);
		}
		this.seenAsks.add(mark);
		const persona = recordOf(request.persona) as Persona;
		const agent = this.agentFor(key, request.agent);
		agent.asks++;
		if (persona.system !== undefined && agent.persona === undefined) agent.persona = persona.system;
		const definition = this.definitionFor(key, request);
		// The persona of an agent that reads a definition is the body of the definition, when the script gave no system prompt.
		if (definition !== undefined && agent.persona === undefined) agent.persona = definition.systemPrompt;
		// The model of the ask: the one the user chose for every subagent in the confirmation dialog, which
		// beats every other; else the one the persona names, else the one of the definition, else the default of the run.
		const chosen = textOf(request.model) === "" ? (definition?.model ?? this.subagentModel()) : request.model;
		const model = this.run.options.modelOverride ?? chosen;
		if (model !== undefined && agent.model === undefined) agent.model = model;
		const reference = textOf(request.schemaRef);
		if (reference !== "" && !Object.hasOwn(this.schemas, reference)) {
			throw new CodedError(
				"ResultValidation",
				`The script has no schema for the typed ask at ${siteOf(request)}: reference ${JSON.stringify(reference)}.`,
			);
		}
		// The limit of the ask becomes the timer of its child, which cannot wait longer than a timer can.
		const timeoutMs = firstPositive(persona.timeoutMs);
		if (timeoutMs !== undefined && timeoutMs > MAX_TIMER_MS) {
			throw new CodedError("InvalidLimit", tooLong(`The timeout of the ask at ${siteOf(request)}`, timeoutMs));
		}
		// The name the ask is shown by, and where its conversation starts: the ask says so, then its
		// definition, then what the record of the agent keeps, then the setting of the session.
		const label = shortName(persona.label) ?? definition?.label ?? agent.label;
		const context =
			contextOf(persona.context) ??
			definition?.context ??
			agent.context ??
			(this.settings.defaultContext === "fork" ? "fork" : "fresh");
		if (agent.context === undefined) agent.context = context;
		if (agent.label === undefined && label !== undefined) agent.label = label;
		const step = call.step as StepRecord;
		const ask: AskState = {
			id: `ask-${key}-${ordinal}`,
			key,
			agent,
			step,
			backoff: createBackoff({
				random: () => {
					const jitter = this.pinnedJitter ?? this.random();
					this.pinnedJitter = undefined;
					return jitter;
				},
				sleep: (ms, signal) => this.sleep(ms, signal),
			}),
			given: {
				ordinal,
				instructions: textOf(request.instructions),
				persona: definition?.systemPrompt ?? persona.system,
				model,
				schema: reference === "" ? undefined : this.schemas[reference],
				maxToolCalls: firstPositive(persona.maxToolCalls, definition?.maxToolCalls, this.run.limits.maxToolCalls),
				timeoutMs: firstPositive(persona.timeoutMs),
				mcp: persona.mcp === true || definition?.mcp === true || this.run.options.mcp || this.settings.childMcp,
				outputPath: optionalText(request.outputPath),
				label,
				context,
			},
			controller: new AbortController(),
			unlink: () => undefined,
			spawned: false,
			inTurn: false,
			steered: false,
			paused: false,
			gate: Promise.resolve(),
			openGate: () => undefined,
			restarts: 0,
			attempts: 0,
			retries: 0,
			freshStart: false,
			forkSessionId: undefined,
			// What the ask ran of its active time before this run was resumed counts against its limit here as well.
			clockBeforeMs: this.askClocks.get(call.key) ?? 0,
			clockSince: undefined,
			settled: false,
			stalled: false,
			usage: noUsage(),
			attemptUsage: noUsage(),
			toolCalls: this.askToolCalls.get(call.key) ?? 0,
			attemptToolCalls: 0,
			lastSignalAt: 0,
			stallTimer: undefined,
			cwd: this.cwd,
			definition,
		};
		this.asks.set(ask.id, ask);
		call.ask = ask;
		try {
			if (request.worktree === true) await this.worktreeFor(key, agent);
			ask.cwd = await this.askDirectory(request, agent);
			return await this.driveAsk(call, ask);
		} finally {
			this.endAsk(ask);
			this.asks.delete(ask.id);
		}
	}

	/** The model a subagent runs with when neither the script nor a definition names one: `""` is the model of the session. */
	private subagentModel(): string | undefined {
		const model = this.run.options.subagentModel ?? this.settings.subagentModel;
		return model === "" ? undefined : model;
	}

	/** The definition of an agent the script names by a literal without a system prompt of its own. */
	private definitionFor(key: string, request: AskScriptRequest): AgentDefinitionView | undefined {
		if (!("name" in request.agent)) return undefined;
		const name = request.agent.name;
		// The compiler lists the agent() calls that read a definition file; any other name is a plain subagent.
		if (!this.script.agentRefs.some((ref) => ref.name === name)) return undefined;
		const found = this.knownDefinition(key, name);
		if (found !== undefined) return found;
		const source = this.options.definitions;
		throw new CodedError(
			"AgentDefinitionNotFound",
			source?.notFound(name) ?? `No agent named ${JSON.stringify(name)} is defined.`,
		);
	}

	/**
	 * The definition of a named agent that reads one, read once for the whole run. `undefined` while it is not known: a name whose definition is missing is refused where
	 * the run needs the definition, and a step of it is only shown by what the script says of it.
	 */
	private knownDefinition(key: string, name: string): AgentDefinitionView | undefined {
		const known = this.definitions.get(key);
		if (known === undefined) {
			if (!this.script.agentRefs.some((ref) => ref.name === name)) return undefined;
			const found = this.options.definitions?.resolve(name);
			if (found === undefined) return undefined;
			this.definitions.set(key, found);
		}
		const found = known ?? this.definitions.get(key);
		if (found === undefined) return undefined;
		// The record says which file the agent reads, also when the definition was resolved for a step
		// of an ask before the run heard of the agent.
		const agent = this.agents.get(key);
		if (agent !== undefined && agent.definition === undefined) agent.definition = found.path;
		return found;
	}

	/** Gives an agent its worktree, once for the whole run. An amend re-creates it before the run starts. */
	private async worktreeFor(key: string, agent: AgentRecord): Promise<void> {
		if (agent.worktree !== undefined) return;
		agent.worktree = await allocateWorktree({ workspace: this.cwd, runDir: this.runDir, runId: this.run.id, agentKey: key });
		if (!this.run.worktreeAgents.includes(key)) this.run.worktreeAgents.push(key);
		this.touch();
	}

	/**
	 * The directory the child of an ask works in: the persona's, the workspace, or the agent's
	 * worktree. Only a directory the persona names is looked at: the
	 * workspace and the worktree are there, and a look at the disk before an ask queues for its
	 * slot would let asks reach the pool in another order than the script asked them in.
	 */
	private async askDirectory(request: AskScriptRequest, agent: AgentRecord): Promise<string> {
		const given = optionalText(request.cwd);
		if (given === undefined) return agent.worktree === undefined ? this.cwd : this.worktreeValue(agent.worktree).path;
		const resolved = resolve(this.cwd, given);
		let directory = resolved;
		if (agent.worktree !== undefined) {
			if (!isUnder(this.cwd, resolved)) {
				throw new CodedError(
					"WorldError",
					`The directory ${JSON.stringify(given)} is outside the workspace, and a subagent with a worktree works inside the worktree.`,
				);
			}
			directory = join(this.worktreeValue(agent.worktree).path, relative(this.cwd, resolved));
		}
		if (!(await isDirectory(directory))) {
			throw new CodedError("WorldError", `The directory of the subagent does not exist: ${directory}`);
		}
		return directory;
	}

	/**
	 * Runs a live ask to its outcome: it waits for a slot of the run and one of the session, and
	 * a pause holds it and starts it again. Returns nothing when the call was dropped.
	 */
	private async driveAsk(call: Call, ask: AskState): Promise<Outcome | undefined> {
		for (;;) {
			if (this.stopped(call)) return undefined;
			if ((this.paused || ask.paused) && !(await this.hold(call, ask))) return undefined;
			const release = await this.admit(call);
			// `null`: the run stopped while the ask waited. `undefined`: a pause interrupted the wait.
			if (release === null) return undefined;
			if (release === undefined) continue;
			let result: Attempt;
			try {
				result = await this.attempt(call, ask);
			} finally {
				release();
			}
			if (result.kind === "dropped") return undefined;
			if (result.kind === "again") {
				// A pause made the ask start again. One that had not started a child yet counts no
				// restart: there is no earlier attempt for the next one to continue from, so it is not
				// told that one was paused.
				if (ask.spawned) ask.restarts++;
				ask.freshStart = true;
				continue;
			}
			if (result.kind === "retry") {
				// The wait for the provider holds no slot of the run and none of the session: both were given
				// back above, and the next attempt queues for them like any ask.
				const waited = await this.backOff(ask);
				if (waited === "waited") continue;
				if (waited === "paused") {
					if (ask.spawned) ask.restarts++;
					ask.freshStart = true;
					continue;
				}
				return this.complete(call, ask, result.outcome);
			}
			return this.complete(call, ask, result.outcome);
		}
	}

	/**
	 * One attempt of an ask, with what a transient provider error makes it do:
	 * the step waits, the back-off passes, and the ask starts again on the same subagent session.
	 * The wait itself is not made here: the attempt ends with `retry`, and the drive loop waits with
	 * no slot in hand.
	 */
	private async attempt(call: Call, ask: AskState): Promise<Attempt> {
		for (;;) {
			if (this.stopped(call)) return DROPPED;
			// A pause that came while the ask waited for its slot: the hold of the drive loop waits it
			// out, and no child runs for the ask until the pause is lifted.
			if (ask.paused) return AGAIN;
			// The limit of the ask bounds the whole ask, retries included: what is
			// left of it is checked before every attempt, so repeated transient retries cannot run past it.
			const left = this.remainingAskMs(ask);
			if (left !== undefined && left <= 0) {
				return {
					kind: "settled",
					outcome: askFailure(
						"BudgetExceeded",
						`The ask ran out of time: its limit is ${ask.given.timeoutMs} ms, retries included.`,
						{ usage: { ...ask.usage, toolCalls: ask.toolCalls }, touched: ask.step.touched ?? "none" },
					),
				};
			}
			// An ask in the fork context starts from a copy of the host conversation. The copy is made
			// once for the agent: its session file is the child session, which the ask, its retries, and
			// a resume all continue, so none of them forks again. A host session that cannot be copied
			// fails the ask; it never quietly starts fresh.
			if (ask.given.context === "fork" && ask.forkSessionId === undefined) {
				const forkId = forkSessionId(ask.key);
				const sessions = join(this.runDir, "sessions");
				if ((await findSessionFile(sessions, forkId)) !== undefined) {
					// The copy of an earlier ask of this agent is there: the child continues it.
					ask.forkSessionId = forkId;
				} else {
					try {
						await forkSession({
							hostSessionId: this.options.sessionId,
							hostCwd: this.cwd,
							targetDir: sessions,
							sessionId: forkId,
							cwd: ask.cwd,
							maxBytes: this.settings.maxForkBytes,
						});
						ask.forkSessionId = forkId;
					} catch (error) {
						return {
							kind: "settled",
							outcome: askFailure(
								"AgentFailed",
								`The conversation of the subagent could not be forked: ${messageOf(error)} The task asked for the fork context, so it did not start fresh.`,
								{ usage: { ...ask.usage, toolCalls: ask.toolCalls }, touched: ask.step.touched ?? "none" },
							),
						};
					}
				}
			}
			// Every child the run starts is a spawn, which the caps count: the first of an ask, an
			// attempt after a transient provider error, and a start after a pause, which is another process as any of them.
			const limit = this.spawnStop() ?? this.overCost();
			if (limit !== undefined) {
				this.requestStop("budget", { name: "BudgetExceeded", message: limit });
				return DROPPED;
			}
			this.run.spawns++;
			this.options.session.spawns.used++;
			ask.spawned = true;
			ask.attempts++;
			this.relink(ask);
			ask.inTurn = false;
			ask.steered = false;
			ask.attemptUsage = noUsage();
			ask.step.state = "running";
			// The child that starts now writes its own thought: what the attempt before it wrote, or what the
			// attempt a pause ended, is behind it and must not read as the live status of this one.
			delete ask.step.writing;
			if (ask.freshStart) {
				// The ask starts again after a pause: its time stands still while it was paused, and runs from here.
				ask.step.startedAt = this.now();
				delete ask.step.endedAt;
				ask.freshStart = false;
			} else ask.step.startedAt ??= this.now();
			// The whole ask is going on again: its clock runs from here, and what it ran before counts against its limit.
			ask.clockSince ??= this.now();
			// The next attempt is under way: nothing is retried yet, and the attempt counts its tool calls
			// from zero. The budget holds for the whole ask: what the attempts before
			// it made stays counted, the step goes on showing it, and the child is told of it in its request.
			delete ask.step.retryAt;
			ask.attemptToolCalls = 0;
			if (ask.toolCalls > 0) ask.step.toolCalls = ask.toolCalls;
			ask.agent.state = "running";
			ask.lastSignalAt = this.now();
			this.armStall(ask);
			this.touch();
			let outcome: AskOutcome;
			try {
				outcome = askOutcomeOf(
					await this.options.runner.ask(this.requestFor(ask), (event) => this.onAskEvent(ask, event), ask.controller.signal),
				);
			} catch (error) {
				outcome = askFailure("AgentFailed", `The subagent could not be asked: ${messageOf(error)}`, {
					usage: undefined,
					touched: ask.step.touched ?? "none",
				});
			}
			// The attempt is over, whatever came of it: the tool calls it made are spent for the whole ask, so
			// the attempt that follows starts with what is left of the budget.
			this.spentToolCalls(ask, outcome.usage.toolCalls);
			ask.toolCalls += ask.attemptToolCalls;
			ask.attemptToolCalls = 0;
			if (this.state !== "running") return { kind: "settled", outcome };
			this.account(ask, outcome.usage);
			if (outcome.ok) return { kind: "settled", outcome };
			if (outcome.code === "Cancelled") {
				// A pause ended the child: nothing is journaled, and the ask starts again on the same session.
				return this.stopReason === undefined ? AGAIN : { kind: "settled", outcome };
			}
			if (outcome.code === "Transient" && this.stopReason === undefined) {
				// The attempt that asked is over, and the next one is another child: a question it left
				// unanswered is closed, since no child waits for the answer.
				this.closeQuestions(ask.id, CANCELLED_ATTEMPT);
				// The retries have a ceiling: an ask that failed transiently on as many
				// attempts as the setting allows fails with that error, which the script can catch.
				if (ask.retries + 1 >= this.transientMaxAttempts) {
					return {
						kind: "settled",
						outcome: askFailure(
							"Transient",
							exhausted(outcome.message, ask.attempts, ask.retries + 1, this.transientMaxAttempts),
							{ usage: { ...ask.usage, toolCalls: ask.toolCalls }, touched: ask.step.touched ?? "none" },
						),
					};
				}
				ask.retries++;
				// The delay is read once with its jitter, and the wait is given the same jitter, so the step says when the next attempt comes.
				const jitter = this.random();
				this.pinnedJitter = jitter;
				ask.step.retryAt = this.now() + ask.backoff.delayMs();
				ask.step.state = "waiting-provider";
				this.touch();
				this.armStall(ask);
				this.pinnedJitter = jitter;
				return { kind: "retry", outcome };
			}
			return { kind: "settled", outcome };
		}
	}

	/** Waits out a transient provider error and halves the slots of the session while the provider is rate-limiting. */
	private async backOff(ask: AskState): Promise<"waited" | "paused" | "stopped"> {
		this.options.session.limit.penalize();
		this.syncSessionLimit();
		try {
			await ask.backoff.wait(ask.controller.signal);
			return "waited";
		} catch {
			return this.stopReason === undefined ? "paused" : "stopped";
		}
	}

	/** Takes a slot of the run and then one of the session. Nothing but an ask waits for a slot. */
	private async admit(call: Call): Promise<(() => void) | null | undefined> {
		const slots = this.runSlots;
		if (slots === undefined) return null;
		let releaseRun: (() => void) | undefined;
		try {
			releaseRun = await slots.acquire(this.activity.signal, this.run.id);
			this.syncSessionLimit();
			const releaseSession = await this.options.session.slots.acquire(this.activity.signal, this.run.id);
			return () => {
				// The slot of the run goes back first and the slot of the session one microtask later: a
				// waiting ask of this run then holds its run slot and waits in the pool of the session, where
				// the back-off rule can pick it. Given back at once, the slot went to a waiter of a wider
				// run that was already standing there.
				releaseRun?.();
				queueMicrotask(() => {
					releaseSession();
					this.syncSessionLimit();
				});
			};
		} catch {
			releaseRun?.();
			return this.stopped(call) ? null : undefined;
		}
	}

	/** Hands the session's slots their limit in force, which a back-off may have halved or let recover. */
	private syncSessionLimit(): void {
		const session = this.options.session;
		session.slots.setLimit(session.limit.current());
	}

	/** The cap of spawns that the next child would break, or `undefined` when none would. */
	private spawnStop(): string | undefined {
		const { maxSpawnsPerRun, maxSpawnsPerSession } = this.settings;
		if (maxSpawnsPerRun > 0 && this.run.spawns >= maxSpawnsPerRun) {
			return `The run started ${this.run.spawns} child asks, the most that subflow.maxSpawnsPerRun (${maxSpawnsPerRun}) allows. Raise the setting, or amend the run.`;
		}
		const used = this.options.session.spawns.used;
		if (maxSpawnsPerSession > 0 && used >= maxSpawnsPerSession) {
			return `The session started ${used} child asks, the most that subflow.maxSpawnsPerSession (${maxSpawnsPerSession}) allows. Raise the setting to go on.`;
		}
		return undefined;
	}

	/** The cost of the run over its limit, or `undefined` when it is within it. */
	private overCost(): string | undefined {
		const max = this.run.limits.maxCost;
		if (max === undefined || !(max > 0) || this.run.usage.cost < max) return undefined;
		return `The run cost ${this.run.usage.cost.toFixed(4)} USD, the most that max_cost (${max}) allows. Raise the limit, or amend the run.`;
	}

	/** Stops the run when its cost has reached `maxCost`. Returns whether it did. */
	private stopOverCost(): boolean {
		const over = this.overCost();
		if (over === undefined) return false;
		this.requestStop("budget", { name: "BudgetExceeded", message: over });
		return true;
	}

	/**
	 * Notes the tool calls an attempt of the ask was reported to have made so far, and shows in the step
	 * what the ask spent over its attempts, the one that is going on included. A
	 * count never goes down: what an outcome reports is the final count of its attempt.
	 */
	private spentToolCalls(ask: AskState, reported: unknown): void {
		ask.attemptToolCalls = Math.max(ask.attemptToolCalls, toolCallsOf(reported));
		ask.step.toolCalls = ask.toolCalls + ask.attemptToolCalls;
	}

	/** Adds what an attempt of an ask reported to the ask, to its step, and to the run. */
	private account(ask: AskState, reported: Partial<UsageTotals> | undefined): void {
		if (this.state !== "running") return;
		const usage = usageOf(reported);
		ask.step.usage ??= noUsage();
		const step = ask.step.usage;
		let changed = false;
		for (const field of USAGE_FIELDS) {
			const delta = Math.max(0, usage[field] - ask.attemptUsage[field]);
			if (delta === 0) continue;
			changed = true;
			ask.attemptUsage[field] += delta;
			ask.usage[field] += delta;
			step[field] += delta;
			this.run.usage[field] += delta;
		}
		if (changed) this.touch();
	}

	/** What the runner reports about an ask while it goes on. */
	private onAskEvent(ask: AskState, event: AskEvent): void {
		if (this.state !== "running" || ask.settled || this.asks.get(ask.id) !== ask || typeof event !== "object" || event === null)
			return;
		// A paused ask has no child: what arrives now is the last report of one that was ended, and
		// it must not un-pause the step or hang a question over an ask that runs nothing. The child's own outcome carries what it spent.
		if (ask.paused) return;
		const step = ask.step;
		switch (event.type) {
			case "activity":
				step.activity = textOf(event.activity);
				ask.agent.activity = step.activity;
				// A tool call is what the step does now, so the tail of what it wrote is behind it.
				delete step.writing;
				this.signal(ask);
				break;
			case "writing": {
				const kind = event.kind === "thinking" ? "thinking" : "text";
				const tail = textOf(event.tail);
				if (tail !== undefined && tail !== "") {
					step.writing = { kind, tail };
					// The status of the step is what it writes now, not the tool call that came before it.
					delete step.activity;
					ask.agent.activity = `${kind} ${tail}`;
					this.touch();
				}
				this.signal(ask);
				break;
			}
			case "text":
				this.signal(ask);
				break;
			case "usage":
				this.account(ask, event.usage);
				this.spentToolCalls(ask, (event.usage as Partial<AskUsage>).toolCalls);
				// A limit is felt as the cost is reported, not once the ask is over.
				this.stopOverCost();
				break;
			case "waiting-provider":
				// The child retries by itself: it is waiting on the provider, which is not silent.
				step.state = "waiting-provider";
				this.armStall(ask);
				break;
			case "touched":
				step.touched = event.touched === "write" ? "write" : "read";
				if (step.touched === "write") this.closeCache();
				break;
			case "note":
				this.keepLog(`Agent note (${textOf(event.agent)}): ${textOf(event.message)}`, step.phase);
				break;
			case "question":
				this.asked(ask, event.question);
				break;
			default:
				break;
		}
		this.touch();
	}

	/** The subagent reported a tool call or text: it is on its turn, and it is not silent. */
	private signal(ask: AskState): void {
		ask.inTurn = true;
		ask.lastSignalAt = this.now();
		if (ask.step.state === "waiting-provider") ask.step.state = "running";
		this.armStall(ask);
		// What was held for the next ask reaches the child now that it is on its turn.
		if (!ask.steered) {
			ask.steered = true;
			void this.flushSteerQueue(ask);
		}
	}

	/** A subagent asked the main agent a question: the ask waits for the answer. */
	private asked(ask: AskState, question: Omit<QuestionRecord, "answeredAt" | "answer">): void {
		if (typeof question !== "object" || question === null || typeof question.id !== "string" || question.id === "") return;
		if (!this.run.questions.some((known) => known.id === question.id)) {
			const record: QuestionRecord = {
				id: question.id,
				askId: ask.id,
				agent: textOf(question.agent) === "" ? ask.agent.name : question.agent,
				question: textOf(question.question),
				evidence: textOf(question.evidence),
				askedAt: numberOf(question.askedAt) || this.now(),
			};
			this.run.questions.push(record);
		}
		ask.step.state = "waiting-answer";
		this.armStall(ask);
	}

	/**
	 * Closes every question of `askId` that nobody answered, or every question of the run when
	 * `askId` is `undefined`: `answeredAt` is the time and `answer` is `text`. A
	 * closed question is pending no more, so no wait stops for it and `answer` refuses it.
	 */
	private closeQuestions(askId: string | undefined, text: string): void {
		let closed = false;
		for (const question of this.run.questions) {
			if (question.answeredAt !== undefined || (askId !== undefined && question.askId !== askId)) continue;
			question.answeredAt = this.clock();
			question.answer = text;
			closed = true;
		}
		// The end of the run flushes the record itself, and tells nothing in the middle of settling.
		if (closed && this.state === "running") this.touch();
	}

	/**
	 * Arms the stall timer of an ask: a subagent that reports no tool call and
	 * no text for `stallMinutes` is flagged once. It is armed again at every report of the subagent.
	 */
	private armStall(ask: AskState): void {
		this.clear(ask.stallTimer);
		ask.stallTimer = undefined;
		if (this.stallMs <= 0 || ask.settled || ask.stalled || this.state !== "running") return;
		ask.stallTimer = this.timers.set(() => {
			ask.stallTimer = undefined;
			this.flagStall(ask);
		}, this.stallMs);
	}

	/**
	 * Reports a subagent that has been silent since its last report, once per ask. Whether it is
	 * silent is judged here, when the time has passed: a step that waits on the provider or on an
	 * answer is not silent.
	 */
	private flagStall(ask: AskState): void {
		if (ask.settled || ask.stalled || this.asks.get(ask.id) !== ask || ask.step.state !== "running") return;
		ask.stalled = true;
		const report = this.options.onStall;
		if (report === undefined) return;
		const { activity } = ask.step;
		try {
			report({
				askId: ask.id,
				agentKey: ask.key,
				agent: ask.agent.name,
				phase: ask.step.phase,
				startedAt: ask.step.startedAt ?? this.now(),
				silentMs: Math.max(0, this.now() - ask.lastSignalAt),
				...(activity === undefined ? {} : { activity }),
			});
		} catch {
			// A listener must not break the run.
		}
	}

	/** Sends the steering messages held for an agent to its ask, as far as the child takes them. */
	private async flushSteerQueue(ask: AskState): Promise<void> {
		const queue = this.steerQueue.get(ask.key);
		while (queue !== undefined && queue.length > 0 && !ask.settled && this.asks.get(ask.id) === ask && this.state === "running") {
			const next = queue[0];
			if (next === undefined) return;
			let accepted = false;
			try {
				accepted = await this.options.runner.steer(ask.id, next.message, next.mode);
			} catch {
				accepted = false;
			}
			if (!accepted) return;
			queue.shift();
			this.touch();
		}
	}

	/** What the runner needs for one attempt of an ask. */
	private requestFor(ask: AskState): AskRequest {
		const given = ask.given;
		const session = this.options.session;
		// A paused ask that starts again is told where it left off, on the same session.
		const instructions =
			ask.restarts > 0
				? `${given.instructions}\n\nThe previous attempt at this task was paused. Continue from where you left off.`
				: given.instructions;
		const level = this.run.options.thinkingOverride ?? ask.definition?.thinking;
		return {
			runId: this.run.id,
			askId: ask.id,
			agentKey: ask.key,
			name: ask.agent.name,
			ordinal: given.ordinal,
			instructions,
			...(given.persona === undefined ? {} : { persona: given.persona }),
			...(given.model === undefined ? {} : { model: given.model }),
			result: given.schema === undefined ? { kind: "text" } : { kind: "json", schema: given.schema },
			...(given.maxToolCalls === undefined ? {} : { maxToolCalls: given.maxToolCalls }),
			// An attempt that starts again, or follows a failure, is given what the attempts before it spent: the
			// child counts its own calls from there, so the limit holds for the whole ask.
			...(ask.toolCalls === 0 ? {} : { toolCallsUsed: ask.toolCalls }),
			// The runner arms a timer for every attempt: it gets what is left of the whole ask, so that
			// no attempt runs past the limit the ask had.
			...(given.timeoutMs === undefined ? {} : { timeoutMs: Math.max(1, this.remainingAskMs(ask) ?? given.timeoutMs) }),
			mcp: given.mcp,
			sessionDir: join(this.runDir, "sessions"),
			// A subagent in the fork context runs in the copy of the host conversation, not in an empty session.
			...(ask.forkSessionId === undefined ? {} : { sessionId: ask.forkSessionId }),
			cwd: ask.cwd,
			...(given.outputPath === undefined ? {} : { outputPath: given.outputPath }),
			...(ask.definition?.tools === undefined ? {} : { tools: ask.definition.tools }),
			// The thinking level of the ask: the one the user chose for every subagent in the confirmation dialog, which
			// beats the definition; else the one the definition names, else the level of the session. The child clamps
			// the level to its model, as pi does, so a level the model does not support runs at the nearest one it does.
			...(level === undefined ? {} : { thinking: level }),
			...(session.model === undefined ? {} : { defaultModel: session.model }),
			...(session.thinking === undefined ? {} : { defaultThinking: session.thinking }),
			trusted: session.trusted,
		};
	}

	/**
	 * Ends a settled ask for the run. The file the subagent was asked to write must be there, the
	 * patch of its worktree is refreshed, and its cost must be within the limit. What goes wrong
	 * here is the script's to catch, like the failure of the subagent itself.
	 */
	private async complete(call: Call, ask: AskState, outcome: AskOutcome): Promise<Outcome | undefined> {
		// What the script gets in the end: the answer, or a failure it can catch.
		let final: { ok: true; value: unknown } | { ok: false; code: string; message: string } = outcome.ok
			? { ok: true, value: outcome.value }
			: { ok: false, code: outcome.code, message: outcome.message };
		if (final.ok && ask.given.outputPath !== undefined && !(await isFile(resolve(ask.cwd, ask.given.outputPath)))) {
			final = {
				ok: false,
				code: "OutputMissing",
				message: `The subagent finished without writing ${JSON.stringify(ask.given.outputPath)}, the file it was asked to write.`,
			};
		}
		if (this.stopped(call)) return undefined;
		const worktree = ask.agent.worktree;
		// After each ask of an agent with a worktree the patch is refreshed. The file the
		// subagent was asked to write is kept wherever it is, under a directory git ignores too, as the
		// patch is all that carries the work once the worktree goes.
		const kept = ask.given.outputPath;
		if (worktree !== undefined && !(final.ok === false && final.code === "Cancelled")) {
			try {
				await capturePatch(this.cwd, worktree, this.runDir, {
					...(kept === undefined ? {} : { outputPath: kept }),
					cwd: ask.cwd,
				});
			} catch (error) {
				final = {
					ok: false,
					code: "WorktreeUnavailable",
					message: `The patch of the worktree could not be refreshed: ${messageOf(error)}`,
				};
			}
		}
		if (this.stopped(call)) return undefined;
		if (outcome.ok && ask.agent.sessionFile === undefined && outcome.sessionFile !== "") {
			ask.agent.sessionFile = outcome.sessionFile;
		}
		ask.step.touched = outcome.touched;
		// The step says what the whole ask spent on tool calls, every attempt of it together.
		ask.step.toolCalls = ask.toolCalls;
		if (outcome.touched === "write") this.closeCache();
		call.meta = {
			agent: ask.key,
			instructions: ask.given.instructions,
			touched: outcome.touched,
			usage: { ...ask.usage },
			toolCalls: ask.step.toolCalls,
			askId: ask.id,
			...(ask.given.persona === undefined ? {} : { persona: ask.given.persona }),
			...(ask.given.model === undefined ? {} : { model: ask.given.model }),
			...(ask.agent.sessionFile === undefined ? {} : { sessionFile: ask.agent.sessionFile }),
			...(worktree === undefined ? {} : { worktree }),
		};
		if (this.stopOverCost()) return undefined;
		if (!final.ok && final.code === "ProviderError") {
			// A deterministic provider error stops the run, with an error block that names the fix.
			this.requestStop("provider", { name: "ProviderError", message: `${final.message} ${providerFix(final.message)}` });
			return undefined;
		}
		ask.agent.state = "idle";
		if (!final.ok) return final;
		return {
			ok: true,
			value: { value: final.value, ...(worktree === undefined ? {} : { worktree: this.worktreeValue(worktree) }) },
		};
	}

	/** Ends an ask: its stall timer stops and its signal is let go. */
	private endAsk(ask: AskState): void {
		if (ask.settled) return;
		ask.settled = true;
		// The child is gone: nobody waits for the answer of a question it asked. When
		// the run itself is ending, the answer says so, as it does for every question left pending.
		this.closeQuestions(ask.id, this.ending === undefined ? CANCELLED_ATTEMPT : CANCELLED_RUN);
		// The ask is over: whatever is left of its limit no longer matters, and its clock stops where it is.
		if (ask.clockSince !== undefined) {
			ask.clockBeforeMs += Math.max(0, this.clock() - ask.clockSince);
			ask.clockSince = undefined;
		}
		// The step keeps what the ask ran, for a resume that asks it again.
		this.stampAskClock(ask);
		this.clear(ask.stallTimer);
		ask.stallTimer = undefined;
		this.unlinkAsk(ask);
		// Whatever held the ask while it was paused goes on; the run is over for the ask in any case.
		ask.openGate();
	}

	/** Pauses a running ask: its child is ended, its step becomes `paused`, and nothing is journaled. */
	private pauseAsk(ask: AskState): void {
		// An ask that waits for a slot has no child: the pause of the whole run holds it on the gate of
		// the run, which its resume opens, and it is admitted then. The pause of
		// one agent marks it instead, with `pauseQueuedAsk`.
		if (ask.paused || ask.settled || ask.step.state === "queued") return;
		ask.paused = true;
		// The child that asked is ended below, and the one that starts again never asked: a question
		// still pending is closed here.
		this.closeQuestions(ask.id, CANCELLED_ATTEMPT);
		// The hold of its drive loop waits here, so that nothing runs for the ask and its clock stands
		// still until a resume opens the gate, whether the run was paused with it or not.
		ask.gate = new Promise<void>((open) => {
			ask.openGate = open;
		});
		ask.step.state = "paused";
		// What the child wrote before it was ended is not what the paused ask shows, and it does not come
		// back as the status of the attempt a resume starts.
		delete ask.step.writing;
		// Its time stands still while it is paused, and runs again from where the ask starts again.
		if (ask.clockSince !== undefined) {
			ask.clockBeforeMs += Math.max(0, this.now() - ask.clockSince);
			ask.clockSince = undefined;
		}
		ask.step.endedAt = this.now();
		delete ask.step.retryAt;
		ask.agent.state = "paused";
		this.armStall(ask);
		ask.controller.abort(new Error("The ask was paused"));
	}

	/**
	 * Pauses an ask that waits for a slot: a pause of its agent marks it, so
	 * that the guard of the attempt refuses to start it when a slot frees, and its resume lets it
	 * queue again. It has no child to end, and no clock runs for an ask that has not started, so its
	 * budget stands still of itself.
	 */
	private pauseQueuedAsk(ask: AskState): void {
		if (ask.paused || ask.settled) return;
		ask.paused = true;
		// The hold of its drive loop waits here, which the resume of its agent opens.
		ask.gate = new Promise<void>((open) => {
			ask.openGate = open;
		});
		ask.step.state = "paused";
		ask.agent.state = "paused";
	}

	/** Gives an attempt its own signal, which a stop or a pause of the run ends. */
	private relink(ask: AskState): void {
		this.unlinkAsk(ask);
		const activity = this.activity.signal;
		const controller = new AbortController();
		const abort = (): void => controller.abort(activity.reason);
		if (activity.aborted) abort();
		else activity.addEventListener("abort", abort, { once: true });
		ask.controller = controller;
		ask.unlink = () => activity.removeEventListener("abort", abort);
	}

	private unlinkAsk(ask: AskState): void {
		ask.unlink();
		ask.unlink = () => undefined;
	}

	/** Waits while the run is paused, or while this ask is paused on its own. Resolves to whether the run goes on. */
	private async hold(call: Call, ask?: AskState): Promise<boolean> {
		// The pause of the run holds the ask on the gate of the run, which its resume opens for
		// everything that waits on it at once.
		while (this.paused && !this.stopped(call)) await this.gate;
		// A pause of the ask alone holds it on the gate of the ask, which its resume opens; a run that ends opens them all, so the loop never waits in vain.
		while ((ask?.paused ?? false) && !this.stopped(call)) await (ask?.paused ? ask.gate : this.gate);
		return !this.stopped(call);
	}

	/** Reports a settled ask to the ledger, also one that was cancelled. */
	private reportAsk(call: Call, step: StepRecord): void {
		const report = this.options.onAskSettled;
		if (report === undefined) return;
		const live = call.ask;
		const meta = call.meta as EntryMeta | undefined;
		const key = live?.key ?? textOf(meta?.agent);
		const askId = live?.id ?? textOf(meta?.askId);
		if (key === "" || askId === "") return;
		const model = live?.given.model ?? optionalText(meta?.model);
		const sessionFile = live?.agent.sessionFile ?? meta?.sessionFile;
		try {
			report({
				runId: this.run.id,
				askId,
				agent: live?.agent.name ?? this.agents.get(key)?.name ?? key,
				agentKey: key,
				phase: step.phase,
				...(model === undefined ? {} : { model, ...(model.includes("/") ? { provider: model.split("/")[0] } : {}) }),
				usage: live === undefined ? usageOf(meta?.usage) : { ...live.usage },
				...(sessionFile === undefined ? {} : { sessionFile }),
				cwd: live?.cwd ?? this.cwd,
				state: step.state,
			});
		} catch {
			// A listener must not break the run.
		}
	}

	// ---------- Steering ----------

	/** Sends guidance to the running ask of an agent, or holds it for the agent's next ask. */
	private async steerAgent(
		key: string,
		message: string,
		mode: "steer" | "follow_up",
	): Promise<"delivered" | "queued" | "missed"> {
		if (this.state !== "running" || this.stopReason !== undefined) return "missed";
		// The message reaches the child during the turn it is on; a paused ask has no child running.
		const running = [...this.asks.values()].find((ask) => ask.key === key && ask.inTurn && !ask.paused && !ask.settled);
		if (running !== undefined && !this.paused) {
			let accepted = false;
			try {
				accepted = await this.options.runner.steer(running.id, message, mode);
			} catch {
				accepted = false;
			}
			if (accepted) return "delivered";
		}
		this.queueSteer(key, message, mode);
		this.touch();
		return "queued";
	}

	/** What the script's `agent.steer` asks for: the agent is known to the host from here on if it was not. */
	private async steered(request: SteerScriptRequest): Promise<Outcome> {
		const key = agentKey(request.agent);
		this.agentFor(key, request.agent);
		const result = await this.steerAgent(key, textOf(request.message), request.mode === "follow_up" ? "follow_up" : "steer");
		return { ok: true, value: result };
	}

	/** Holds a message for the next ask that an agent starts. */
	private queueSteer(key: string, message: string, mode: "steer" | "follow_up"): void {
		const queue = this.steerQueue.get(key) ?? [];
		queue.push({ message, mode });
		this.steerQueue.set(key, queue);
	}

	/** The key of an agent the caller names by its key or by its name; `undefined` when the run has no such agent. */
	private agentKeyOf(agentKey: string): string | undefined {
		if (this.agents.has(agentKey)) return agentKey;
		return this.run.agents.find((agent) => agent.name === agentKey)?.key;
	}

	// ---------- Change batches and timers ----------

	/** Says that the record changed: it is persisted and told on the next change batch. */
	private touch(): void {
		if (this.state === "new" || this.flushTimer !== undefined) return;
		const since = this.now() - this.lastFlushAt;
		if (since >= COALESCE_MS) {
			this.flush();
			return;
		}
		this.flushTimer = this.timers.set(() => {
			this.flushTimer = undefined;
			this.flush();
		}, COALESCE_MS - since);
	}

	/** Persists the record and tells the listeners. The writes are made one after another, so the last one is the last state. */
	private flush(): void {
		this.lastFlushAt = this.now();
		const run = this.run;
		// The record keeps what each live ask has run of its active time, so that a resume continues
		// the limit of the ask where this one leaves it. It keeps the same of the
		// run: what the last write holds is what a resume after a crash counts against its timeout.
		for (const ask of this.asks.values()) this.stampAskClock(ask);
		run.activeMs = this.elapsed();
		this.persisting = this.persisting.then(() => this.options.persist(run)).catch(nothing);
		for (const listener of [...this.listeners]) {
			try {
				listener(run);
			} catch {
				// A listener must not break the run.
			}
		}
	}

	/** Arms the timeout of the run, which does not count the time the run is paused. */
	private armTimeout(): void {
		this.clearTimeoutTimer();
		const limit = this.run.limits.timeoutMs;
		if (this.state !== "running" || this.paused || limit === undefined || !(limit > 0)) return;
		const remaining = limit - this.elapsed();
		if (remaining <= 0) {
			this.requestStop("budget", {
				name: "BudgetExceeded",
				message: `The run ran for ${limit} ms without the time it was paused, the most that timeout_ms allows. Raise the limit, or amend the run.`,
			});
			return;
		}
		this.timeoutTimer = this.timers.set(() => {
			this.timeoutTimer = undefined;
			this.armTimeout();
		}, remaining);
	}

	private clearTimeoutTimer(): void {
		this.clear(this.timeoutTimer);
		this.timeoutTimer = undefined;
	}

	/**
	 * How long the run was active: before this attempt, and since it began, without the time it was
	 * paused. Before the run began it is only what the attempts before it ran. Once the driver ended
	 * the run it changes no more, whatever the settle takes.
	 */
	private elapsed(): number {
		if (!this.begun) return this.activeBeforeMs;
		const now = this.clock();
		const pausedNow = this.run.pausedAt === undefined ? 0 : Math.max(0, now - this.run.pausedAt);
		return (
			this.activeBeforeMs + Math.max(0, now - this.startedAt) - Math.max(0, this.run.pausedMs - this.pausedBeforeMs) - pausedNow
		);
	}

	/**
	 * What is left of the limit of one ask: the limit minus the whole ask's
	 * active time, retries included, without the stretches it was paused. `undefined` when the ask
	 * has no limit of its own.
	 */
	private remainingAskMs(ask: AskState): number | undefined {
		const limit = ask.given.timeoutMs;
		if (limit === undefined) return undefined;
		const active = ask.clockBeforeMs + (ask.clockSince === undefined ? 0 : Math.max(0, this.now() - ask.clockSince));
		return limit - active;
	}

	/** The time the run is at: the clock, which stands still from the moment the driver ended the run. */
	private clock(): number {
		return this.ended ?? this.now();
	}

	/** Mirrors what an ask has run of its active time into its step, which the record keeps for a resume. */
	private stampAskClock(ask: AskState): void {
		(ask.step as AskStep).activeMs =
			ask.clockBeforeMs + (ask.clockSince === undefined ? 0 : Math.max(0, this.clock() - ask.clockSince));
	}

	/** Waits for `ms` on the timers of the run; the wait ends when `signal` aborts. */
	private sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
		return new Promise<void>((resolveWait, reject) => {
			const aborted = (): Error => signal?.reason ?? new Error("The wait was aborted.");
			if (signal?.aborted) {
				reject(aborted());
				return;
			}
			const onAbort = (): void => {
				this.clear(timer);
				reject(aborted());
			};
			const timer = this.timers.set(() => {
				signal?.removeEventListener("abort", onAbort);
				resolveWait();
			}, ms);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Runs `task` while nothing else that asked for the lock runs: what a fill, a stop, a pause, and a resume share. */
	private exclusive<T>(task: () => Promise<T>): Promise<T> {
		const result = this.lock.then(task, task);
		this.lock = result.then(nothing, nothing);
		return result;
	}
}
