/**
 * The entry of the extension and the engine of a session.
 *
 * `createEngine` makes the one object that starts, looks at, and changes every run of a pi session.
 * The five tools, `/workflow`, the monitor, and the RPC server all call it, so they share one
 * implementation and one set of rules. It owns what the runs of a session share (the ask slots, the
 * spawn counters, the storage of the project, the usage ledger, the event publisher), and it does the
 * work a caller never does itself: the notices to the model, the cards in the transcript, the ledger row
 * of an ask, and the events of the integration surface.
 *
 * Everything a test wants to replace can be handed in: the runner of the subagents, the storage
 * directory, the clock, the timers, and the context of the session that asks the user. The default
 * export is what pi loads: it guards against the child of a subagent, makes the engine, and registers
 * the tools, the commands, the cards, the event surface, the RPC server, and the live panel.
 */

import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type Api,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { CodemodeHostCall, CodemodeResult } from "@earendil-works/pi-codemode";
import {
	type EventBus,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	highlightCode,
	keyText,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { registerAgentCommand } from "./agent-command.ts";
import { registerSubflowCommand, registerWorkflowCommand } from "./command.ts";
import type { compileHoleFill } from "./compiler/index.ts";
import type { CompiledScript, Diagnostic, HoleInfo, SavedMetadata, ScriptSource } from "./compiler/types.ts";
import {
	agentDefinitionNotFoundMessage,
	type DelegateInput,
	type DelegateMode,
	type DelegateResumeCall,
	type DelegateTask,
	mapResume,
	preflightDelegate,
	synthesizeDelegateScript,
	validateDelegateCall,
} from "./delegate.ts";
import { type DoctorLine, runDoctor } from "./doctor.ts";
import { registerGoalCommand } from "./goal.ts";
import {
	CAPABILITIES,
	type ChildActivity,
	type CostReport,
	createEventPublisher,
	type EventPublisher,
	type FleetEntry,
	isSettledAsk,
	runSummaryOf,
	type SessionLimits,
	type StatusSnapshot,
	type UsageUpdate,
} from "./integration/events.ts";
import { appendUsageRow, type LedgerRepairOptions, planRepair, readUsageLedger, writeLedger } from "./integration/ledger.ts";
import {
	type CoreResult,
	createRpcServer,
	type PauseParams,
	type SpawnParams,
	type SteerParams,
	type StopParams,
	type SubflowCore,
	type TranscriptView,
	type UpdateParams,
} from "./integration/rpc.ts";
import { costReportOf, type UsageRow, usageRowOf } from "./integration/usage.ts";
import {
	appendCard,
	buildNotice,
	type CardData,
	holeCard,
	type Notice,
	type NoticeExtra,
	type NoticeKind,
	noticeDelivery,
	questionCard,
	remindNotice,
	sendNotice,
	settledCard,
	shortAnswer,
	startedCard,
	type TranscriptApi,
} from "./notify.ts";
import {
	type AgentDefinitionSource,
	type AgentDefinitionView,
	createDriverSession,
	type DriverSession,
	type DriverTimers,
	RunDriver,
	type RunOutcome,
	type SettledAsk,
	type StallNotice,
	type SubagentRunner,
	unrefTimers,
} from "./runtime/driver.ts";
import { buildCacheIndex, type CacheIndex, Journal, parseJournal } from "./runtime/journal.ts";
import { agentKey } from "./runtime/keys.ts";
import { type SandboxOutcome, type SandboxSession, startSandbox } from "./runtime/sandbox.ts";
import { recreateWorktree, removeWorktree } from "./runtime/worktrees.ts";
import {
	endLeftoverCommands,
	gitChangedFiles,
	gitDiff,
	gitLog,
	gitStatus,
	globFiles,
	grepFiles,
	type RunCommandOptions,
	readFileIn,
	runCommand,
} from "./runtime/world.ts";
import { parseSettings, type WorkflowSettings } from "./settings.ts";
import { writeDraft } from "./store/drafts.ts";
import { copyDir, isPidAlive, pathExists, readText, removeDir } from "./store/fs.ts";
import {
	compiledPath,
	draftPath,
	draftsDir,
	effectivePath,
	journalPath,
	projectDir,
	projectKey,
	runDirPath,
	runJsonPath,
	runsDir as runsDirectoryOf,
	usageLedgerPath,
	workflowRoot,
} from "./store/paths.ts";
import {
	applyResumePolicy,
	applyRetention,
	createRun,
	discardRun,
	type InterruptedRun,
	listRuns,
	markSuperseded,
	type RunListing,
	readRun,
	writeRun,
} from "./store/runs.ts";
import {
	findSavedWorkflow,
	isDamagedSavedWorkflow,
	listSavedWorkflows,
	listSavedWorkflowsSync,
	type NewSavedWorkflow,
	type SavedListing,
	type SavedWorkflow,
	saveWorkflow,
	validateSavedArgs,
} from "./store/saved.ts";
import { SessionTails } from "./store/sessions.ts";
import {
	AGENT_NAME_PATTERN,
	type AgentDefinition,
	type AgentDefinitionEntry,
	type AgentDefinitionScope,
	isInvalidAgentDefinition,
	parseAgentDefinition,
} from "./subagent/agents.ts";
import { newestSessionPath, piInvocation } from "./subagent/invocation.ts";
import { createSubagentRunner } from "./subagent/runner.ts";
import { registerTools } from "./tools.ts";
import { registerCardRenderers } from "./tui/cards.ts";
import { type ConfirmResult, confirmDialogFactory, type KeySource, type TuiSource } from "./tui/confirm.ts";
import { formatDuration, formatUsd } from "./tui/format.ts";
import { DEFAULT_KEY, type LivePanelSource, livePanelFactory, type PanelRun, PULSE_MS, pulses } from "./tui/live-panel.ts";
import { type MonitorAction, type MonitorSnapshot, type MonitorSource, monitorFactory, type PresetView } from "./tui/monitor.ts";
import {
	effectiveModel,
	effectiveThinking,
	type PlanDefinition,
	type PlanView,
	planView,
	type RunSnapshot,
	type RunSummary,
	runSnapshot,
	runSummary,
} from "./tui/view.ts";
import type {
	AgentRecord,
	ArtifactRecord,
	HoleRecord,
	Limits,
	PhaseNode,
	QuestionRecord,
	RunRecord,
	RunStatus,
	StepRecord,
	StepState,
	StopReason,
	UsageTotals,
} from "./types.ts";

/**
 * The compiler pulls in the TypeScript package, which costs a good slice of a session's start, so
 * a session that never compiles a script never loads it: the module is imported the first time a
 * run needs it, and every compile after that shares the one load.
 */
let compilerModule: Promise<typeof import("./compiler/index.ts")> | undefined;

/** Loads the compiler once per session: the first compile pays for the load, the rest reuse it. */
function loadCompiler(): Promise<typeof import("./compiler/index.ts")> {
	compilerModule ??= import("./compiler/index.ts");
	return compilerModule;
}

// ---------- What a caller sees ----------

/** What a method of the engine answers: the data, or a code with a message and what explains it. */
export type EngineResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string; data?: unknown };

/** Where the script of a run comes from. */
export type ScriptOrigin =
	| { kind: "script"; text: string }
	| { kind: "path"; path: string; args?: Record<string, unknown> }
	| { kind: "saved"; name: string; args?: Record<string, unknown> };

/** The options of one run; only the fields a call gives. */
export interface RunOptions {
	/** Asks of the run in flight at once; a whole number of at least 1. The session's `maxConcurrentSubagentsPerSession` caps it. */
	maxConcurrency?: number;
	/** The model of every subagent that names none; `null` returns to the model of the session. */
	subagentModel?: string | null;
	/** Whether the subagents of the run get the MCP servers of the session. */
	mcp?: boolean;
}

/** What starts a run from a script. */
export interface CreateWorkflowInput {
	/** The label of the run, in the language of the user. */
	name: string;
	origin: ScriptOrigin;
	options?: RunOptions;
	/** Only the limits the call gives. */
	limits?: Limits;
}

/** What replaces a run with a revised script or with other settings. */
export interface AmendInput {
	runId: string;
	/** Absent: the script of the predecessor is kept and only the settings change. */
	origin?: ScriptOrigin;
	/** Only the fields the call gives; the predecessor's value is kept for the rest. */
	options?: RunOptions;
	/** Only the limits the call gives; the predecessor's value is kept for the rest. */
	limits?: Limits;
}

/** A run the engine has just started. */
export interface StartedRun {
	runId: string;
	status: RunStatus;
	/** The file an inline script was saved as, when it was. */
	draftPath?: string;
	/** What the run will do, as the confirmation showed it. */
	plan?: PlanView;
}

/** What starts a delegation: the tasks `delegate.ts` validates, with what it has no field for. */
export interface DelegateRunInput extends DelegateInput {
	/** The label of the run; made from the tasks when omitted. */
	name?: string;
	/** Only the limits the call gives. */
	limits?: Limits;
}

/**
 * What a method that can wait on the user takes besides its input: the signal pi gives the tool
 * call. When it fires nothing more is asked, nothing is started, and the call
 * answers as a rejection does, saying that the user cancelled it.
 */
export interface EngineCallOptions {
	signal?: AbortSignal;
}

/** What continues the subagent of a run with a new task: the call `delegate.ts` maps, and the run it continues. */
export interface DelegateResumeInput extends DelegateResumeCall {
	runId: string;
	/** Only the limits the call gives; the predecessor's value is kept for the rest. */
	limits?: Limits;
}

// ---------- What the engine is given ----------

/** What the engine needs of the `pi` object an extension receives. The `ExtensionAPI` of pi satisfies it. */
export interface EnginePi extends TranscriptApi {
	/** The event bus of the session. */
	events?: EventBus;
	/** The settings of pi, of which the engine reads the `subflow` object. */
	getSettings?(): unknown;
	/** pi's agent directory. The package's `getAgentDir()` is read when the object does not have it. */
	getAgentDir?(): string;
}

/** What a screen asks of the terminal of pi: a way to ask for a frame. The TUI itself satisfies it. */
export interface RenderSource {
	requestRender(): void;
}

/** What the engine hands pi as a widget or as a custom component. */
export interface Surface {
	render(width: number): readonly string[];
	invalidate?(): void;
}

/** The options `ctx.ui.custom` of pi takes. */
type CustomOptions = Parameters<ExtensionContext["ui"]["custom"]>[1];

/** What the engine needs of the UI of a session: where a new run asks the user and what it shows. */
export interface EngineUi {
	/** Shows a component with the keyboard focus until `done` is called; `ctx.ui.custom` of pi. */
	custom?<T>(
		factory: (tui: RenderSource, theme: Theme, keys: KeySource, done: (result: T) => void) => Surface,
		options?: CustomOptions,
	): Promise<T>;
	/** Asks a yes-or-no question; `ctx.ui.confirm` of pi. */
	confirm(title: string, message: string): Promise<boolean>;
	/** Asks the user to take one of `options`; `ctx.ui.select` of pi. */
	select?(title: string, options: string[]): Promise<string | undefined>;
	/** Shows a message to the user; `ctx.ui.notify` of pi. */
	notify(message: string, type?: "info" | "warning" | "error"): void;
	/** Shows a widget above the editor, or removes it when `undefined` is given; `ctx.ui.setWidget` of pi. */
	setWidget?(key: string, content: ((tui: RenderSource, theme: Theme) => Surface) | undefined): void;
	/** Puts a text in the editor; `ctx.ui.setEditorText` of pi. */
	setEditorText?(text: string): void;
	/** Whether pi shows the tool output of its transcript expanded; `ctx.ui.getToolsExpanded` of pi, absent where the UI has no such state. */
	getToolsExpanded?(): boolean | undefined;
}

/** What the engine needs of the context of a session. */
export interface EngineContext {
	/** Where the session runs: `"tui"`, `"rpc"`, `"print"`, or `"json"`. */
	mode: ExtensionContext["mode"];
	ui: EngineUi;
	/** The id of the pi session, which owns the runs it starts. */
	sessionId?: string;
	/** The directory the session works in. */
	cwd?: string;
	/** Whether the project is trusted, which alone lets its agent definitions be read. */
	trusted?: boolean;
	/** The model of the main agent, `provider/model`. */
	model?: string;
	/** The thinking level of the main agent. */
	thinking?: string;
	/** The models the session offers, as `provider/model`, in the order its own picker lists them; absent is none to pick. */
	models?: readonly string[];
	/**
	 * How pi decides the thinking levels of a model: the levels a model supports, and the nearest of them to a
	 * level it does not support. Read from the registry of the session; absent when the session offers none.
	 */
	thinkingLevels?: {
		levels(model: string): readonly string[];
		clamp(model: string, level: string): string;
	};
}

/** Why a session started, as pi tells it. A reload is the one case that reads `resumeOnReload`. */
export type SessionStartReason = "startup" | "reload" | "new" | "resume" | "fork";

/** What `createEngine` reads besides the `pi` object. Everything is optional: a test hands in what it changes. */
export interface EngineOptions {
	/** The directory the session works in; the `cwd` of the context at `start`, and the working directory before. */
	cwd?: string;
	/** The id of the pi session; read from the context at `start` when omitted. */
	sessionId?: string;
	/** Whether the project is trusted; read from the context at `start` when omitted. */
	trusted?: boolean;
	/** pi's agent directory; `getAgentDir()` of the package when omitted. */
	agentDir?: string;
	/** The root of the run data; the `storageDir` setting when omitted. */
	storageDir?: string;
	/** The `subflow` settings as the user wrote them; `pi.getSettings().subflow` when omitted. */
	rawSettings?: unknown;
	/** The runner of the subagents; one that starts pi children when omitted. */
	runner?: SubagentRunner;
	/** The context of the session: where a new run asks the user. Given here, or by `start`. A function is read on every use. */
	context?: EngineContext | (() => EngineContext | undefined);
	/** Milliseconds since the epoch; `Date.now` by default. */
	now?: () => number;
	/** The timers the engine and its runs wait on; unref'd ones by default. */
	timers?: DriverTimers;
	/** How the `pi` child is started, for the doctor; what the runner uses when omitted. */
	piCommand?: string[];
	/** Highlights the script in the confirmation; pi's `highlightCode` when omitted. */
	highlight?: (code: string, lang: string) => readonly string[];
	/** The event bus the events of the integration surface go out on; `pi.events` when omitted. */
	bus?: EventBus;
}

/** The engine of a session: everything that starts, looks at, or changes a run. */
export interface Engine extends SubflowCore {
	readonly settings: WorkflowSettings;
	readonly cwd: string;
	readonly trusted: boolean;
	/** Starts a run from a script, a file, or a saved workflow, once the user approved it. The signal is pi's. */
	createWorkflow(input: CreateWorkflowInput, options?: EngineCallOptions): Promise<EngineResult<StartedRun>>;
	createDelegation(input: DelegateRunInput): Promise<EngineResult<StartedRun>>;
	amendRun(input: AmendInput): Promise<EngineResult<StartedRun>>;
	/**
	 * The method of the RPC surface, with one thing more for a caller inside the package: a run that has to
	 * start again appends no `started` card with `card: false`, because the tool row of the model records the start.
	 */
	resume(
		params: { runId: string; agent?: string; message?: string },
		options?: { card?: boolean },
	): Promise<CoreResult<{ runId: string; status: RunStatus }>>;
	/**
	 * Stops the whole run. A run this engine does not drive is not stopped but discarded: it is marked
	 * stopped with the reason `discard`, whatever its record says of the process that made it. The answer
	 * says so with `stopReason`.
	 */
	stop(params: StopParams): Promise<CoreResult<{ runId: string; status: RunStatus; stopReason?: StopReason }>>;
	/**
	 * Marks a run that nothing drives `stopped` with the stop reason `discard`, as
	 * `discardRun` does: whatever its record says of its owner, nothing is started and no child is
	 * touched. A run that goes on here is refused, since `stop` is for that; so is one that is over.
	 */
	discard(params: { runId: string }): Promise<CoreResult<{ runId: string; status: RunStatus; stopReason: StopReason }>>;
	resumeDelegation(call: DelegateResumeInput): Promise<EngineResult<StartedRun>>;
	snapshot(runId: string): EngineResult<RunSnapshot>;
	/** Resolves when the run settles, waits on the main agent, `timeoutMs` has passed, or the signal aborts. Never stops the run. */
	waitFor(runId: string, timeoutMs: number, signal?: AbortSignal): Promise<EngineResult<RunSnapshot>>;
	answer(runId: string, questionId: string, message: string): Promise<EngineResult<boolean>>;
	fillHole(
		runId: string,
		holeId: string,
		fill: ScriptSource,
	): Promise<EngineResult<{ effectivePath: string; scriptPath?: string }>>;
	listSaved(): SavedListing;
	save(input: NewSavedWorkflow): Promise<EngineResult<SavedWorkflow>>;
	/** Runs a snippet now. The signal ends the snippet with the command it started, and starts nothing. */
	evalSnippet(source: ScriptSource, timeoutMs: number, options?: EngineCallOptions): Promise<EngineResult<{ value: unknown }>>;
	agentDefinitions(): AgentDefinitionEntry[];
	doctor(): Promise<DoctorLine[]>;
	setPanel(on: boolean): void;
	setPanelExpanded(on: boolean): void;
	/** Whether the user wants the live panel: `widget off` removes it until `widget on` puts it back. */
	panelWanted?(): boolean;
	openMonitor(): Promise<void>;
}

// ---------- Shared helpers ----------

/** The environment variable that approves a new run where no user can be asked. */
const AUTO_APPROVE_ENV = "PI_SUBFLOW_AUTO_APPROVE";
/** What an eval answers when its call was aborted before the snippet ran. */
const SNIPPET_NOT_RUN = "The user cancelled the call, so the snippet did not run.";
/** What an eval answers when its call was aborted while the snippet ran: the command it started ended with it. */
const SNIPPET_CANCELLED =
	"The user cancelled the call, so the snippet ended without a value; a command it had started is ended with it.";
/** The environment variable that marks the process as the child of a subagent. */
const CHILD_ENV = "PI_SUBFLOW_CHILD";
/** The key the live panel is registered under. */
export const PANEL_KEY = "pi-subflow";
/** How often the engine looks whether the live panel needs a new frame, in ms. */
const TICK_MS = 1000;
/**
 * The persona of a delegated task that names neither a definition nor a persona. Without one the
 * compiler reads `agent("agent-1")` as the name of a definition, so the engine
 * gives the subagent the least role there is.
 */
const DEFAULT_DELEGATE_PERSONA =
	"You are a subagent of the main agent. Do the task you are given with the tools you have, and answer with what the task asks for.";
/** The most asks the fleet of `status` lists. */
const FLEET_MAX = 100;
/** How long the label of a run may be. */
const NAME_MAX = 200;
/** The file a run directory keeps of the commands that go on in it, which `endLeftoverCommands` reads. */
const COMMANDS_FILE = "commands.json";
/** The directory under the runs directory that a run is made in before it takes its own name; no pass over the runs looks in it. */
const MAKING_DIRECTORY = ".new";

const SETTLED: ReadonlySet<RunStatus> = new Set<RunStatus>(["completed", "errored", "stopped", "superseded"]);
const IN_FLIGHT: ReadonlySet<StepState> = new Set<StepState>(["running", "waiting-answer"]);
const PRESETS: ReadonlySet<ArtifactRecord["kind"]> = new Set<ArtifactRecord["kind"]>(["chart", "table", "metrics", "board"]);
const NO_USAGE: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
/** The fields an RPC `spawn` reads. A field that is not one of these is refused rather than ignored. */
const SPAWN_FIELDS: ReadonlySet<string> = new Set([
	"kind",
	"name",
	"script",
	"path",
	"saved",
	"args",
	"maxConcurrency",
	"max_concurrency",
	"subagentModel",
	"subagent_model",
	"mcp",
	"timeoutMs",
	"timeout_ms",
	"maxToolCalls",
	"max_tool_calls",
	"maxCost",
	"max_cost",
	"tasks",
	"mode",
]);
/** The fields the `settings` of an RPC `update` reads. */
const UPDATE_FIELDS: ReadonlySet<string> = new Set([
	"maxConcurrency",
	"max_concurrency",
	"subagentModel",
	"subagent_model",
	"mcp",
	"timeoutMs",
	"timeout_ms",
	"maxToolCalls",
	"max_tool_calls",
	"maxCost",
	"max_cost",
]);
/** The fields of the options of a run, as a call names them. */
const OPTION_FIELDS: ReadonlySet<string> = new Set([
	"maxConcurrency",
	"subagentModel",
	"modelOverride",
	"thinkingOverride",
	"mcp",
]);

/** The thinking levels pi knows, in the order of its ladder; a level a run keeps is one of them. */
const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** The fields of the limits of a run, as a call names them. */
const LIMIT_FIELDS: ReadonlySet<string> = new Set(["timeoutMs", "maxToolCalls", "maxCost"]);
/** Whether two usage totals say the same. */
function sameUsage(left: UsageTotals, right: UsageTotals): boolean {
	return (
		left.input === right.input &&
		left.output === right.output &&
		left.cacheRead === right.cacheRead &&
		left.cacheWrite === right.cacheWrite &&
		left.cost === right.cost &&
		left.turns === right.turns
	);
}

/**
 * The code of a failure in the words of the RPC server. The tools read the codes
 * of the engine contract; the surface answers with the ones its own refusals use.
 */
const RPC_CODES: Readonly<Record<string, string>> = {
	unknown_run: "UNKNOWN_RUN",
	invalid_params: "INVALID_PARAMS",
	limit_reached: "LIMIT_REACHED",
	rejected: "REJECTED",
	diagnostics: "DIAGNOSTICS",
	script_unchanged: "SCRIPT_UNCHANGED",
	record_not_kept: "RECORD_NOT_KEPT",
};
/** The fields each control request of the RPC surface reads; a field that is not one of them is refused rather than ignored. */
const CONTROL_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
	steer: new Set(["runId", "askId", "agent", "message", "mode"]),
	stop: new Set(["runId", "askId"]),
	pause: new Set(["runId", "askId", "agent"]),
	resume: new Set(["runId", "agent", "message"]),
};

/** A failure before anything ran, with its code. */
function failure<T>(code: string, message: string, data?: unknown): EngineResult<T> {
	return data === undefined ? { ok: false, code, message } : { ok: false, code, message, data };
}

/** The answer of a method that names a run this session does not own. */
function unknownRun(runId: string): EngineResult<never> {
	return failure("unknown_run", `This session knows no run ${JSON.stringify(runId)}.`);
}

/** The answer of a method whose run the user did not approve. */
function rejected(what: string): EngineResult<never> {
	return failure("rejected", `The user did not approve ${what}; nothing ran.`);
}

/**
 * The answer of a method whose call the user aborted: the result a rejection
 * returns, saying what cancelled it.
 */
function cancelled(what: string): EngineResult<never> {
	return failure("rejected", `The user cancelled the call, so ${what} was not started; nothing ran.`);
}

/**
 * Whether the signal of a call has fired. Read through a function, since it changes while a method
 * waits, which the control flow of the method cannot see.
 */
function gone(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

/** What refuses to store a script that does not compile, carrying its diagnostics. */
class DoesNotCompile extends Error {
	readonly diagnostics: Diagnostic[];

	constructor(message: string, diagnostics: Diagnostic[]) {
		super(message);
		this.diagnostics = diagnostics;
	}
}

/**
 * The answer of a wait for a run that settled while its record could not be written: the run is
 * over, and what became of it is said here, with what it returned, since the model reads an
 * answer that failed for its message alone. It is no success, because nothing on the disk says
 * the run ended: a reader of the record after a restart would find the run going on still.
 */
function unkeptWait(record: RunRecord, error: string, file: string, snapshot: RunSnapshot): EngineResult<RunSnapshot> {
	const became =
		record.status === "completed"
			? `completed and returned ${shortAnswer(record.result?.value, record)}`
			: record.status === "errored"
				? "errored"
				: `stopped (${record.stopReason ?? "unknown"})`;
	return failure(
		"record_not_kept",
		`Run ${record.id} ${became}, but its record could not be written to ${file}: ${error}. Nothing on the disk says the run ended: after a restart it is offered as interrupted, or as it last stood there. For the whole run as this session holds it call workflow_run ${JSON.stringify({ action: "get", run_id: record.id })}.`,
		snapshot,
	);
}

/** What the top-level fields of a record hold: the table `store/runs.ts` keeps for the records it reads, which cannot be awaited where a listing is made. */
const RECORD_FIELDS: Readonly<Record<string, "text" | "instant" | "count" | "list" | "record">> = {
	id: "text",
	name: "text",
	createdAt: "instant",
	startedAt: "instant",
	endedAt: "instant",
	cwd: "text",
	sessionId: "text",
	ownerPid: "count",
	scriptPath: "text",
	originalPath: "text",
	effectivePath: "text",
	scriptHash: "text",
	importedFrom: "text",
	resumedFrom: "text",
	options: "record",
	limits: "record",
	args: "record",
	worktreeAgents: "list",
	spawns: "count",
	pausedAt: "count",
	pausedMs: "count",
	activeMs: "count",
	phases: "list",
	phaseStates: "list",
	steps: "list",
	agents: "list",
	logs: "list",
	logsDropped: "count",
	reports: "list",
	artifacts: "list",
	holes: "list",
	questions: "list",
	usage: "record",
	result: "record",
	error: "record",
	notified: "list",
};

/** The fields a record may leave out; every other one has to be there. */
const RECORD_OPTIONAL: ReadonlySet<string> = new Set([
	"startedAt",
	"endedAt",
	"importedFrom",
	"resumedFrom",
	"pausedAt",
	"activeMs",
	"args",
	"logsDropped",
	"result",
	"error",
]);

/** Whether a field of a record holds what its kind asks. */
const RECORD_HOLDS: Readonly<Record<"text" | "instant" | "count" | "list" | "record", (value: unknown) => boolean>> = {
	text: (value) => typeof value === "string",
	instant: (value) => typeof value === "string" && Number.isFinite(Date.parse(value)),
	count: (value) => typeof value === "number" && Number.isFinite(value),
	list: Array.isArray,
	record: isRecord,
};

/** The statuses, the stop reasons, and the kinds of source a record of this version can name. */
const RECORD_STATUSES: ReadonlySet<string> = new Set<RunStatus>([
	"running",
	"paused",
	"completed",
	"errored",
	"stopped",
	"superseded",
]);
const RECORD_STOP_REASONS: ReadonlySet<string> = new Set<StopReason>([
	"user",
	"model",
	"interrupted",
	"provider",
	"budget",
	"discard",
]);
const RECORD_SOURCES: ReadonlySet<string> = new Set(["script", "path", "saved", "delegate"]);

/**
 * The record of the run `id` as its `run.json` holds it, or `undefined` when the file holds no
 * record of that run this version can use. Read without waiting, for a listing,
 * and checked as `readRun` of `store/runs.ts` checks a record, by the same rules: the file may be
 * another process's, and a test holds the two readings together. Only the top level is checked, as
 * there: the steps, logs, and reports of a run are the driver's to write.
 */
function readStoredRun(path: string, id: string): RunRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
	return isRecord(value) && value.id === id && holdsRecord(value) ? (value as unknown as RunRecord) : undefined;
}

/** Whether a value read from a `run.json` is a record this version can use. */
function holdsRecord(value: Record<string, unknown>): boolean {
	if (value.version !== 1) return false;
	if (typeof value.status !== "string" || !RECORD_STATUSES.has(value.status)) return false;
	const stopReason = value.stopReason;
	if (stopReason !== undefined && (typeof stopReason !== "string" || !RECORD_STOP_REASONS.has(stopReason))) return false;
	for (const [field, kind] of Object.entries(RECORD_FIELDS)) {
		const held = value[field];
		if (held === undefined) {
			if (!RECORD_OPTIONAL.has(field)) return false;
		} else if (!RECORD_HOLDS[kind](held)) {
			return false;
		}
	}
	const source = value.source;
	return (
		isRecord(source) &&
		typeof source.kind === "string" &&
		RECORD_SOURCES.has(source.kind) &&
		(source.name === undefined || typeof source.name === "string")
	);
}

/** What a method of the RPC surface answers: the code of a failure in the words of the server. */
function asCore<T>(result: EngineResult<T>): CoreResult<T> {
	return result.ok ? result : { ok: false, code: RPC_CODES[result.code] ?? result.code, message: result.message };
}

/** Why a control request carries a field that is not one of its own, or `undefined` when it does not. */
function refused(method: keyof typeof CONTROL_FIELDS, params: object): EngineResult<never> | undefined {
	const unknown = Object.keys(params).filter((field) => !CONTROL_FIELDS[method].has(field));
	return unknown.length === 0
		? undefined
		: failure("invalid_params", `These are not fields of a ${method}: ${unknown.join(", ")}.`);
}

/** The next id of a run: `wf-` and twelve hex characters. */
function nextRunId(): string {
	return `wf-${randomBytes(6).toString("hex")}`;
}

/** Whether a value is an object and not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The text of a value, or `undefined` when it is none. */
function textOf(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** The message of an error, or its text. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The first line of a text, with single spaces. */
function firstLine(text: string): string {
	return text.split("\n")[0].replace(/\s+/g, " ").trim();
}

/** Whether a run has nothing more to wait for. */
function isSettled(status: RunStatus): boolean {
	return SETTLED.has(status);
}

/** Whether a question waits for the main agent. */
function isPending(question: QuestionRecord): boolean {
	return question.answeredAt === undefined && question.answer === undefined;
}

/** A promise the engine resolves by hand. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve: (value: T) => void = () => undefined;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Calls a listener so that nothing it throws reaches a run. */
function safe<T>(listener: (value: T) => void, value: T): void {
	try {
		listener(value);
	} catch {
		// A listener is nobody's to break a run.
	}
}

/** A promise that stays rejected is dropped: nothing in the engine depends on it. */
function nothing(): void {}

/** The id of an ask from the agent key and the ordinal the driver gives it. */
function askIdOf(key: string, ordinal: number): string {
	return `ask-${key}-${ordinal}`;
}

/** The shape of a pi context as the engine reads it. A local adapter, so that a test hands in a plain object. */
function contextOf(ctx: ExtensionContext): EngineContext {
	const model = ctx.model;
	const models = offeredModels(ctx);
	const thinkingLevels = thinkingLevelsOf(ctx);
	return {
		mode: ctx.mode,
		ui: uiOf(ctx.ui),
		sessionId: ctx.sessionManager.getSessionId(),
		cwd: ctx.cwd,
		trusted: ctx.isProjectTrusted(),
		...(model === undefined ? {} : { model: `${model.provider}/${model.id}` }),
		...(ctx.thinkingLevel === undefined ? {} : { thinking: String(ctx.thinkingLevel) }),
		...(models.length === 0 ? {} : { models }),
		...(thinkingLevels === undefined ? {} : { thinkingLevels }),
	};
}

/**
 * The models the session offers a picker, as `provider/model`: the models the session is scoped to when
 * it is scoped, and else every model of the registry, which is what the picker of pi itself lists. A pi
 * without a registry, as a test hands in, offers none.
 */
function offeredModels(ctx: ExtensionContext): string[] {
	const scoped = ctx.scopedModels ?? [];
	const models = scoped.length > 0 ? scoped.map((entry) => entry.model) : (ctx.modelRegistry?.getAvailable() ?? []);
	return [...new Set(models.map((model) => `${model.provider}/${model.id}`))];
}

/**
 * The thinking levels of the models the session offers, as pi itself decides them: `clampThinkingLevel` and
 * `getSupportedThinkingLevels` of pi-ai, over the models of the registry, which is every model a run can
 * name; the empty id is the model of the session. A model the registry does not know takes every level and
 * keeps the one it is given, as pi does for a model it cannot look up. A pi without a registry offers none.
 */
function thinkingLevelsOf(ctx: ExtensionContext): EngineContext["thinkingLevels"] {
	if (ctx.modelRegistry === undefined) return undefined;
	const available = ctx.modelRegistry.getAvailable();
	const byId = new Map<string, Model<Api>>(available.map((model) => [`${model.provider}/${model.id}`, model]));
	const session = ctx.model === undefined ? undefined : `${ctx.model.provider}/${ctx.model.id}`;
	const known = (id: string): Model<Api> | undefined => byId.get(id === "" ? (session ?? "") : id);
	return {
		levels: (id) => {
			const model = known(id);
			return model === undefined ? THINKING_LEVELS : getSupportedThinkingLevels(model);
		},
		clamp: (id, level) => {
			const model = known(id);
			return model === undefined ? level : clampThinkingLevel(model, level as ModelThinkingLevel);
		},
	};
}

/** The UI of a pi context as the engine reads it. */
function uiOf(ui: ExtensionContext["ui"]): EngineUi {
	// What pi mounts is a `Component`; the engine names only `render`, so the surface is widened back here.
	const component = (surface: Surface): Component => surface as Component;
	return {
		custom: (factory, options) =>
			ui.custom((tui, theme, keybindings, done) => component(factory(tui, theme, keybindings, done)), options),
		confirm: (title, message) => ui.confirm(title, message),
		select: (title, options) => ui.select(title, options),
		notify: (message, type) => ui.notify(message, type),
		setWidget: (key, content) =>
			ui.setWidget(key, content === undefined ? undefined : (tui, theme) => component(content(tui, theme))),
		setEditorText: (text) => ui.setEditorText(text),
		// The panel is in the form pi shows its tool output in, so one key expands what the user looks at.
		getToolsExpanded: () => ui.getToolsExpanded?.(),
	};
}

// ---------- Inside the engine ----------

/** What was last told on the bus of one ask step. */
interface Seen {
	state: StepState;
	activity: string | undefined;
	usage: UsageTotals;
}

/** A hole as one text of the script of a run has it: what the compiler made of it, and which text that is. */
interface KnownHole {
	info: HoleInfo;
	/**
	 * The number of the text of the run the info belongs to: the one the run started with is 0, and
	 * every fill makes the next. `-1` is a text from before the engine drove the run, whose holes are
	 * found again by what they say.
	 */
	depth: number;
}

/** A run with a driver behind it. */
interface LiveRun {
	record: RunRecord;
	/** The script the driver was started with: the one the sandbox runs, whose hole ids the run goes by. */
	readonly first: CompiledScript;
	/** The script of the text the next fill is spliced into, with every fill so far. */
	script: CompiledScript;
	/** That text, once the engine knows it. */
	source?: string;
	/** Where each fill so far was spliced into the text it found, and how much it added there. */
	readonly splices: { at: number; by: number }[];
	/** Every hole of every text so far, by the id it had in that text. */
	readonly holes: Map<string, KnownHole>;
	driver: RunDriver;
	/** The outcome of the run, when it has settled. */
	done: Promise<RunOutcome>;
	/** Resolves when the engine has done everything the settle of the run asks for. */
	settled: Promise<void>;
	off: () => void;
	/** The ask steps whose settlement went out with the usage event that ended them. */
	readonly told: Set<number>;
	readonly last: Map<number, Seen>;
	/** The fills of the run take turns: each is compiled from what the one before it wrote. */
	filling: Promise<void>;
}

/** What a run takes from its predecessor, as an amend or a resumed delegation does. */
interface Imported {
	/** The directory of the predecessor. */
	directory: string;
	/** The subagents of the predecessor whose conversation continues and whose worktree is made again. */
	agents: readonly AgentRecord[];
	/** The agent keys whose session files are copied; every session when omitted. */
	keys?: readonly string[];
	/** An amend that keeps the script hands the fills of its predecessor on: the holes it filled are answered from them again. */
	fills?: boolean;
}

/** A script that was resolved, compiled, and checked: everything a run starts with, and nothing on the disk yet. */
interface Prepared {
	record: RunRecord;
	script: CompiledScript;
	/** The script as it was compiled. */
	source: ScriptSource;
	plan: PlanView;
	/** The names of the agent definitions the script reads; an empty list means the run reads no file. */
	definitions: string[];
	/** An inline script, saved as a draft once the run is approved. */
	draft?: { name: string; id: string; path: string; text: string };
	/**
	 * The script with every fill spliced in, for an amend that keeps the script of its predecessor; read
	 * again when the amend is committed, after the predecessor stopped. The original until then.
	 */
	effective?: string;
	/** Set when the amend is committed: what the journal of the predecessor holds, which its finished asks are imported from. */
	cache?: CacheIndex;
	args?: Readonly<Record<string, unknown>>;
	imported?: Imported;
}

/** An amend that is ready: the run it replaces and what the new run starts with, or the retune it made in place. */
interface AmendReady {
	predecessor: RunRecord;
	ready?: Prepared;
	inPlace?: StartedRun;
}

/** What the driver of one run is started with. */
interface DriveOptions {
	journal: Journal;
	replay: boolean;
	/** Whether the start gets its `started` card: it has none when a tool row is the record of it. */
	card: boolean;
	cache?: CacheIndex;
	args?: Readonly<Record<string, unknown>>;
}

/** What a script origin resolved to. */
interface Resolved {
	text: string;
	path: string;
	source: RunRecord["source"];
	args?: Record<string, unknown>;
	draft?: NonNullable<Prepared["draft"]>;
	/** What a saved workflow declares, which its arguments are checked against. */
	metadata?: SavedMetadata;
}

/** A value that was read from a call, or why it cannot be used. */
type Checked<T> = { ok: true; data: T } | { ok: false; message: string; problems?: string[] };

/** The place a call that may start a run holds among the active runs, from before its first await until the run goes on or the call ends. */
type Place = symbol;

/** What `run.json` of a run was, as to its time and its size, when the engine last read it or wrote it. */
interface Stamp {
	mtimeMs: number;
	size: number;
}

/** What asking the user to approve something came to: yes; no; or that nobody could be asked where the session runs, as in print and json mode. */
type Approval = "approved" | "declined" | "unasked";

/**
 * The decision of the user on a run, and the model and the thinking level they chose for every subagent in the
 * dialog when they chose one. A pick is kept only with an approval: one made before a rejection reaches nothing.
 */
interface Decision {
	approval: Approval;
	modelOverride?: string;
	thinkingOverride?: string;
}

/** Keeps the holes of a script under the ids they have in its text, which is the `depth`-th of a run. */
function knowHoles(live: LiveRun, script: CompiledScript, depth: number): void {
	for (const info of script.holes) live.holes.set(info.id, { info, depth });
}

/**
 * Where a hole of an older text of a run is in the current one: every fill spliced in before it moved
 * it by what it added. `undefined` for a hole of a text from before the engine drove the run.
 */
function placeOf(live: LiveRun, hole: KnownHole): number | undefined {
	if (hole.depth < 0) return undefined;
	let at = hole.info.start;
	for (let depth = hole.depth; depth < live.splices.length; depth++) {
		const splice = live.splices[depth];
		if (splice !== undefined && at > splice.at) at += splice.by;
	}
	return at;
}

/**
 * The hole `holeId` names, as the current text of a run has it. The id of a hole
 * is made from its line and column, so a fill spliced in before it gives it another one in the text
 * that follows, while the run goes by the id of the text it started with. A hole the engine knows is
 * found again by where the fills moved it, and one it does not know, as a hole inside a fill, by its
 * id. One of a text from before the engine drove the run is found by what its call says: it is the
 * n-th hole that says the same, counting the holes before it that say so and are not filled.
 */
async function holeNow(live: LiveRun, record: RunRecord, holeId: string, text: string): Promise<HoleInfo | undefined> {
	const known = live.holes.get(holeId);
	const place = known === undefined ? undefined : placeOf(live, known);
	if (place !== undefined) return live.script.holes.find((hole) => hole.start === place);
	if (known === undefined) return live.script.holes.find((hole) => hole.id === holeId);
	const index = live.first.holes.findIndex((hole) => hole.id === holeId);
	const original = await readText(record.originalPath);
	if (index < 0 || original === undefined) return undefined;
	const said = (hole: HoleInfo, inText: string): string => inText.slice(hole.start, hole.end);
	const call = said(known.info, original);
	const filled = new Set(record.holes.filter((hole) => hole.status === "filled").map((hole) => hole.id));
	let rank = 0;
	for (let before = 0; before < index; before++) {
		const other = live.first.holes[before];
		if (other !== undefined && said(other, original) === call && !filled.has(other.id)) rank++;
	}
	return live.script.holes.filter((hole) => said(hole, text) === call)[rank];
}

/** The engine of one session. `createEngine` makes it, and `Engine` is all a caller sees of it. */
class SessionEngine implements Engine {
	readonly settings: WorkflowSettings;
	/** One line per problem of the settings, told to the user when the session starts. */
	readonly settingsProblems: readonly string[];
	readonly capabilities = CAPABILITIES;

	private readonly pi: EnginePi;
	private readonly runner: SubagentRunner;
	private readonly session: DriverSession;
	private readonly timers: DriverTimers;
	private readonly now: () => number;
	private readonly definitions: AgentDefinitionSource;
	private readonly options: EngineOptions;
	private readonly bus: EventBus;
	private readonly active = new Map<string, LiveRun>();
	/**
	 * The places among the active runs that calls hold which may start one. pi runs the tool calls of
	 * one message together, and a run is among the active ones only once its driver starts, after
	 * several awaits: so a call takes its place before its first await, and two calls of one message
	 * cannot both pass `maxActiveRuns`.
	 */
	private readonly places = new Set<Place>();
	private readonly known = new Map<string, RunRecord>();
	/** When the runs directory was last read for a listing: the monitor, which lists on every frame, reads it at most once a second. */
	private scannedAt: number | undefined;
	/** What `run.json` of each run the engine does not drive was when it was last read or written, so that a listing reads a record again only when it changed. */
	private readonly stamps = new Map<string, Stamp>();
	private readonly changes = new Set<(run: RunRecord) => void>();
	private readonly children = new Set<(child: ChildActivity) => void>();
	private readonly usages = new Set<(usage: UsageUpdate) => void>();
	private readonly waiters = new Map<string, Set<() => void>>();
	private readonly screens = new Set<() => void>();
	private readonly approved = new Map<string, { kind: "spawn"; prepared: Prepared } | { kind: "update"; ready: AmendReady }>();
	private readonly appended: UsageRow[] = [];
	private rows: UsageRow[] = [];
	/** What the ledger was, as to its time and its size, after the engine last read or repaired it: a file that stands as it was is not parsed again. */
	private ledgerStamp: Stamp | undefined;
	private parentUsage: UsageTotals = { ...NO_USAGE };
	private writes: Promise<void> = Promise.resolve();
	/** The runs whose record could not be written the last time it was tried, with what the file system reported. A run leaves when a write of its record succeeds. */
	private readonly unkept = new Map<string, string>();
	/** Whether the user was told that a record could not be written: the first failure is told, and only that one. */
	private unkeptTold = false;
	private ledger: Promise<void> = Promise.resolve();
	/** Whether the user was told that an append to the ledger failed: the first one is told, and only that one. */
	private ledgerFailureTold = false;
	private readonly rawSettings: unknown;
	private agentDir: string;
	private cwdNow: string;
	private sessionIdNow: string;
	private trustedNow: boolean;
	private runsDirectory = "";
	private draftsDirectory = "";
	private ledgerPath = "";
	private contextNow: EngineContext | undefined;
	private events: EventPublisher | undefined;
	private eventsFor = "";
	private panelRequested = true;
	/**
	 * Whether the panel shows the expanded form of the one run: `ctrl+o`, the key of pi that expands the
	 * tool output, folds and expands it too, and `/subflow widget expanded on|off` sets it as it is.
	 */
	private panelExpanded = true;
	/**
	 * Whether pi showed its tool output expanded at the last frame the panel read: a press of `ctrl+o`
	 * arrives as a change of it, since the extension cannot register a key pi reserves for itself.
	 */
	private toolOutputExpanded: boolean | undefined;
	private panelShown = false;
	private requestRender: (() => void) | undefined;
	private monitorRender: (() => void) | undefined;
	private revision = 0;
	private renderedRevision = -1;
	private renderedSecond = -1;
	private panelRuns: readonly PanelRun[] = [];
	private panelRevision = -1;
	private panelSecond = -1;
	private panelTime = 0;
	private tick: unknown;
	/** The timer of the pulse of the live panel, while it shows a run that goes on. */
	private frame: unknown;
	/** The revision the last tick of the engine told the screens about, so a tick over an unchanged session tells nothing. */
	private toldRevision = -1;
	/** The tails of the session files of the runs, each kept until its file changes, so a frame of the monitor reads a file only when it grew. */
	private readonly tails = new SessionTails();
	/**
	 * The session file the fallback of the transcript found for an agent of a run, with when its
	 * directory was last listed, so the sessions of a run are not listed for every frame.
	 */
	private readonly sessionFiles = new Map<string, { path: string; scannedAt: number }>();
	/** The run summaries the monitor reads, made again only when a run changed, or a second passed over a run whose time moves. */
	private monitorRuns: readonly RunSummary[] = [];
	private monitorStamp = "";
	/** The monitor snapshots of a run, kept the same way as the summaries. */
	private readonly monitorSnapshots = new Map<string, { stamp: string; view: MonitorSnapshot }>();
	/** While the engine stops its runs because the session ends: nothing is sent to the model then. */
	private closing = false;
	private disposed = false;
	/**
	 * How many compactions of the session run at once. While one does, a notice waits: pi is busy
	 * summarizing, and `/compact` has just aborted the main turn, so a notice would start a turn in the
	 * middle of it. The notices go out when the last one ends, whichever way it ended.
	 */
	private compactions = 0;
	/** The notices that came while the session compacted, oldest first. */
	private readonly heldNotices: Notice[] = [];
	/**
	 * The announcements of waiting questions and holes that went out before a manual compaction began,
	 * by run and notice key. Its abort may have taken the turn that would have answered them, so each
	 * one that still waits when it ends is said again.
	 */
	private readonly repeats = new Map<string, { record: RunRecord; notice: Notice }>();
	/** What the live panel reads when it renders. */
	private panelRows = (): number => 24;
	private readonly panelSource: LivePanelSource = {
		runs: () => this.panelViews(),
		now: () => this.panelTime,
		rows: () => this.panelRows(),
		expanded: () => this.panelForm(),
		/** The key pi reserves for expanding its own output: the panel names the one the session has. */
		key: () => keyText("app.tools.expand") || DEFAULT_KEY,
	};
	/** What the monitor needs and cannot fetch itself. */
	private readonly monitor: MonitorSource = {
		runs: () => this.monitorViews(),
		snapshot: (runId) => this.monitorViewOf(runId),
		transcript: (runId, agent, lines) => this.transcript(runId, agent, lines),
		stop: (runId) => this.fromMonitor(this.stop({ runId })),
		pause: (runId, agent) => this.fromMonitor(this.pause({ runId, agent })),
		resume: (runId) => this.fromMonitor(this.resume({ runId })),
		panelEnabled: () => this.panelShown,
		setPanel: (enabled) => this.setPanel(enabled),
		now: () => this.now(),
		revision: () => this.revision,
		subscribe: (listener) => {
			this.screens.add(listener);
			return () => {
				this.screens.delete(listener);
			};
		},
	};

	constructor(pi: EnginePi, options: EngineOptions = {}) {
		this.pi = pi;
		this.options = options;
		const settings = pi.getSettings?.();
		const raw = options.rawSettings ?? (isRecord(settings) ? settings.subflow : undefined);
		const parsed = parseSettings(raw);
		this.settings = parsed.settings;
		this.settingsProblems = parsed.problems;
		this.rawSettings = raw;
		this.runner =
			options.runner ??
			createSubagentRunner({
				settings: this.settings,
				...(options.piCommand === undefined ? {} : { piCommand: options.piCommand }),
			});
		this.now = options.now ?? Date.now;
		this.timers = options.timers ?? unrefTimers();
		this.cwdNow = resolve(options.cwd ?? process.cwd());
		this.sessionIdNow = options.sessionId ?? "";
		this.trustedNow = options.trusted === true;
		this.agentDir = options.agentDir ?? pi.getAgentDir?.() ?? getAgentDir();
		const given = typeof options.context === "function" ? undefined : options.context;
		this.session = createDriverSession(this.settings, {
			now: this.now,
			trusted: this.trustedNow,
			...(given?.model === undefined ? {} : { model: given.model }),
			...(given?.thinking === undefined ? {} : { thinking: given.thinking }),
		});
		this.bus = options.bus ?? pi.events ?? { emit: () => undefined, on: () => () => undefined };
		this.definitions = {
			resolve: (name) => {
				const found = this.findDefinition(name);
				return found === undefined ? undefined : definitionView(found);
			},
			notFound: (name) =>
				agentDefinitionNotFoundMessage({ name, cwd: this.cwdNow, trusted: this.trustedNow, agentDir: this.agentDir }),
		};
		this.locate();
	}

	get cwd(): string {
		return this.cwdNow;
	}

	get sessionId(): string {
		return this.sessionIdNow;
	}

	get trusted(): boolean {
		return this.trustedNow;
	}

	// ---------- The session ----------

	/**
	 * Adopts the session that starts, does what its policy says with the runs a restart interrupted,
	 * deletes what the retention gives up, and publishes `ready`.
	 * A reload reads `resumeOnReload`; every other start reads `resumePolicy`. Nothing this does stops
	 * pi from starting: a step that fails is told to the user and the next one goes on.
	 */
	async start(reason: SessionStartReason, context?: EngineContext): Promise<void> {
		if (this.active.size > 0) await this.stopAll();
		this.disposed = false;
		if (context !== undefined) this.adopt(context);
		// What a lost owner left running ends before any run of the project is resumed or asked about.
		await this.trying(() => this.endLeftovers());
		const policy = reason === "reload" ? this.settings.resumeOnReload : this.settings.resumePolicy;
		const found = await this.trying(() =>
			applyResumePolicy(this.runsDirectory, {
				policy,
				windowHours: this.settings.resumeWindowHours,
				now: this.now(),
				sessionId: this.sessionIdNow,
			}),
		);
		if (found !== undefined) {
			for (const { run } of found.runs) this.known.set(run.id, run);
			if (policy === "auto") await this.resumeAll(found.runs);
			else if (policy === "discard") {
				this.notify(
					found.discarded.length === 0
						? "No interrupted run was discarded."
						: `Discarded ${found.discarded.length} interrupted run(s): ${names(found.discarded)}. Their artifacts stay until retention.`,
				);
			} else await this.askAbout(found.runs);
		}
		const aged = await this.trying(() =>
			applyRetention(this.runsDirectory, { retentionDays: this.settings.retentionDays, now: this.now() }),
		);
		if (aged !== undefined) for (const run of aged.deleted) this.known.delete(run.id);
		// The runs as the two passes above left them: what the engine lists from now on, and what the ledger is held against.
		const listing = await this.trying(() => listRuns(this.runsDirectory));
		if (listing !== undefined) this.takeListing(listing);
		await this.trying(() => this.sweepTheLedger(listing));
		await this.trying(() => this.refreshSaved());
		for (const problem of this.settingsProblems) this.notify(problem, "warning");
		this.publisher().ready();
		this.syncPanel();
	}

	/** What `session_shutdown` does: every run that goes on is marked interrupted and its children are stopped. */
	async shutdown(): Promise<void> {
		await this.stopAll();
		this.disposed = true;
		this.events?.dispose();
		this.events = undefined;
		this.eventsFor = "";
		if (this.tick !== undefined) {
			this.timers.clear(this.tick);
			this.tick = undefined;
		}
		if (this.frame !== undefined) {
			this.timers.clear(this.frame);
			this.frame = undefined;
		}
		this.showPanel(false);
		this.waiters.clear();
		this.approved.clear();
		this.heldNotices.length = 0;
		this.repeats.clear();
	}

	/** Stops every run that goes on as interrupted and waits until the engine is done with each. */
	private async stopAll(): Promise<void> {
		const entries = [...this.active.values()];
		this.closing = true;
		await Promise.all(
			entries.map(async (entry) => {
				await entry.driver.stop("interrupted").catch(nothing);
				await entry.settled;
			}),
		);
		this.closing = false;
	}

	/** Takes what the context of the session says: its id, its directory, its trust, and its model. */
	private adopt(context: EngineContext): void {
		this.contextNow = context;
		if (context.sessionId !== undefined) this.sessionIdNow = context.sessionId;
		if (context.cwd !== undefined) this.cwdNow = resolve(context.cwd);
		if (context.trusted !== undefined) this.trustedNow = context.trusted === true;
		if (context.model !== undefined) this.session.model = context.model;
		if (context.thinking !== undefined) this.session.thinking = context.thinking;
		this.session.trusted = this.trustedNow;
		this.locate();
	}

	/** Runs a step of a session start; a step that fails is told to the user and the next one goes on. */
	private async trying<T>(step: () => Promise<T>): Promise<T | undefined> {
		try {
			return await step();
		} catch (error) {
			this.notify(`pi-subflow could not read its storage: ${messageOf(error)}`, "error");
			return undefined;
		}
	}

	/** Where the run data of this project lives: under the agent directory, or where the setting says. */
	private locate(): void {
		const root = workflowRoot(this.agentDir, this.options.storageDir ?? this.settings.storageDir);
		const project = projectDir(root, projectKey(this.cwdNow));
		this.runsDirectory = runsDirectoryOf(project);
		this.draftsDirectory = draftsDir(project);
		this.ledgerPath = usageLedgerPath(root);
	}

	/** The context of the session, read on every use so that a caller may hand in a function. */
	private context(): EngineContext | undefined {
		const given = this.options.context;
		return typeof given === "function" ? given() : (this.contextNow ?? given);
	}

	/** Whether a new run needs no approval: the setting says so, or the environment variable does. */
	private autoApproved(): boolean {
		return this.settings.autoApprove || process.env[AUTO_APPROVE_ENV] === "1";
	}

	/** Tells the user something, where a user can be told. */
	private notify(message: string, type: "info" | "warning" | "error" = "info"): void {
		try {
			this.context()?.ui.notify(message, type);
		} catch {
			// The UI belongs to pi.
		}
	}

	/** The publisher of the events of this session; made again when the session changes. */
	private publisher(): EventPublisher {
		if (this.events === undefined || this.eventsFor !== this.sessionIdNow) {
			this.events?.dispose();
			this.eventsFor = this.sessionIdNow;
			this.events = createEventPublisher(this.bus, { sessionId: this.sessionIdNow, now: this.now, timers: this.timers });
		}
		return this.events;
	}

	// ---------- What the session looks like ----------

	limits(): SessionLimits {
		const maxSpawns = this.settings.maxSpawnsPerSession;
		const used = this.session.spawns.used;
		return {
			maxConcurrentAsks: this.session.limit.current(),
			activeAsks: this.session.slots.inUse(),
			maxActiveRuns: this.settings.maxActiveRuns,
			activeRuns: this.active.size,
			maxSpawnsPerRun: this.settings.maxSpawnsPerRun,
			maxSpawnsPerSession: maxSpawns,
			usedSpawns: used,
			remainingSpawns: maxSpawns === 0 ? null : Math.max(0, maxSpawns - used),
		};
	}

	/**
	 * The asks in flight of the runs this engine drives, and of nothing else:
	 * the fleet is the session's. A record read from the disk that says a run goes on may be another
	 * session's, or one whose owner is gone, and nothing here will ever settle its asks; counting
	 * them would tell a consumer of asks that no process runs.
	 */
	fleet(): StatusSnapshot["fleet"] {
		const entries: FleetEntry[] = [];
		let total = 0;
		for (const { record } of this.active.values()) {
			if (record.status !== "running") continue;
			for (const step of record.steps) {
				if (step.kind !== "ask" || !IN_FLIGHT.has(step.state)) continue;
				total++;
				if (entries.length >= FLEET_MAX) continue;
				const agent = this.agentOfStep(record, step);
				const usage = step.usage ?? NO_USAGE;
				entries.push({
					key: agent?.key ?? "",
					agent: step.agent ?? agent?.name ?? "",
					...(agent?.definition === undefined ? {} : { role: agent.definition }),
					...(agent?.model === undefined ? {} : { model: agent.model }),
					...(step.label === "" ? {} : { goal: step.label }),
					...(step.startedAt === undefined ? {} : { startedAt: step.startedAt }),
					tokens: { input: usage.input, output: usage.output, total: usage.input + usage.output },
				});
			}
		}
		return { version: 1, entries, totalActive: total, omitted: total - entries.length };
	}

	status(): StatusSnapshot {
		const runs = this.runs().map(runSummaryOf);
		return {
			version: 1,
			sessionId: this.sessionIdNow,
			runs,
			limits: this.limits(),
			fleet: this.fleet(),
			asyncSnapshot: {
				version: 1,
				runs: [...this.active.values()].map(({ record }) => ({
					id: record.id,
					kind: record.source.kind === "delegate" ? "delegate" : "workflow",
					state: record.status,
				})),
			},
		};
	}

	run(runId: string): RunRecord | undefined {
		const held = this.known.get(runId);
		if (held !== undefined) return held;
		// A run the engine does not know may be one that another process of the project started since.
		this.rescanRuns(true);
		return this.known.get(runId);
	}

	/**
	 * The records of the runs of this session, the newest first. The runs directory is read again
	 * first: a run another process of this session started since is listed as it stands.
	 */
	runs(): RunRecord[] {
		this.rescanRuns(true);
		return [...this.known.values()]
			.filter((record) => record.sessionId === this.sessionIdNow)
			.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || (left.id < right.id ? 1 : -1));
	}

	cost(): CostReport {
		return costReportOf({
			sessionId: this.sessionIdNow,
			parent: { ...this.parentUsage },
			rows: [...this.rows, ...this.appended],
		});
	}

	onChange(listener: (run: RunRecord) => void): () => void {
		this.changes.add(listener);
		return () => {
			this.changes.delete(listener);
		};
	}

	onChild(listener: (child: ChildActivity) => void): () => void {
		this.children.add(listener);
		return () => {
			this.children.delete(listener);
		};
	}

	onUsage(listener: (usage: UsageUpdate) => void): () => void {
		this.usages.add(listener);
		return () => {
			this.usages.delete(listener);
		};
	}

	private directoryOf(record: RunRecord): string {
		return dirname(record.originalPath);
	}

	/**
	 * Writes the record of a run and answers nothing about it, for the driver, which waits only for
	 * the write: the promise resolves when the file was written or could not be. What a failure
	 * does is the engine's, as `writeRecord` says.
	 */
	private persist(record: RunRecord): Promise<void> {
		return this.writeRecord(record).then(nothing);
	}

	/**
	 * Writes the record of a run, one write at a time. The promise resolves to whether the file was
	 * written: whoever waits for it has the run settled and its record either on the disk or known
	 * not to be.
	 *
	 * When the file was not written the run goes on as the engine holds it, the user is told once
	 * in a session, and the run counts as one whose record is not kept until a write of it
	 * succeeds. Whatever answers for such a run then says so, so that nothing pretends the disk
	 * can confirm it.
	 */
	private writeRecord(record: RunRecord): Promise<boolean> {
		const write = this.writes.then(() => writeRun(dirname(this.directoryOf(record)), record));
		this.writes = write.then(
			() => undefined,
			() => undefined,
		);
		return write.then(
			() => {
				this.unkept.delete(record.id);
				return true;
			},
			(error: unknown) => {
				this.noteUnkept(record, messageOf(error));
				return false;
			},
		);
	}

	/** The file of the record of a run on the disk. */
	private recordFile(record: RunRecord): string {
		return runJsonPath(this.directoryOf(record));
	}

	/** Notes that the record of a run could not be written, with what the file system reported, and tells the user once in a session. */
	private noteUnkept(record: RunRecord, error: string): void {
		this.unkept.set(record.id, error);
		if (this.unkeptTold) return;
		this.unkeptTold = true;
		this.notify(
			`pi-subflow could not write the record of run "${record.name}" (${record.id}) at ${this.recordFile(record)}: ${error}. The run goes on as this session holds it, but the file on the disk is older: after a restart the run is offered as interrupted, or as it last stood there. No later failure is told in this session.`,
			"error",
		);
	}

	/**
	 * The record of a run: the one the engine holds while it drives the run, or else the one on the
	 * disk, read again first, since another process may have gone on with it.
	 */
	private async load(runId: string): Promise<RunRecord | undefined> {
		if (this.active.has(runId)) return this.known.get(runId);
		const fresh = this.run(runId);
		if (fresh !== undefined) return fresh;
		if (typeof runId !== "string" || runId === "" || runId === "." || runId === ".." || runId.includes("/")) return undefined;
		const record = await readRun(this.runsDirectory, runId).catch(() => undefined);
		if (record !== undefined) {
			this.known.set(runId, record);
			// A run that just became known is a change of what the screens list, whatever session owns it.
			this.revision++;
		}
		return record;
	}

	/** Whether a record is a run this session owns. A run of another session is as good as unknown. */
	private owned(record: RunRecord | undefined): record is RunRecord {
		return record !== undefined && record.sessionId === this.sessionIdNow;
	}

	/**
	 * Takes what a reading of the runs directory found: every run the engine does not drive is known
	 * from its record, stamped as read. What the engine holds for a run that goes on stays.
	 */
	private async takeListing(listing: RunListing): Promise<void> {
		let added = false;
		for (const run of listing.runs) {
			if (this.active.has(run.id)) continue;
			this.known.set(run.id, run);
			added = true;
		}
		if (added) this.revision++;
		await Promise.all(listing.runs.filter((run) => !this.active.has(run.id)).map((run) => this.noteWritten(run.id)));
	}

	/**
	 * Reads the runs directory again before the runs are listed, so that what another process of
	 * the project started, changed, or removed since is listed as it stands: a
	 * second pi on the same workspace goes on whether this session looks or not. A listing answers
	 * at once, so the disk is read without waiting: the names in the directory, then the time and
	 * the size of each `run.json` of a run this engine does not drive, and the record itself only
	 * when the run is new or one of the two moved. What the engine holds for a run it drives is
	 * ahead of its record and stays. A record that cannot be read is left as it was last read, and
	 * read again when its file changes.
	 *
	 * A listing that follows the last within a second reads nothing, unless it is forced: a frame
	 * of the monitor lists on every frame, the call of a tool or a command once.
	 */
	private rescanRuns(force: boolean): void {
		const now = Date.now();
		if (!force && this.scannedAt !== undefined && now - this.scannedAt < TICK_MS) return;
		this.scannedAt = now;
		let entries: Dirent[];
		try {
			entries = readdirSync(this.runsDirectory, { withFileTypes: true });
		} catch {
			// No directory was ever made for the runs of this project: there is none to list.
			return;
		}
		let changed = false;
		const present = new Set<string>();
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name === MAKING_DIRECTORY) continue;
			const id = entry.name;
			present.add(id);
			// What the engine holds for a run it drives, or whose record it could not write, is ahead of the disk and stays.
			if (this.active.has(id) || this.unkept.has(id)) continue;
			const path = runJsonPath(join(this.runsDirectory, id));
			let stamp: Stamp;
			try {
				const info = statSync(path);
				stamp = { mtimeMs: info.mtimeMs, size: info.size };
			} catch {
				// A directory with no record, half made or going: nothing is read in its place.
				continue;
			}
			const read = this.stamps.get(id);
			if (read !== undefined && read.mtimeMs === stamp.mtimeMs && read.size === stamp.size) continue;
			this.stamps.set(id, stamp);
			const record = readStoredRun(path, id);
			if (record === undefined) continue;
			this.known.set(id, record);
			changed = true;
		}
		for (const id of this.known.keys()) {
			if (present.has(id) || this.active.has(id)) continue;
			// Gone since, by the retention of another process: nothing lists it any more.
			this.known.delete(id);
			this.stamps.delete(id);
			changed = true;
		}
		// What the screens list changed, whatever session owns the run, as when a run first becomes known.
		if (changed) this.revision++;
	}

	/** Notes what `run.json` of a run is now that the engine wrote it, so that a listing reads it again only when it changes afterwards. */
	private async noteWritten(runId: string): Promise<void> {
		try {
			const info = await stat(runJsonPath(join(this.runsDirectory, runId)));
			this.stamps.set(runId, { mtimeMs: info.mtimeMs, size: info.size });
		} catch {
			// A record that is gone has nothing to stamp: a listing reads nothing where it was.
		}
	}

	/**
	 * What a session start does with the usage ledger: the repair pass, and
	 * the pruning. A row that a run record holds and the ledger lacks is written, as one a crash
	 * lost; the rows of a run that the retention deleted go with the run, since the ledger follows
	 * run retention; a line that is not a row and a partial last line are gone. What is left is
	 * what `cost` answers from.
	 *
	 * `listing` is what the runs of the project are, after the retention. Without it, since the
	 * directory could not be read, no row is pruned and none is added: only the file is put right.
	 *
	 * The file is parsed once. A file that stands as it did after the engine last read or repaired
	 * it is planned from the rows the engine kept, so that a session which starts again, as a
	 * reload does, does not parse what it holds already.
	 */
	private async sweepTheLedger(listing: RunListing | undefined): Promise<void> {
		const options: LedgerRepairOptions = listing === undefined ? {} : { keep: this.ledgerKeeps(listing), onlyMissing: true };
		const additions = listing === undefined ? [] : this.rowsOfRecords(listing.runs);
		const before = await this.stampOf(this.ledgerPath);
		const held =
			before !== undefined &&
			this.ledgerStamp !== undefined &&
			before.mtimeMs === this.ledgerStamp.mtimeMs &&
			before.size === this.ledgerStamp.size;
		const read = held ? { rows: this.rows, corrupt: [], partial: false } : await readUsageLedger(this.ledgerPath);
		const plan = planRepair(read, additions, options);
		if (plan.repair.rewritten) await writeLedger(this.ledgerPath, plan.rows);
		this.rows = plan.rows;
		this.ledgerStamp = await this.stampOf(this.ledgerPath);
	}

	/** What a file was, as to its time and its size, or `undefined` when there is no file by that name. */
	private async stampOf(path: string): Promise<Stamp | undefined> {
		try {
			const info = await stat(path);
			return { mtimeMs: info.mtimeMs, size: info.size };
		} catch {
			return undefined;
		}
	}

	/**
	 * Whether a row of the ledger stays. The ledger follows run retention, and retention deletes
	 * the runs of one project: a row of this project whose run is no longer on the disk goes. A row
	 * of another project stays, since its runs are not here to be looked at; so does one of a run
	 * of this project that is there, damaged or not.
	 */
	private ledgerKeeps(listing: RunListing): (row: UsageRow) => boolean {
		const project = projectKey(this.cwdNow);
		const present = new Set([...listing.runs, ...listing.damaged].map((run) => run.id));
		return (row) => projectKey(row.cwd) !== project || present.has(row.runId);
	}

	/**
	 * The rows the records of the runs hold for the asks that settled, as the ledger wrote them
	 * when the asks settled. A run record is the source of truth where it and
	 * a row disagree, so what the record says is what a missing row says.
	 */
	private rowsOfRecords(records: readonly RunRecord[]): UsageRow[] {
		const rows: UsageRow[] = [];
		for (const record of records) {
			for (const step of record.steps) {
				if (step.kind !== "ask" || !isSettledAsk(step.state)) continue;
				const agent = this.agentOfStep(record, step);
				const askId = this.askIdFor(record, step);
				if (agent === undefined || askId === undefined) continue;
				const model = agent.model;
				try {
					rows.push(
						usageRowOf(
							{
								runId: record.id,
								askId,
								agent: step.agent ?? agent.name,
								agentKey: agent.key,
								label: step.label,
								phase: step.phase,
								...(model === undefined ? {} : { model, ...(model.includes("/") ? { provider: model.split("/")[0] } : {}) }),
								usage: step.usage ?? NO_USAGE,
								state: step.state,
								...(agent.sessionFile === undefined ? {} : { sessionFile: agent.sessionFile }),
								cwd: record.cwd,
							},
							{ sessionId: record.sessionId, at: step.endedAt ?? Date.parse(record.endedAt ?? record.createdAt) },
						),
					);
				} catch {
					// A step in a state no ask settles in has no row, and the record is none the worse.
				}
			}
		}
		return rows;
	}

	/**
	 * Why no run can start now, or `undefined` when one can. A run that
	 * goes on holds a place, and so does a call that may start one. A call that asks (`own`) waits
	 * for the runs that go on and for the calls that took a place before it did; they do not wait
	 * for it, since each of them asked when its own turn came and found the places it counts taken
	 * or free. So of two calls of one message the first finds the cap where it is and the second
	 * finds the place of the first, whatever the order the awaits of the two end in.
	 */
	private capReached(own?: Place): string | undefined {
		const runs = this.settings.maxActiveRuns;
		const going = this.active.size + this.placesBefore(own);
		if (going >= runs) {
			return `This session keeps at most ${runs} run(s) going at once and ${going} ${going === 1 ? "is" : "are"} going or starting; wait for one to settle or stop one.`;
		}
		const max = this.settings.maxSpawnsPerSession;
		const used = this.session.spawns.used;
		if (max > 0 && used >= max) {
			return `This session started ${used} child asks, the most that subflow.maxSpawnsPerSession (${max}) allows. Raise the setting to go on.`;
		}
		return undefined;
	}

	/** How many places are held by calls that took one before the call that holds `own` did; every place when no call is named. The places are kept in the order they were taken. */
	private placesBefore(own?: Place): number {
		if (own === undefined) return this.places.size;
		let before = 0;
		for (const place of this.places) {
			if (place === own) break;
			before++;
		}
		return before;
	}

	/**
	 * Takes a place among the active runs for a call that may start one, before the first await of
	 * the call. The place is given back when the run goes on, which holds it from then on, or when
	 * the call ends without a run: refused, cancelled, or failed.
	 */
	private takePlace(): Place {
		const place = Symbol("place") as Place;
		this.places.add(place);
		return place;
	}

	/** Gives a place back. A place given back twice is nobody's either way. */
	private giveBack(place: Place): void {
		this.places.delete(place);
	}

	// ---------- What a session start does with interrupted runs ----------

	/** What an `auto` policy does: every run resumes at once, and one notice follows. */
	private async resumeAll(runs: readonly InterruptedRun[]): Promise<void> {
		if (runs.length === 0) return;
		const done: string[] = [];
		const failed: string[] = [];
		for (const { run } of runs) {
			const result = await this.resumeStored(run);
			if (result.ok) done.push(run.name);
			else failed.push(`${run.name} (${result.message})`);
		}
		const parts = [
			done.length === 0 ? "" : `Resumed ${done.length} interrupted run(s): ${done.join(", ")}.`,
			failed.length === 0 ? "" : `Not resumed: ${failed.join("; ")}.`,
		].filter((part) => part !== "");
		this.notify(parts.join(" "), failed.length === 0 ? "info" : "warning");
	}

	/**
	 * What an `ask` policy does: one dialog lists each run with its name, id, last
	 * phase, age, and spend, and offers Resume all, Select, and Discard all. Where no user can be asked
	 * nothing resumes, and one notice names the `workflow_run resume` calls to make.
	 */
	private async askAbout(runs: readonly InterruptedRun[]): Promise<void> {
		if (runs.length === 0) return;
		const context = this.context();
		if (context === undefined || (context.mode !== "tui" && context.mode !== "rpc")) {
			this.notify(
				`Interrupted and not resumed, since no user can be asked: ${names(runs.map(({ run }) => run))}. Resume each with workflow_run (action "resume"), or stop it.`,
				"warning",
			);
			return;
		}
		const ui = context.ui;
		const title = [
			`${runs.length === 1 ? "An interrupted run" : `${runs.length} interrupted runs`}:`,
			...runs.map((found) => interruptedLine(found, this.now())),
		].join("\n");
		let choice: string | undefined;
		try {
			choice =
				typeof ui.select === "function"
					? await ui.select(title, ["Resume all", "Select", "Discard all"])
					: (await ui.confirm(title, "Resume every run?"))
						? "Resume all"
						: undefined;
		} catch {
			choice = undefined;
		}
		if (choice === "Resume all") {
			await this.resumeAll(runs);
		} else if (choice === "Discard all") {
			const discarded: RunRecord[] = [];
			for (const { run } of runs) {
				const record = await discardRun(this.runsDirectory, run.id, this.now()).catch(() => undefined);
				if (record === undefined) continue;
				Object.assign(run, record);
				discarded.push(run);
			}
			this.notify(
				discarded.length === 0
					? "No interrupted run was discarded."
					: `Discarded ${discarded.length} interrupted run(s): ${names(discarded)}. Their artifacts stay until retention.`,
			);
		} else if (choice === "Select") {
			for (const found of runs) {
				const yes = await ui.confirm(`Resume "${found.run.name}"?`, interruptedLine(found, this.now())).catch(() => false);
				if (yes) await this.resumeStored(found.run);
			}
		}
	}

	/**
	 * Resumes a run that has no driver: a run that was stopped replays its journal against its original
	 * script, with the compiled script it was started with. A run that errored is refused, and so is
	 * one another live process drives.
	 */
	private async resumeStored(record: RunRecord, card = true, place?: Place): Promise<EngineResult<StartedRun>> {
		const id = record.id;
		if (record.status !== "stopped" && record.status !== "running" && record.status !== "paused") {
			return failure("invalid_params", `Run ${id} is ${record.status} and is not resumed; amend it instead.`);
		}
		if (this.active.has(id)) return { ok: true, data: { runId: id, status: record.status } };
		// The owner of the record is another process and is alive: it drives the run, or an unrelated process
		// took its pid. Either way nothing here drives the run, and a second driver would run it twice.
		// The pid of this process is no obstacle: a run that names it was stopped by `session_shutdown`.
		if (record.ownerPid !== process.pid && isPidAlive(record.ownerPid)) {
			return failure(
				"invalid_params",
				`Run ${id} is driven by pid ${record.ownerPid}, another process that is alive (or one that took its pid), and is not resumed here: nothing may drive a run twice. If nothing drives it, stop it here, which discards it.`,
			);
		}
		// The call that asks holds its place already; one that was given none takes it here, before the first await.
		const own = place ?? this.takePlace();
		try {
			const cap = this.capReached(own);
			if (cap !== undefined) return failure("limit_reached", cap);
			const directory = this.directoryOf(record);
			const text = await readText(compiledPath(directory));
			if (text === undefined) return failure("invalid_params", `Run ${id} has no compiled script to replay against.`);
			let script: CompiledScript;
			try {
				script = JSON.parse(text) as CompiledScript;
			} catch {
				return failure("invalid_params", `The compiled script of run ${id} cannot be read.`);
			}
			const journal = await Journal.open(journalPath(directory)).catch(() => undefined);
			if (journal === undefined) return failure("invalid_params", `The journal of run ${id} cannot be opened.`);
			// What the owner of the run lost is still running: it ends before anything of the run goes on again.
			try {
				await this.endLeftoversOf(directory, id, record.name);
			} catch (error) {
				return failure(
					"invalid_params",
					`Run ${id} is not resumed: the commands left in it cannot be read, so what still runs there is unknown. ${messageOf(error)} Remove ${join(directory, COMMANDS_FILE)} to resume the run.`,
				);
			}
			this.known.set(id, record);
			this.drive(record, script, {
				journal,
				replay: true,
				card,
				// The script reads the arguments the run was created with.
				...(record.args === undefined ? {} : { args: record.args }),
			});
			return { ok: true, data: { runId: id, status: record.status } };
		} finally {
			// The run that goes on holds the place now, as one of the active runs.
			this.giveBack(own);
		}
	}

	/**
	 * Ends every command the runs of the project have on record that a lost owner left going: what a crash
	 * cut off, and what a stop could not finish before the process left. A run that
	 * reads as going on with an owner that is alive is driven there, in this process or in another, and
	 * keeps its own. Every run directory is looked at, not only an interrupted run: one outside the
	 * resume window, or of another session, lost its owner the same. A run whose commands cannot be
	 * read is told and passed over: it holds nothing else up.
	 */
	private async endLeftovers(): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await readdir(this.runsDirectory, { withFileTypes: true });
		} catch (error) {
			if (isMissing(error)) return;
			throw error;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name === MAKING_DIRECTORY) continue;
			const directory = join(this.runsDirectory, entry.name);
			if (!(await pathExists(join(directory, COMMANDS_FILE)))) continue;
			const record = await readRun(this.runsDirectory, entry.name).catch(() => undefined);
			if (record !== undefined && this.stillGoes(record) && isPidAlive(record.ownerPid)) continue;
			try {
				await this.endLeftoversOf(directory, entry.name, record?.name);
			} catch (error) {
				this.notify(`pi-subflow could not end the commands left in run ${entry.name}: ${messageOf(error)}`, "warning");
			}
		}
	}

	/**
	 * Ends the commands on record in the directory of a run that still run, and tells the user of each.
	 * `id` names the run in what the user is told, with its `name` when it has one.
	 *
	 * @throws What `endLeftoverCommands` reports when the record of the commands cannot be read.
	 */
	private async endLeftoversOf(directory: string, id: string, name?: string): Promise<void> {
		const ended = await endLeftoverCommands(directory);
		if (ended.length === 0) return;
		const shown = ended
			.slice(0, 3)
			.map((command) => command.command)
			.join("; ");
		this.notify(
			`Ended ${ended.length} command(s) that a lost owner left running in run ${name === undefined ? id : `"${name}" (${id})`}: ${shown}${
				ended.length > 3 ? "; and more" : ""
			}.`,
			"warning",
		);
	}

	// ---------- Starting a run ----------

	/**
	 * Starts a run once the user approved it. The signal of the call is read at every step that can
	 * wait: a call that was aborted asks nothing more, and a run that was not started
	 * by the time the signal fires is never started.
	 */
	async createWorkflow(input: CreateWorkflowInput, options: EngineCallOptions = {}): Promise<EngineResult<StartedRun>> {
		if (!isRecord(input))
			return failure("invalid_params", "The call is an object with a name and a script, a path, or a saved workflow.");
		// Taken before the first await, so that a second call of the same message finds no place left.
		const place = this.takePlace();
		try {
			const { signal } = options;
			if (gone(signal)) return cancelled(`the run ${JSON.stringify(input.name)}`);
			const ready = await this.prepare(input, {}, place);
			if (!ready.ok) return ready;
			const what = `the run "${ready.data.record.name}"`;
			// The call may have been aborted while the script compiled: nobody waits for its question any more.
			if (gone(signal)) return cancelled(what);
			const decision = await this.approve(ready.data.plan, what, ready.data.definitions, signal);
			if (decision.approval !== "approved") return this.notApproved(decision.approval, what, signal);
			this.applyOverrides(ready.data, decision);
			return await this.launch(ready.data, true, signal, place);
		} finally {
			this.giveBack(place);
		}
	}

	/**
	 * Resolves, compiles, and checks a script, and makes the record and the plan of the run it would
	 * start. Nothing is written. `place` is the place the call holds for the run.
	 */
	private async prepare(
		input: CreateWorkflowInput,
		extra: { name?: string; limits?: Limits },
		place?: Place,
	): Promise<EngineResult<Prepared>> {
		const { compileScript } = await loadCompiler();
		const name = textOf(input.name)?.trim() ?? "";
		if (name === "" || name.length > NAME_MAX)
			return failure("invalid_params", `The name of a run is a text of at most ${NAME_MAX} characters.`);
		const cap = this.capReached(place);
		if (cap !== undefined) return failure("limit_reached", cap);
		const options = this.readRunOptions(input.options);
		if (!options.ok) return failure("invalid_params", options.message);
		const limits = this.readLimits(extra.limits ?? input.limits);
		if (!limits.ok) return failure("invalid_params", limits.message);
		const id = nextRunId();
		const resolved = await this.resolveOrigin(input.origin, { id, name });
		if (!resolved.ok) return resolved;
		const { text, path } = resolved.data;
		const compiled = await compileScript({ text, path }, "run");
		if (!compiled.ok) {
			return failure(
				"diagnostics",
				`The script does not typecheck: ${compiled.diagnostics.length} problem(s).`,
				compiled.diagnostics,
			);
		}
		const args = checkArgs(compiled.metadata ?? resolved.data.metadata, resolved.data.args);
		if (!args.ok) return failure("invalid_params", "The arguments do not match what the script declares.", args.problems);
		const missing = this.missingDefinition(compiled.script);
		if (missing !== undefined) return failure("AgentDefinitionNotFound", missing);
		// The arguments go into the record: a run that is resumed or replayed reads them from there.
		const argsOf = resolved.data.args === undefined ? {} : { args: args.data };
		const record = this.newRecord({
			id,
			name,
			scriptPath: path,
			source: resolved.data.source,
			options: options.data,
			limits: limits.data,
			script: compiled.script,
			...argsOf,
		});
		const source = { text, path };
		return {
			ok: true,
			data: {
				record,
				script: compiled.script,
				source,
				plan: this.planOf(record, compiled.script, source),
				definitions: compiled.script.agentRefs.map((ref) => ref.name),
				...(resolved.data.draft === undefined ? {} : { draft: resolved.data.draft }),
				...(record.args === undefined ? {} : { args: record.args }),
			},
		};
	}

	/** Where the script of a run comes from, as text and as the file its diagnostics name. */
	private async resolveOrigin(origin: ScriptOrigin, at: { id: string; name: string }): Promise<EngineResult<Resolved>> {
		if (origin === null || typeof origin !== "object")
			return failure("invalid_params", "Exactly one of script, path, or saved says where the script comes from.");
		if (origin.kind === "script") {
			if (typeof origin.text !== "string" || origin.text.trim() === "")
				return failure("invalid_params", '"script" is the text of the workflow.');
			const path = draftPath(this.draftsDirectory, at.name, at.id);
			return {
				ok: true,
				data: {
					text: origin.text,
					path,
					source: { kind: "script" },
					draft: { name: at.name, id: at.id, path, text: origin.text },
				},
			};
		}
		if (origin.kind === "path") {
			const given = textOf(origin.path);
			if (given === undefined) return failure("invalid_params", '"path" is a script file.');
			const path = resolve(this.cwdNow, given);
			const info = await stat(path).catch(() => undefined);
			if (info === undefined || !info.isFile()) return failure("invalid_params", `There is no script file at ${path}.`);
			const text = await readText(path);
			if (text === undefined) return failure("invalid_params", `The script file at ${path} cannot be read.`);
			return {
				ok: true,
				data: { text, path, source: { kind: "path" }, ...(origin.args === undefined ? {} : { args: origin.args }) },
			};
		}
		if (origin.kind === "saved") {
			const given = textOf(origin.name);
			if (given === undefined) return failure("invalid_params", '"saved" is the name of a saved workflow.');
			let entry: Awaited<ReturnType<typeof findSavedWorkflow>>;
			try {
				entry = await findSavedWorkflow(this.cwdNow, this.agentDir, given);
			} catch (error) {
				return failure("invalid_params", messageOf(error));
			}
			if (entry === undefined) return failure("invalid_params", `No saved workflow is named ${JSON.stringify(given)}.`);
			if (isDamagedSavedWorkflow(entry)) return failure("invalid_params", `${entry.path} cannot be used: ${entry.reason}`);
			const text = await readText(entry.path);
			if (text === undefined) return failure("invalid_params", `The saved workflow at ${entry.path} cannot be read.`);
			const metadata = {
				name: entry.name,
				description: entry.description,
				...(entry.args === undefined ? {} : { args: entry.args }),
			};
			return {
				ok: true,
				data: {
					text,
					path: entry.path,
					source: { kind: "saved", name: entry.name },
					...(origin.args === undefined ? {} : { args: origin.args }),
					metadata,
				},
			};
		}
		return failure("invalid_params", "Exactly one of script, path, or saved says where the script comes from.");
	}

	/** The options of a run as the record holds them, from what a call gives. */
	private readRunOptions(given: unknown, previous?: RunRecord["options"]): Checked<RunRecord["options"]> {
		const raw = given === undefined ? {} : given;
		if (!isRecord(raw)) return { ok: false, message: "The options of a run are an object." };
		const unknown = Object.keys(raw).filter((field) => !OPTION_FIELDS.has(field));
		if (unknown.length > 0) return { ok: false, message: `These are not options of a run: ${unknown.join(", ")}.` };
		const max = raw.maxConcurrency ?? previous?.maxConcurrency;
		if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1)) {
			return {
				ok: false,
				message: `max_concurrency is a whole number of at least 1; ${JSON.stringify(raw.maxConcurrency)} was given.`,
			};
		}
		if (raw.mcp !== undefined && typeof raw.mcp !== "boolean") return { ok: false, message: "mcp is true or false." };
		const named = raw.subagentModel;
		if (named !== undefined && named !== null && typeof named !== "string") {
			return {
				ok: false,
				message: "subagent_model is a model id, such as provider/model, or null for the model of the session.",
			};
		}
		const override = raw.modelOverride ?? previous?.modelOverride;
		if (override !== undefined && typeof override !== "string") {
			return {
				ok: false,
				message: "model_override is the model id the user chose for every subagent, such as provider/model.",
			};
		}
		if (typeof override === "string" && override.trim() === "") {
			return {
				ok: false,
				message: "model_override is the model id the user chose for every subagent, such as provider/model; it is not blank.",
			};
		}
		const thinking = raw.thinkingOverride ?? previous?.thinkingOverride;
		if (thinking !== undefined && !THINKING_LEVELS.includes(thinking as string)) {
			return {
				ok: false,
				message: `thinking_override is the thinking level the user chose for every subagent: one of ${THINKING_LEVELS.join(", ")}.`,
			};
		}
		const model = named === undefined && previous !== undefined ? previous.subagentModel : this.resolveModel(named);
		return {
			ok: true,
			data: {
				maxConcurrency: Math.min(
					(max as number | undefined) ?? this.settings.maxConcurrentSubagentsPerRun,
					this.settings.maxConcurrentSubagentsPerSession,
				),
				...(model === undefined ? {} : { subagentModel: model }),
				...(override === undefined ? {} : { modelOverride: override }),
				...(thinking === undefined ? {} : { thinkingOverride: thinking as string }),
				mcp: (raw.mcp as boolean | undefined) ?? previous?.mcp ?? false,
			},
		};
	}

	/** The limits of a run, from what a call gives: `0` and an omitted limit both mean no limit. */
	private readLimits(given: unknown): Checked<Limits> {
		const limits: Limits = {};
		if (given === undefined) return { ok: true, data: limits };
		if (!isRecord(given)) return { ok: false, message: "The limits of a run are an object." };
		const unknown = Object.keys(given).filter((field) => !LIMIT_FIELDS.has(field));
		if (unknown.length > 0) return { ok: false, message: `These are not limits of a run: ${unknown.join(", ")}.` };
		for (const field of LIMIT_FIELDS) {
			const value = given[field];
			if (value === undefined) continue;
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
				return {
					ok: false,
					message: `${field} is a number from 0, where 0 means no limit; ${JSON.stringify(value)} was given.`,
				};
			}
			Object.assign(limits, { [field]: value });
		}
		return { ok: true, data: limits };
	}

	/**
	 * The model the subagents of a run use: the one the call names, the default of the settings, or the
	 * model of the session. `null` returns to the model of the session, past the default of the settings.
	 */
	private resolveModel(named: unknown): string | undefined {
		if (typeof named === "string" && named !== "") return named;
		if (named === null) return this.session.model;
		return this.settings.subagentModel || this.session.model || undefined;
	}

	/** The message of `AgentDefinitionNotFound` for the first agent the script names that has no definition. */
	private missingDefinition(script: CompiledScript): string | undefined {
		for (const ref of script.agentRefs) {
			if (this.findDefinition(ref.name) === undefined) {
				return agentDefinitionNotFoundMessage({
					name: ref.name,
					cwd: this.cwdNow,
					trusted: this.trustedNow,
					agentDir: this.agentDir,
				});
			}
		}
		return undefined;
	}

	/**
	 * The agent definitions the references of a script read, each with where it was read from, for the
	 * confirmation dialog. A name whose definition is gone is left out: the run fails on it.
	 */
	private readDefinitions(script: CompiledScript): PlanDefinition[] {
		const definitions: PlanDefinition[] = [];
		for (const ref of script.agentRefs) {
			const found = this.findDefinition(ref.name);
			if (found !== undefined) {
				definitions.push({
					name: found.name,
					scope: found.scope,
					...(found.model === undefined ? {} : { model: found.model }),
					...(found.thinking === undefined ? {} : { thinking: found.thinking }),
				});
			}
		}
		return definitions;
	}

	/** What a run about to start will do, as the confirmation dialog shows it: the plan, with the definitions its script reads and the thinking level of the session, clamped to the model the run follows. */
	private planOf(record: RunRecord, script: CompiledScript, source: ScriptSource): PlanView {
		const context = this.context();
		const plan = planView(record, {
			script,
			source,
			settings: this.settings,
			definitions: this.readDefinitions(script),
			...(context?.thinking === undefined ? {} : { thinking: context.thinking }),
		});
		return this.withEffectiveThinking(plan);
	}

	/**
	 * The plan with the level its subagents use clamped to the model the run follows, as pi clamps it where the
	 * subagents run: what the plan says is what they do. A level the user chose is kept as they chose it in
	 * `thinkingOverride`, so that a model picked later that supports it runs at it; `thinking` says the level
	 * in effect.
	 */
	private withEffectiveThinking(plan: PlanView): PlanView {
		const decide = this.context()?.thinkingLevels;
		const model = effectiveModel(plan) === "" ? (this.context()?.model ?? "") : effectiveModel(plan);
		const wanted = plan.thinkingOverride ?? plan.thinking;
		if (wanted === "") return plan;
		// A model the registry does not know keeps the level it is given, as pi does for a model it cannot look up.
		const clamped = decide === undefined || model === "" ? wanted : decide.clamp(model, wanted);
		return clamped === plan.thinking ? plan : { ...plan, thinking: clamped };
	}

	/** The record of a new run, before its directory is made: `createRun` sets the three paths of its files. */
	private newRecord(input: {
		id: string;
		name: string;
		scriptPath: string;
		source: RunRecord["source"];
		options: RunRecord["options"];
		limits: Limits;
		script: CompiledScript;
		/** What the script reads as `args`; left out when the run is given none. */
		args?: Record<string, unknown>;
		/** The holes a run takes over from the one it replaces: those it filled, which are answered again from their fills. */
		holes?: HoleRecord[];
		importedFrom?: string;
		resumedFrom?: string;
		agents?: AgentRecord[];
	}): RunRecord {
		const phases: PhaseNode[] = input.script.phases.map((phase) => ({
			index: phase.index,
			name: phase.name,
			successors: [...phase.successors],
			asks: phase.asks,
			commands: phase.commands,
			loop: phase.loop,
		}));
		return {
			version: 1,
			id: input.id,
			name: input.name,
			status: "running",
			createdAt: new Date(this.now()).toISOString(),
			cwd: this.cwdNow,
			sessionId: this.sessionIdNow,
			ownerPid: process.pid,
			scriptPath: input.scriptPath,
			originalPath: "",
			effectivePath: "",
			scriptHash: input.script.scriptHash,
			source: input.source,
			...(input.importedFrom === undefined ? {} : { importedFrom: input.importedFrom }),
			...(input.resumedFrom === undefined ? {} : { resumedFrom: input.resumedFrom }),
			options: { ...input.options },
			limits: { ...input.limits },
			...(input.args === undefined ? {} : { args: { ...input.args } }),
			worktreeAgents: [],
			spawns: 0,
			pausedMs: 0,
			phases,
			phaseStates: phases.map((_, index) => ({ index, state: "pending", entered: 0 })),
			steps: [],
			agents: input.agents ?? [],
			logs: [],
			reports: [],
			artifacts: [],
			holes: (input.holes ?? []).map((hole) => ({ ...hole, reaches: 0 })),
			questions: [],
			usage: { ...NO_USAGE },
			notified: [],
		};
	}

	/**
	 * Makes the directory of a run, takes what it imports from its predecessor, and starts its driver.
	 * `toolRow` says whether a tool call starts the run, whose row records the start; then there is
	 * no `started` card.
	 *
	 * A run is started only for a call that still waits for it: when the signal fired before the
	 * driver starts, the run is unmade again and the call answers that it was cancelled.
	 */
	private async launch(
		ready: Prepared,
		toolRow: boolean,
		signal?: AbortSignal,
		place?: Place,
	): Promise<EngineResult<StartedRun>> {
		const { record } = ready;
		if (gone(signal)) return cancelled(`the run "${record.name}"`);
		const cap = this.capReached(place);
		if (cap !== undefined) return failure("limit_reached", cap);
		if (ready.draft !== undefined) {
			try {
				await writeDraft(this.draftsDirectory, ready.draft.name, ready.draft.id, ready.draft.text);
			} catch (error) {
				return failure("invalid_params", `The draft of the script could not be written: ${messageOf(error)}`);
			}
		}
		const directory = runDirPath(this.runsDirectory, record.id);
		// Nobody reads the draft of a run that never was, so every path that unmakes the run takes it too.
		const unmake = async (): Promise<void> => {
			await removeDir(directory).catch(nothing);
			if (ready.draft !== undefined) await rm(ready.draft.path).catch(nothing);
		};
		try {
			await createRun(this.runsDirectory, record, {
				original: ready.source.text,
				...(ready.effective === undefined ? {} : { effective: ready.effective }),
				compiled: ready.script,
			});
			await this.importFrom(record, ready.imported, directory);
		} catch (error) {
			await unmake();
			return failure("invalid_params", `The run could not be made: ${messageOf(error)}`);
		}
		const journal = await Journal.open(journalPath(directory)).catch(() => undefined);
		if (journal === undefined) {
			await unmake();
			return failure("invalid_params", "The journal of the run could not be opened.");
		}
		if (gone(signal)) {
			// Nothing ran in the directory.
			await unmake();
			return cancelled(`the run "${record.name}"`);
		}
		this.drive(record, ready.script, {
			journal,
			// A run a tool call starts has its tool row for a record; the `started` card is for every other.
			card: !toolRow,
			replay: false,
			...(ready.cache === undefined ? {} : { cache: ready.cache }),
			...(ready.args === undefined ? {} : { args: ready.args }),
		});
		// The run that goes on holds the place now, as one of the active runs: given back in the same
		// breath, so that a call which asks about the cap a moment later counts the run once.
		if (place !== undefined) this.giveBack(place);
		return {
			ok: true,
			data: {
				runId: record.id,
				status: record.status,
				...(ready.draft === undefined ? {} : { draftPath: ready.draft.path }),
				plan: ready.plan,
			},
		};
	}

	/** Copies what an amended run continues: the conversations of its predecessor, the fills of its holes when it keeps the script, and the worktrees of its subagents. */
	private async importFrom(record: RunRecord, imported: Imported | undefined, directory: string): Promise<void> {
		if (imported === undefined) return;
		await this.copySessions(join(imported.directory, "sessions"), join(directory, "sessions"), imported.keys);
		// The holes the predecessor filled are answered again from their fills, and are not asked again.
		const fills = join(imported.directory, "fills");
		if (imported.fills === true && (await pathExists(fills))) await copyDir(fills, join(directory, "fills"));
		for (const agent of record.agents) {
			const before = imported.agents.find((candidate) => candidate.key === agent.key)?.worktree;
			if (before === undefined) continue;
			agent.worktree = await recreateWorktree({
				workspace: record.cwd,
				runDir: directory,
				runId: record.id,
				agentKey: agent.key,
				patchPath: join(imported.directory, before.patchPath),
			});
			if (!record.worktreeAgents.includes(agent.key)) record.worktreeAgents.push(agent.key);
		}
	}

	/** Copies the session files of a run into a new one: every one, or those of the agents named. */
	private async copySessions(from: string, to: string, keys: readonly string[] | undefined): Promise<void> {
		if (!(await pathExists(from))) return;
		await mkdir(to, { recursive: true });
		if (keys === undefined) {
			await copyDir(from, to);
			return;
		}
		for (const name of await readdir(from)) {
			// The fork session of an agent is a session of the agent: a resume that continues the
			// agent in the fork context has to carry it, or the successor forks once more instead of
			// continuing the conversation the predecessor left.
			if (!keys.some((key) => name.endsWith(`_${key}.jsonl`) || name.endsWith(`_${key}.fork.jsonl`))) continue;
			await copyFile(join(from, name), join(to, name));
		}
	}

	/**
	 * Starts the driver of a run and connects it to everything the session does for a run: the record is
	 * written on every change batch, each ask that settles gets its ledger row and its usage event, a
	 * silent subagent gets its notice, and the notices, the cards, and the events go out at their moments.
	 * The `started` card goes out unless a tool row records the start (`options.card`).
	 */
	private drive(record: RunRecord, script: CompiledScript, options: DriveOptions): LiveRun {
		const end = deferred<void>();
		const entry: LiveRun = {
			record,
			first: script,
			script,
			driver: new RunDriver({
				run: record,
				script,
				cwd: record.cwd,
				sessionId: record.sessionId,
				runDir: this.directoryOf(record),
				runner: this.runner,
				journal: options.journal,
				replay: options.replay,
				...(options.cache === undefined ? {} : { cache: options.cache }),
				...(options.args === undefined ? {} : { args: options.args }),
				now: this.now,
				timers: this.timers,
				persist: (run) => this.persist(run),
				settings: this.settings,
				session: this.session,
				definitions: this.definitions,
				onAskSettled: (ask) => this.askSettled(entry, ask),
				onStall: (stall) => this.stalled(entry, stall),
			}),
			done: new Promise<RunOutcome>(() => undefined),
			settled: end.promise,
			off: () => undefined,
			told: new Set(),
			last: new Map(),
			splices: [],
			holes: new Map(),
			filling: Promise.resolve(),
		};
		for (const info of script.holes) entry.holes.set(info.id, { info, depth: 0 });
		this.active.set(record.id, entry);
		this.known.set(record.id, record);
		entry.off = entry.driver.onChange(() => this.changed(entry));
		entry.done = entry.driver.start();
		void entry.done
			.then((outcome) => this.settled(entry, outcome))
			.then(
				() => end.resolve(),
				() => end.resolve(),
			);
		this.revision++;
		this.publisher().run(record);
		this.publisher().jobsChanged();
		if (options.card) this.card(startedCard(record));
		this.startTicking();
		this.syncPanel();
		this.askRender();
		return entry;
	}

	/** What one change batch of a run does: the events, the notices and cards of what is new, and whoever waits. */
	private changed(entry: LiveRun): void {
		const record = entry.record;
		const publisher = this.publisher();
		this.revision++;
		// A run that settled is told once by `settled`, with every ask it held: the event of the run and the rows.
		if (isSettled(record.status)) {
			this.tellScreens();
			return;
		}
		publisher.run(record);
		for (const step of record.steps) {
			if (step.kind !== "ask" || entry.told.has(step.id)) continue;
			const usage = step.usage ?? NO_USAGE;
			const seen: Seen = { state: step.state, activity: step.activity, usage: { ...usage } };
			const before = entry.last.get(step.id);
			if (
				before !== undefined &&
				before.state === seen.state &&
				before.activity === seen.activity &&
				sameUsage(before.usage, usage)
			) {
				continue;
			}
			entry.last.set(step.id, seen);
			const askId = this.askIdFor(record, step);
			const identity = this.identityOf(record, step);
			if (askId === undefined || identity === undefined) continue;
			if (before === undefined || before.state !== seen.state || before.activity !== seen.activity) {
				this.tell({
					runId: record.id,
					askId,
					...identity,
					phase: step.phase,
					state: step.state,
					usage: { ...usage },
					...(step.activity === undefined ? {} : { activity: step.activity }),
				});
			}
			if (before !== undefined && !sameUsage(before.usage, usage)) {
				this.tell({
					runId: record.id,
					askId,
					...identity,
					phase: step.phase,
					state: step.state,
					usage: { ...usage },
					billed: true,
				});
			}
		}
		for (const question of record.questions) {
			if (!isPending(question)) continue;
			this.waiting("question", record, { question }, questionCard(record, question));
		}
		for (const hole of record.holes) {
			if (hole.status !== "waiting") continue;
			this.waiting("hole", record, { hole }, holeCard(record, hole));
		}
		this.release(record);
		for (const listener of this.changes) safe(listener, record);
		this.askRender();
	}

	/** Tells the state or the activity of an ask, or its usage, on the bus and to every listener. */
	private tell(event: ChildActivity | UsageUpdate): void {
		if (this.disposed) return;
		const publisher = this.publisher();
		if ("billed" in event) {
			publisher.usage(event);
			for (const listener of this.usages) safe(listener, event);
		} else {
			publisher.child(event);
			for (const listener of this.children) safe(listener, event);
		}
	}

	/** The agent key, the name, and the model of the subagent of an ask step, as an event names them. */
	private identityOf(
		record: RunRecord,
		step: StepRecord,
	): { agentKey: string; agent: string; model?: string; provider?: string } | undefined {
		const agent = this.agentOfStep(record, step);
		if (agent === undefined) return undefined;
		const model = agent.model;
		return {
			agentKey: agent.key,
			agent: agent.name,
			...(model === undefined ? {} : { model, ...(model.includes("/") ? { provider: model.split("/")[0] } : {}) }),
		};
	}

	/** The subagent of an ask step, which the record names by its display name. */
	private agentOfStep(record: RunRecord, step: StepRecord): AgentRecord | undefined {
		return record.agents.find((candidate) => candidate.name === step.agent);
	}

	/**
	 * The id of an ask from its step. The driver numbers the asks of a subagent from zero in the order
	 * the script makes them, and the record holds the steps in that order.
	 */
	private askIdFor(record: RunRecord, step: StepRecord): string | undefined {
		const agent = this.agentOfStep(record, step);
		if (agent === undefined) return undefined;
		let ordinal = 0;
		for (const other of record.steps) {
			if (other === step) return askIdOf(agent.key, ordinal);
			if (other.kind === "ask" && other.agent === step.agent) ordinal++;
		}
		return undefined;
	}

	/** The step of the ask an id names, or `undefined` when the run has no such ask. */
	private askStep(record: RunRecord, askId: string): StepRecord | undefined {
		const match = /^ask-(.+)-(\d+)$/.exec(askId);
		const agent = match === null ? undefined : record.agents.find((candidate) => candidate.key === match[1]);
		if (agent === undefined || match === null) return undefined;
		return record.steps.filter((step) => step.kind === "ask" && step.agent === agent.name)[Number(match[2])];
	}

	/** What the driver reports for every ask that settles: its last state and its usage go out at once, and its row is written. */
	private askSettled(entry: LiveRun, ask: SettledAsk): void {
		this.reportStep(entry, ask);
	}

	/**
	 * What an ask that settled does: its last state goes out before the
	 * usage that ends it, and one row is written to the ledger, also for an ask that failed or was cancelled.
	 */
	private reportStep(entry: LiveRun, ask: SettledAsk): void {
		const record = entry.record;
		const step = this.askStep(record, ask.askId);
		if (step !== undefined) entry.told.add(step.id);
		const named = {
			runId: record.id,
			askId: ask.askId,
			agentKey: ask.agentKey,
			agent: ask.agent,
			phase: ask.phase,
			...(ask.model === undefined ? {} : { model: ask.model }),
			...(ask.provider === undefined ? {} : { provider: ask.provider }),
			usage: { ...ask.usage },
		};
		this.tell({ ...named, state: ask.state, ...(step?.activity === undefined ? {} : { activity: step.activity }) });
		this.tell({ ...named, state: ask.state, billed: ask.state !== "replayed" && ask.state !== "cached" });
		try {
			// The `SettledAsk` of the driver has no label; the step of the ask has it.
			const row = usageRowOf({ ...ask, label: step?.label ?? "" }, { sessionId: record.sessionId, at: this.now() });
			this.appended.push(row);
			this.ledger = this.ledger
				.then(() => appendUsageRow(this.ledgerPath, row))
				.catch((error: unknown) => {
					// The chain stays resolved, so every row after the failed one is still appended. The
					// first failure is told to the user: the ledger is the durable accounting projection,
					// `cost` reads the row that was not written, and a row it loses in silence would never be
					// put right by the repair pass of a session start.
					if (!this.ledgerFailureTold) {
						this.ledgerFailureTold = true;
						const head = `pi-subflow could not append to its usage ledger at ${this.ledgerPath}: ${messageOf(error)}.`;
						this.notify(
							`${head} The usage of the asks of this session is missing from the ledger until this is fixed.`,
							"warning",
						);
					}
				});
		} catch {
			// An ask that is not settled has no row.
		}
	}

	/** A subagent that reported nothing for `stallMinutes`: one notice per ask. */
	private stalled(entry: LiveRun, stall: StallNotice): void {
		this.send("stalled", entry.record, {
			stalled: {
				agent: stall.agent,
				stepId: this.askStep(entry.record, stall.askId)?.id ?? 0,
				silentMs: stall.silentMs,
				...(stall.activity === undefined ? {} : { activity: stall.activity }),
			},
		});
	}

	/**
	 * What the settle of a run does: its notice and its card go out, the record with the key of the
	 * notice is written, and only then is whoever waits answered, so that a caller reads a run that is
	 * whole. The panel follows. A tool call that waits for this settle (`workflow_run wait`, a
	 * blocking delegation) gets everything in its result: then no notice goes out, which would only
	 * wake the main agent to say that it has reported, and no card, which its tool row repeats. A
	 * waiter that timed out or was aborted is gone from the run and is none.
	 */
	private async settled(entry: LiveRun, outcome: RunOutcome): Promise<void> {
		const record = entry.record;
		entry.off();
		this.active.delete(record.id);
		this.forgetViews(record.id);
		this.revision++;
		const awaited = (this.waiters.get(record.id)?.size ?? 0) > 0;
		// A record that could not be written is not pretended kept: the notice says so, and whoever waits is answered so.
		const unkept = this.unkept.get(record.id);
		const written: Promise<boolean> =
			this.closing || awaited
				? Promise.resolve(true)
				: this.send(
						outcome.status,
						record,
						unkept === undefined ? {} : { unkept: { path: this.recordFile(record), error: unkept } },
					);
		if (!this.closing && !awaited) this.card(settledCard(record));
		if (!this.disposed) {
			this.publisher().run(record);
			this.publisher().jobsChanged();
		}
		const [recorded] = await Promise.all([written, this.ledger]);
		// From here on a listing reads the record of the run from the disk: it notes what the engine just wrote.
		if (recorded) void this.noteWritten(record.id);
		this.answerWaiters(record);
		for (const listener of this.changes) safe(listener, record);
		this.syncPanel();
		this.askRender();
	}

	/**
	 * Drops what a settled run keeps no longer: its monitor snapshot and the transcript pins of its
	 * agents (one entry per agent, keyed by the run id and the agent key). A run that is merely
	 * paused is not settled, so what it holds stays. The first view of a settled run re-resolves
	 * what it needs on its own.
	 */
	private forgetViews(runId: string): void {
		this.monitorSnapshots.delete(runId);
		for (const at of this.sessionFiles.keys()) {
			if (at.startsWith(`${runId}\n`)) this.sessionFiles.delete(at);
		}
	}

	/**
	 * Takes that pi begins a compaction: no notice starts a turn while one runs, since pi is busy
	 * summarizing and a manual `/compact` has just aborted the main turn. A manual one also means the
	 * turn that carried the announcement of a waiting question or hole may have gone with it, so that
	 * announcement is remembered to be said again when the compaction ends.
	 */
	beginCompaction(reason: string): void {
		this.compactions += 1;
		if (reason !== "manual" || this.closing || this.disposed) return;
		for (const live of this.active.values()) {
			const record = live.record;
			if (record.status !== "running") continue;
			for (const question of record.questions) {
				if (isPending(question)) this.rememberAnnouncement(record, "question", { question });
			}
			for (const hole of record.holes) {
				if (hole.status === "waiting") this.rememberAnnouncement(record, "hole", { hole });
			}
		}
	}

	/**
	 * Takes that a compaction ended, whichever way: what waited while it ran goes out, and what a manual
	 * one may have stranded is said again. An automatic one strands nothing, since it aborts no turn.
	 */
	endCompaction(): void {
		if (this.compactions > 0) this.compactions -= 1;
		if (this.compactions > 0) return;
		this.repeatAnnouncements(this.flushHeldNotices());
	}

	/** Remembers the announcement of a waiting question or hole, when it went out before a manual compaction began. */
	private rememberAnnouncement(record: RunRecord, kind: "question" | "hole", extra: NoticeExtra): void {
		const notice = this.noticeOf(kind, record, extra);
		if (notice === undefined || !record.notified.includes(notice.key)) return;
		this.repeats.set(`${record.id}\n${notice.key}`, { record, notice });
	}

	/**
	 * Sends a notice to the model once: `run.notified` keeps the keys that went out. The promise resolves when the record with the key is written.
	 */
	private send(kind: NoticeKind, record: RunRecord, extra: NoticeExtra = {}): Promise<boolean> {
		return this.deliver(this.claimed(kind, record, extra), record);
	}

	/**
	 * The notice of an event of a run that did not go out yet, with its key written into `run.notified`,
	 * or `undefined` when it went out already, when the engine sends nothing, or when there is no such
	 * notice: a notice is never sent twice.
	 */
	private claimed(kind: NoticeKind, record: RunRecord, extra: NoticeExtra): Notice | undefined {
		if (this.closing || this.disposed) return undefined;
		const notice = this.noticeOf(kind, record, extra);
		if (notice === undefined || record.notified.includes(notice.key)) return undefined;
		record.notified.push(notice.key);
		return notice;
	}

	/** The notice of one event of a run, or `undefined` when none can be made of it. */
	private noticeOf(kind: NoticeKind, record: RunRecord, extra: NoticeExtra): Notice | undefined {
		try {
			return buildNotice(kind, record, extra);
		} catch {
			return undefined;
		}
	}

	/**
	 * Hands a notice to the model, nothing when there is none. The promise resolves to whether the
	 * record with the key of the notice was written; nothing is written, and so nothing fails,
	 * when there is no notice.
	 */
	private deliver(notice: Notice | undefined, record: RunRecord): Promise<boolean> {
		if (notice === undefined) return Promise.resolve(true);
		const written = this.writeRecord(record);
		if (this.compactions === 0) this.hand(notice);
		else this.heldNotices.push(notice);
		return written;
	}

	/** Hands one notice to pi, which starts a turn for it; one pi cannot take is not sent twice. */
	private hand(notice: Notice): void {
		try {
			sendNotice(this.pi, notice, noticeDelivery(notice));
		} catch {
			// The transcript belongs to pi.
		}
	}

	/**
	 * Sends the notices that waited while the session compacted, leaving out the ones no longer news,
	 * and answers the keys of the ones it sent: a reminder of the same question would be one too many.
	 */
	private flushHeldNotices(): ReadonlySet<string> {
		const held = this.heldNotices.splice(0);
		const sent = new Set<string>();
		if (this.closing || this.disposed) return sent;
		for (const notice of held) {
			if (this.outdated(notice)) continue;
			this.hand(notice);
			sent.add(notice.key);
		}
		return sent;
	}

	/**
	 * Whether a notice that waited while the session compacted is news no more: the question it names
	 * was answered, the hole was filled, or the run it names settled or was paused meanwhile.
	 */
	private outdated(notice: Notice): boolean {
		const record = this.known.get(notice.details.runId);
		if (record === undefined) return false;
		if (notice.kind === "stalled") return record.status !== "running" && record.status !== "paused";
		if (notice.kind !== "question" && notice.kind !== "hole") return false;
		if (record.status !== "running") return true;
		if (notice.kind === "question") {
			return !record.questions.some((question) => question.id === notice.details.questionId && isPending(question));
		}
		return !record.holes.some((hole) => hole.id === notice.details.holeId && hole.status === "waiting");
	}

	/**
	 * Says again the announcements a manual compaction may have stranded, for every question and hole
	 * that still waits, leaving out the ones that just went out from the held notices. The reminder gets
	 * a key of its own, kept in the record as any notice key is, so a resumed run does not say it twice.
	 */
	private repeatAnnouncements(sent: ReadonlySet<string>): void {
		const repeats = [...this.repeats.values()];
		this.repeats.clear();
		if (this.closing || this.disposed) return;
		for (const { record, notice } of repeats) {
			if (sent.has(notice.key) || this.outdated(notice)) continue;
			const again = remindNotice(notice, record.notified);
			record.notified.push(again.key);
			void this.writeRecord(record);
			this.hand(again);
		}
	}

	/**
	 * Tells the model of a question or a hole that waits, and puts its card into the transcript with the
	 * notice: one card per question id and per hole id, however many change batches of the
	 * run pass while it waits, as one notice goes out for it.
	 */
	private waiting(kind: "question" | "hole", record: RunRecord, extra: NoticeExtra, card: CardData): void {
		const notice = this.claimed(kind, record, extra);
		if (notice === undefined) return;
		void this.deliver(notice, record);
		this.card(card);
	}

	/** Puts a card into the transcript where it happened. */
	private card(data: Parameters<typeof appendCard>[1]): void {
		if (this.closing || this.disposed) return;
		try {
			appendCard(this.pi, data);
		} catch {
			// The transcript belongs to pi.
		}
	}

	/** Answers whoever waits on a run that now waits on the main agent. A run that settles answers in `settled`. */
	private release(record: RunRecord): void {
		const waiting = this.waiters.get(record.id);
		if (waiting === undefined || waiting.size === 0 || !this.waitsOnMain(record)) return;
		for (const waiter of [...waiting]) waiter();
	}

	/** Answers everyone who waits on a run, once the engine is done with its settle. */
	private answerWaiters(record: RunRecord): void {
		for (const waiter of [...(this.waiters.get(record.id) ?? [])]) waiter();
	}

	/** Whether a run waits on the main agent: a question not answered, or a hole not filled. */
	private waitsOnMain(record: RunRecord): boolean {
		return record.questions.some(isPending) || record.holes.some((hole) => hole.status === "waiting");
	}

	// ---------- A delegation ----------

	async createDelegation(input: DelegateRunInput): Promise<EngineResult<StartedRun>> {
		// The place is taken before the first await, as every call that may start a run does.
		const place = this.takePlace();
		try {
			// A caller inside the package may name the run, as the test run of an authoring does; the
			// tools leave it out and the tasks name it.
			const ready = await this.prepareDelegation(input, input.name === undefined ? {} : { name: input.name }, place);
			if (!ready.ok) return ready;
			const what = `the delegation "${ready.data.record.name}"`;
			if (this.settings.confirmDelegate) {
				const decision = await this.approve(ready.data.plan, what, ready.data.definitions);
				if (decision.approval !== "approved") return this.notApproved(decision.approval, what);
				this.applyOverrides(ready.data, decision);
			}
			return await this.launch(ready.data, true, undefined, place);
		} finally {
			this.giveBack(place);
		}
	}

	async resumeDelegation(call: DelegateResumeInput): Promise<EngineResult<StartedRun>> {
		if (!isRecord(call) || textOf(call.runId) === undefined) {
			return failure("invalid_params", '"run_id" names the run whose subagent continues.');
		}
		const place = this.takePlace();
		try {
			const predecessor = await this.load(call.runId);
			if (!this.owned(predecessor)) return unknownRun(call.runId);
			const mapped = mapResume(predecessor, call as DelegateResumeCall);
			if (!mapped.ok) {
				return failure("invalid_params", `The call names no subagent of run ${predecessor.id} to continue.`, mapped.problems);
			}
			const limits = this.readLimits(call.limits);
			if (!limits.ok) return failure("invalid_params", limits.message);
			// Another name makes another subagent with an empty conversation; the same one continues where it was.
			const continues = agentKey({ name: mapped.task.name ?? mapped.agent.name }) === mapped.agent.key;
			const ready = await this.prepareDelegation(
				{ tasks: [mapped.task], mode: "parallel" },
				{
					name: `Resume: ${firstLine(mapped.task.task)}`,
					limits: { ...predecessor.limits, ...limits.data },
					resumedFrom: predecessor.id,
					imported: continues
						? { directory: this.directoryOf(predecessor), agents: [mapped.agent], keys: [mapped.agent.key] }
						: undefined,
				},
				place,
			);
			if (!ready.ok) return ready;
			const what = `the delegation "${ready.data.record.name}"`;
			if (this.settings.confirmDelegate) {
				const decision = await this.approve(ready.data.plan, what, ready.data.definitions);
				if (decision.approval !== "approved") return this.notApproved(decision.approval, what);
				this.applyOverrides(ready.data, decision);
			}
			return await this.launch(ready.data, true, undefined, place);
		} finally {
			this.giveBack(place);
		}
	}

	/**
	 * Writes the script of a delegation, typechecks it, and makes the record and the plan of its run.
	 * Nothing is written. `place` is the place the call holds for the run.
	 */
	private async prepareDelegation(
		input: DelegateInput,
		extra: { name?: string; limits?: Limits; imported?: Imported; resumedFrom?: string },
		place?: Place,
	): Promise<EngineResult<Prepared>> {
		const { compileScript } = await loadCompiler();
		const valid = await validateDelegateCall(input, { cwd: this.cwdNow });
		if (!valid.ok) {
			return failure("invalid_params", `The delegation is not valid: ${valid.problems.length} problem(s).`, valid.problems);
		}
		const preflight = preflightDelegate({
			tasks: valid.tasks,
			cwd: this.cwdNow,
			trusted: this.trustedNow,
			agentDir: this.agentDir,
		});
		if (!preflight.ok) return failure(preflight.error.name, preflight.error.message);
		const cap = this.capReached(place);
		if (cap !== undefined) return failure("limit_reached", cap);
		const limits = this.readLimits(extra.limits);
		if (!limits.ok) return failure("invalid_params", limits.message);
		const tasks = valid.tasks.map((task) =>
			task.agent === undefined && task.persona === undefined ? { ...task, persona: DEFAULT_DELEGATE_PERSONA } : task,
		);
		const id = nextRunId();
		// A delegation is never rewritten: its script and its effective script are the same file.
		const path = effectivePath(runDirPath(this.runsDirectory, id));
		const text = await synthesizeDelegateScript({ tasks, mode: valid.mode });
		const compiled = await compileScript({ text, path }, "run");
		if (!compiled.ok) {
			return failure(
				"diagnostics",
				`The script of the delegation does not typecheck: ${compiled.diagnostics.length} problem(s).`,
				compiled.diagnostics,
			);
		}
		const model = this.resolveModel(undefined);
		const imported = extra.imported;
		if (imported !== undefined) {
			// The worktree of the subagent that continues is made again when the run starts: checked before the user is asked.
			const problem = await this.worktreeProblem(this.cwdNow, imported.agents, imported.directory);
			if (problem !== undefined) return failure("WorktreeUnavailable", problem);
		}
		const record = this.newRecord({
			id,
			name: extra.name ?? delegationName(valid.tasks),
			scriptPath: path,
			source: { kind: "delegate" },
			options: {
				maxConcurrency: this.settings.maxConcurrentSubagentsPerRun,
				...(model === undefined ? {} : { subagentModel: model }),
				mcp: false,
			},
			limits: limits.data,
			script: compiled.script,
			...(extra.resumedFrom === undefined ? {} : { resumedFrom: extra.resumedFrom }),
			...(imported === undefined ? {} : { agents: imported.agents.map(carried) }),
		});
		const source = { text, path };
		return {
			ok: true,
			data: {
				record,
				script: compiled.script,
				source,
				plan: this.planOf(record, compiled.script, source),
				definitions: compiled.script.agentRefs.map((ref) => ref.name),
				...(imported === undefined ? {} : { imported }),
			},
		};
	}

	// ---------- An amend ----------

	/** Replaces a run with a revised script or with other settings, importing its finished work by key. */
	async amendRun(input: AmendInput): Promise<EngineResult<StartedRun>> {
		// The place is taken before the first await, as every call that may start a run does.
		const place = this.takePlace();
		try {
			const ready = await this.prepareAmend(input, place);
			if (!ready.ok) return ready;
			if (ready.data.inPlace !== undefined) return { ok: true, data: ready.data.inPlace };
			if (ready.data.ready === undefined) return failure("invalid_params", "The run cannot be amended.");
			return await this.commitAmend({ predecessor: ready.data.predecessor, ready: ready.data.ready }, "model", place);
		} finally {
			this.giveBack(place);
		}
	}

	/**
	 * Resolves everything an amend needs, without touching the predecessor: a caller may still ask the
	 * user. `place` is the place the call holds for the successor.
	 */
	private async prepareAmend(input: AmendInput, place?: Place): Promise<EngineResult<AmendReady>> {
		if (!isRecord(input) || textOf(input.runId) === undefined)
			return failure("invalid_params", '"run_id" names the run to amend.');
		const predecessor = await this.load(input.runId);
		if (!this.owned(predecessor)) return unknownRun(input.runId);
		// An amend that carries only the concurrency retunes a running run in place: nothing stops and nothing runs again.
		if (input.origin === undefined && input.limits === undefined && retunesOnly(input.options)) {
			const live = this.active.get(predecessor.id);
			if (live !== undefined && live.record.status === "running") {
				try {
					live.driver.setConcurrency(input.options?.maxConcurrency as number);
				} catch (error) {
					return failure("invalid_params", messageOf(error));
				}
				this.persist(live.record);
				return { ok: true, data: { predecessor, inPlace: { runId: predecessor.id, status: live.record.status } } };
			}
		}
		const cap = this.capReached(place);
		if (cap !== undefined) return failure("limit_reached", cap);
		const options = this.readRunOptions(input.options, predecessor.options);
		if (!options.ok) return failure("invalid_params", options.message);
		const limits = this.readLimits(input.limits);
		if (!limits.ok) return failure("invalid_params", limits.message);
		const id = nextRunId();
		const before = this.directoryOf(predecessor);
		const original = await readText(predecessor.originalPath);
		if (original === undefined)
			return failure("invalid_params", `The script of run ${predecessor.id} cannot be read, so the run cannot be amended.`);
		let ready: Prepared;
		if (input.origin !== undefined) {
			const resolved = await this.resolveOrigin(input.origin, { id, name: predecessor.name });
			if (!resolved.ok) return resolved;
			if (resolved.data.text === original) {
				return failure(
					"script_unchanged",
					"The script is the one the predecessor ran. Change it, or leave it out and change the settings instead.",
				);
			}
			const { compileScript } = await loadCompiler();
			const compiled = await compileScript({ text: resolved.data.text, path: resolved.data.path }, "run");
			if (!compiled.ok) {
				return failure(
					"diagnostics",
					`The script does not typecheck: ${compiled.diagnostics.length} problem(s).`,
					compiled.diagnostics,
				);
			}
			// The call gives new arguments, or the successor reads those of its predecessor; either way they are
			// checked against what the new script declares.
			const values = resolved.data.args ?? predecessor.args;
			const args = checkArgs(compiled.metadata ?? resolved.data.metadata, values);
			if (!args.ok) return failure("invalid_params", "The arguments do not match what the script declares.", args.problems);
			const missing = this.missingDefinition(compiled.script);
			if (missing !== undefined) return failure("AgentDefinitionNotFound", missing);
			const source = { text: resolved.data.text, path: resolved.data.path };
			const record = this.amendedRecord(
				predecessor,
				id,
				resolved.data.path,
				options.data,
				{ ...predecessor.limits, ...limits.data },
				compiled.script,
				values === undefined ? undefined : args.data,
			);
			ready = {
				record,
				script: compiled.script,
				source,
				plan: this.planOf(record, compiled.script, source),
				definitions: compiled.script.agentRefs.map((ref) => ref.name),
				...(resolved.data.draft === undefined ? {} : { draft: resolved.data.draft }),
				...(record.args === undefined ? {} : { args: record.args }),
			};
		} else {
			// The three files of the predecessor are copied, so the new run never points at a directory retention may delete.
			const stored = await readText(compiledPath(before));
			if (stored === undefined) return failure("invalid_params", `Run ${predecessor.id} has no compiled script to amend from.`);
			let script: CompiledScript;
			try {
				script = JSON.parse(stored) as CompiledScript;
			} catch {
				return failure("invalid_params", `The compiled script of run ${predecessor.id} cannot be read.`);
			}
			const directory = runDirPath(this.runsDirectory, id);
			const path = inside(before, predecessor.scriptPath) ? effectivePath(directory) : predecessor.scriptPath;
			const source = { text: original, path };
			// The script is the one of the predecessor, so it reads the arguments of the predecessor, and goes on
			// where the predecessor stood: a hole the predecessor filled is filled here too, answered again from
			// the fill, and is not asked again.
			const filled = predecessor.holes.filter((hole) => hole.status === "filled");
			const record = this.amendedRecord(
				predecessor,
				id,
				path,
				options.data,
				{ ...predecessor.limits, ...limits.data },
				script,
				predecessor.args,
				filled,
			);
			ready = {
				record,
				script,
				source,
				plan: this.planOf(record, script, source),
				definitions: script.agentRefs.map((ref) => ref.name),
				// Read again when the amend is committed: a fill may come in before the predecessor stops.
				effective: original,
				...(record.args === undefined ? {} : { args: record.args }),
			};
		}
		// Everything that can be failing by then is checked before the predecessor is stopped: the worktrees of
		// its subagents are made again when the successor starts, which needs a clean tree and their patches.
		const problem = await this.worktreeProblem(predecessor.cwd, predecessor.agents, before);
		if (problem !== undefined) return failure("WorktreeUnavailable", problem);
		ready.imported = { directory: before, agents: predecessor.agents, ...(input.origin === undefined ? { fills: true } : {}) };
		return { ok: true, data: { predecessor, ready } };
	}

	/**
	 * Why the worktrees of the subagents a run takes over cannot be made again, or `undefined` when they
	 * can: what `recreateWorktree` needs when the new run starts, a git repository with a clean
	 * tree and the patch of each worktree. It is read before anything is stopped for the new run: the
	 * script of a predecessor may have applied its patch in the workspace, or the user may have changes
	 * of their own there, and the predecessor would be stopped for a successor that cannot start.
	 */
	private async worktreeProblem(
		workspace: string,
		agents: readonly AgentRecord[],
		directory: string,
	): Promise<string | undefined> {
		const inWorktree = agents.filter((agent) => agent.worktree !== undefined);
		if (inWorktree.length === 0) return undefined;
		// What this extension keeps inside the workspace is no change of the tree, as `allocateWorktree` sees it.
		const ignored: string[] = [];
		for (const own of [this.runsDirectory, dirname(dirname(dirname(this.runsDirectory)))]) {
			let within: string;
			try {
				within = relative(realpathSync(workspace), realpathSync(own));
			} catch {
				continue;
			}
			if (within !== "" && within !== ".." && !within.startsWith(`..${sep}`) && !isAbsolute(within)) {
				ignored.push(within.split(sep).join("/"));
			}
		}
		try {
			const status = await gitStatus(workspace, { ignore: ignored });
			if (!status.clean) {
				const changes = (
					[
						["staged", status.staged],
						["unstaged", status.unstaged],
						["untracked", status.untracked],
					] as const
				)
					.filter(([, paths]) => paths.length > 0)
					.map(([named, paths]) => `${named}: ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", and more" : ""}`);
				return `the working tree is not clean, so the worktree of a subagent cannot be made for the new run: ${changes.join("; ")}`;
			}
		} catch (error) {
			return `no worktree can be made in ${workspace} for the new run: ${messageOf(error)}`;
		}
		for (const agent of inWorktree) {
			const patch = join(directory, agent.worktree?.patchPath ?? "");
			const info = await stat(patch).catch(() => undefined);
			if (info === undefined || !info.isFile()) {
				return `the patch of the worktree of "${agent.name}" is not at ${patch}, so its worktree cannot be made for the new run`;
			}
		}
		return undefined;
	}

	/**
	 * The record of the run an amend makes: the settings of the call over the predecessor's, its
	 * arguments and the holes it filled, and its subagents to continue.
	 */
	private amendedRecord(
		predecessor: RunRecord,
		id: string,
		scriptPath: string,
		options: RunRecord["options"],
		limits: Limits,
		script: CompiledScript,
		args?: Record<string, unknown>,
		holes?: HoleRecord[],
	): RunRecord {
		return this.newRecord({
			id,
			name: predecessor.name,
			scriptPath,
			source: { ...predecessor.source },
			options,
			limits,
			script,
			...(args === undefined ? {} : { args }),
			...(holes === undefined ? {} : { holes }),
			importedFrom: predecessor.id,
			agents: predecessor.agents.map(carried),
		});
	}

	/**
	 * Stops a running predecessor, takes over what it finished, marks it superseded, and starts the run
	 * that replaces it. A predecessor whose successor cannot start is put back to how it stood, and the
	 * answer says so: nothing is lost to an amend that failed.
	 */
	private async commitAmend(ready: AmendReady, reason: "user" | "model", place?: Place): Promise<EngineResult<StartedRun>> {
		if (ready.ready === undefined) return failure("invalid_params", "The run cannot be amended.");
		const predecessor = ready.predecessor;
		const live = this.active.get(predecessor.id);
		if (live !== undefined) {
			await live.driver.stop(reason).catch(nothing);
			await live.settled;
			// A fill that was asked for before the stop is over by now: the script is read as it was left.
			await live.filling;
		}
		// What the predecessor finished is read only now, after it stopped: an ask it finished while the
		// amend was prepared, or while the user was asked, is imported as well and runs no second time.
		await this.takeOver(ready.ready, predecessor);
		const stood = predecessor.status;
		try {
			Object.assign(predecessor, await markSuperseded(dirname(this.directoryOf(predecessor)), predecessor.id));
			void this.noteWritten(predecessor.id);
		} catch (error) {
			return failure(
				"invalid_params",
				`Run ${predecessor.id} could not be superseded: ${messageOf(error)}${live === undefined ? "" : gaveWay(predecessor.id, stood)}`,
			);
		}
		this.revision++;
		if (!this.disposed) this.publisher().run(predecessor);
		let started: EngineResult<StartedRun>;
		try {
			started = await this.launch(ready.ready, reason === "model", undefined, place);
		} catch (error) {
			started = failure("invalid_params", `The run could not be made: ${messageOf(error)}`);
		}
		if (!started.ok) {
			// The predecessor gave way to a successor that could not start: it goes back to how it stood when it
			// gave way, stopped by the amend or as it was, so that the user can resume it or amend it anew.
			await this.putBack(predecessor, stood);
			return failure(started.code, `${started.message}${gaveWay(predecessor.id, stood)}`);
		}
		// The successor made the worktrees of its predecessor again from their patches, so the old ones go.
		await this.removeWorktreesOf(predecessor);
		return started;
	}

	/**
	 * What a run takes over from its predecessor, read once the predecessor stopped: the results its
	 * journal holds, which its finished asks are imported by key from, and, for an amend that keeps the
	 * script, the script as the fills left it.
	 */
	private async takeOver(ready: Prepared, predecessor: RunRecord): Promise<void> {
		const journal = await readText(journalPath(this.directoryOf(predecessor)));
		if (journal !== undefined) ready.cache = buildCacheIndex(parseJournal(journal).entries);
		if (ready.effective !== undefined) ready.effective = (await readText(predecessor.effectivePath)) ?? ready.source.text;
	}

	/** Puts a run back to the status it had before an amend marked it superseded, on the disk and in the engine. */
	private async putBack(record: RunRecord, status: RunStatus): Promise<void> {
		record.status = status;
		await writeRun(this.runsDirectory, record).catch(nothing);
		await this.noteWritten(record.id);
		this.revision++;
		if (!this.disposed) this.publisher().run(record);
		for (const listener of this.changes) safe(listener, record);
		this.askRender();
	}

	/**
	 * Removes the worktrees of a superseded run once its successor made them again from their patches.
	 * The patches stay in the directory of the run, and a worktree that cannot go stays until retention
	 * deletes the run.
	 */
	private async removeWorktreesOf(record: RunRecord): Promise<void> {
		for (const agent of record.agents) {
			if (agent.worktree !== undefined) {
				await removeWorktree(record.cwd, agent.worktree, this.directoryOf(record)).catch(nothing);
			}
		}
	}

	// ---------- Asking the user ----------

	/**
	 * Asks the user to approve what a run will do: with the dialog of the terminal
	 * UI, with `ctx.ui.confirm` in RPC mode, and nowhere without a UI, unless `autoApprove` applies.
	 *
	 * The signal is the one pi gave the tool call. The dialog of the terminal takes it
	 * and closes as a rejection when it fires; a question of any other UI is left where it stands, so
	 * the call answers at once. What the user answered after that counts for nothing.
	 *
	 * Where no user can be asked at all, as in print and json mode, the answer is `unasked`: the
	 * call then says that nobody was asked, and not that the user did not approve.
	 */
	private async approve(
		plan: PlanView,
		what: string,
		definitions: readonly string[] = [],
		signal?: AbortSignal,
	): Promise<Decision> {
		if (gone(signal)) return { approval: "declined" };
		if (this.autoApproved()) return { approval: "approved" };
		const context = this.context();
		if (context === undefined) return { approval: "unasked" };
		const ui = context.ui;
		if (context.mode === "tui" && typeof ui.custom === "function") {
			try {
				// The model and the thinking level the user picks are heard as they pick them: the answer of the dialog is its yes or no alone.
				let modelOverride: string | undefined;
				let thinkingOverride: string | undefined;
				const dialog = confirmDialogFactory({
					plan,
					highlight: this.options.highlight ?? plainHighlight,
					...(signal === undefined ? {} : { signal }),
					...(context.models === undefined ? {} : { models: context.models }),
					...(context.thinkingLevels === undefined ? {} : { thinkingLevels: context.thinkingLevels }),
					onModelOverride: (model) => {
						modelOverride = model;
					},
					onThinkingOverride: (level) => {
						thinkingOverride = level;
					},
				});
				const result = await this.answered(
					ui.custom<ConfirmResult>((tui, theme, keys, done) => dialog(tui as TuiSource, theme, keys, done)),
					signal,
				);
				if (result !== "approved") return { approval: "declined" };
				return {
					approval: "approved",
					...(modelOverride === undefined ? {} : { modelOverride }),
					...(thinkingOverride === undefined ? {} : { thinkingOverride }),
				};
			} catch {
				// A dialog pi could not show is no refusal: the confirmation every dialog UI has asks instead.
			}
		}
		if ((context.mode === "tui" || context.mode === "rpc") && typeof ui.confirm === "function") {
			try {
				const yes = await this.answered(ui.confirm(`Approve ${what}?`, planText(plan, definitions)), signal);
				return { approval: yes === true ? "approved" : "declined" };
			} catch {
				// A question pi could not ask approved nothing.
				return { approval: "declined" };
			}
		}
		return { approval: "unasked" };
	}

	/**
	 * Puts the model and the thinking level the user chose in the dialog on the run: the record carries them, so a
	 * resume or an amend keeps them, and the plan the tools read says them. Nothing changes when the user kept
	 * what the run names. The level of the plan is clamped to the model in effect, as pi clamps it where the
	 * subagents run.
	 */
	private applyOverrides(ready: Prepared, decision: Decision): void {
		if (decision.modelOverride !== undefined) ready.record.options.modelOverride = decision.modelOverride;
		if (decision.thinkingOverride !== undefined) ready.record.options.thinkingOverride = decision.thinkingOverride;
		if (decision.modelOverride === undefined && decision.thinkingOverride === undefined) return;
		const picked = {
			...ready.plan,
			...(decision.modelOverride === undefined ? {} : { modelOverride: decision.modelOverride }),
			...(decision.thinkingOverride === undefined ? {} : { thinkingOverride: decision.thinkingOverride }),
		};
		ready.plan = this.withEffectiveThinking(picked);
	}

	/** The answer of a call whose run was not approved: the user said no, cancelled the call, or could not be asked at all. */
	private notApproved(approval: Exclude<Approval, "approved">, what: string, signal?: AbortSignal): EngineResult<never> {
		if (gone(signal)) return cancelled(what);
		if (approval === "declined") return rejected(what);
		const mode = this.context()?.mode;
		return failure(
			"rejected",
			`Nobody can be asked to approve ${what} ${mode === undefined ? "in this session" : `in ${mode} mode`}, so it was not started; nothing ran. To start it without asking, set autoApprove to true in the subflow settings, or put PI_SUBFLOW_AUTO_APPROVE=1 in the environment.`,
		);
	}

	/**
	 * What a question to the user answers, or `undefined` as soon as the signal fires: the call that
	 * asked is aborted, and nobody waits for the answer any more. The question is left
	 * where it stands; its own rejection is passed on as before when no signal was given.
	 */
	private async answered<T>(question: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
		if (signal === undefined) return question;
		let leave: () => void = () => undefined;
		const abandoned = new Promise<undefined>((resolve) => {
			leave = () => resolve(undefined);
			if (signal.aborted) leave();
			else signal.addEventListener("abort", leave, { once: true });
		});
		try {
			return await Promise.race([question, abandoned]);
		} finally {
			signal.removeEventListener("abort", leave);
		}
	}

	// ---------- Looking at a run, waiting for it ----------

	snapshot(runId: string): EngineResult<RunSnapshot> {
		const record = this.run(runId);
		if (!this.owned(record)) return unknownRun(runId);
		return { ok: true, data: runSnapshot(record, this.now()) };
	}

	/**
	 * Resolves when the run settles, when it starts waiting on the main agent (the `waiting` of its view
	 * is then `answer` or `hole`), when `timeoutMs` has passed, or when the signal aborts, each time
	 * with the snapshot as it is. It never stops the run.
	 */
	waitFor(runId: string, timeoutMs: number, signal?: AbortSignal): Promise<EngineResult<RunSnapshot>> {
		const record = this.known.get(runId);
		if (!this.owned(record)) return Promise.resolve(unknownRun(runId));
		// A run that reads as going on while nothing drives it never settles, and nothing takes what it
		// waits for: the wait would only run out of its time, so it is refused with the reason.
		if (!isSettled(record.status) && !this.active.has(runId)) return Promise.resolve(this.undriven(record));
		const answer = (): EngineResult<RunSnapshot> => this.waited(record);
		// A run that is over changes no more: the snapshot is all a wait can give.
		const done = (): boolean => isSettled(record.status) || this.waitsOnMain(record);
		if (done() || signal?.aborted === true) return Promise.resolve(answer());
		return new Promise((resolve) => {
			let timer: unknown;
			const finish = (): void => {
				if (timer !== undefined) this.timers.clear(timer);
				signal?.removeEventListener("abort", finish);
				this.waiters.get(runId)?.delete(finish);
				resolve(answer());
			};
			signal?.addEventListener("abort", finish, { once: true });
			if (Number.isFinite(timeoutMs) && timeoutMs > 0) timer = this.timers.set(finish, timeoutMs);
			const waiters = this.waiters.get(runId) ?? new Set<() => void>();
			waiters.add(finish);
			this.waiters.set(runId, waiters);
		});
	}

	// ---------- Changing a run ----------

	/** Passes the answer of the main agent to the subagent that asked. */
	async answer(runId: string, questionId: string, message: string): Promise<EngineResult<boolean>> {
		const entry = await this.driverOf(runId);
		if (!entry.ok) return entry;
		if (textOf(questionId) === undefined || textOf(message) === undefined) {
			return failure("invalid_params", '"question_id" and "message" are texts.');
		}
		return { ok: true, data: await entry.data.driver.answer(questionId, message) };
	}

	/**
	 * Fills a hole that waits: the fill is compiled, checked, spliced into the script, and the site goes
	 * on. The fills of a run take turns: pi runs the tool calls of one message together, and a
	 * second fill compiled from the script as it stood before the first would write that script over
	 * the one the first wrote, with its own fill alone.
	 */
	async fillHole(
		runId: string,
		holeId: string,
		fill: ScriptSource,
	): Promise<EngineResult<{ effectivePath: string; scriptPath?: string }>> {
		const compile = (await loadCompiler()).compileHoleFill;
		const entry = await this.driverOf(runId);
		if (!entry.ok) return entry;
		if (textOf(holeId) === undefined || !isRecord(fill) || typeof fill.text !== "string") {
			return failure("invalid_params", '"hole_id" and the script of the fill are needed.');
		}
		const live = entry.data;
		const turned = live.filling.then(() => this.fill(live, holeId, fill, compile));
		live.filling = turned.then(nothing, nothing);
		return turned;
	}

	/** What one fill does once the fills before it are over: it reads the script as they left it. */
	private async fill(
		live: LiveRun,
		holeId: string,
		fill: ScriptSource,
		compile: typeof compileHoleFill,
	): Promise<EngineResult<{ effectivePath: string; scriptPath?: string }>> {
		const record = live.record;
		const runId = record.id;
		if (!record.holes.some((hole) => hole.id === holeId && hole.status === "waiting")) {
			return failure("invalid_params", `Hole ${holeId} of run ${runId} does not wait for a fill.`);
		}
		const text = await readText(record.effectivePath);
		if (text === undefined) return failure("invalid_params", `The script of run ${runId} cannot be read.`);
		// The fill is compiled with the script of the text it is spliced into. A run this engine drove from
		// the start has that script. One it resumed with fills in its script has a text on the disk that
		// no script of the engine was compiled from: the text is compiled here, and compiles to what the
		// last fill did.
		if (live.source !== text) {
			if (live.source === undefined && !record.holes.some((hole) => hole.status === "filled")) {
				live.source = text;
			} else {
				const { compileScript } = await loadCompiler();
				const built = await compileScript({ text, path: record.effectivePath }, "run");
				if (!built.ok) {
					return failure(
						"diagnostics",
						`The script of run ${runId}, as it stands with its fills, does not typecheck: ${built.diagnostics.length} problem(s).`,
						built.diagnostics,
					);
				}
				live.source = text;
				live.script = built.script;
				live.splices.length = 0;
				live.holes.clear();
				knowHoles(live, built.script, 0);
				// The holes of the text the run started with are known by the ids the run goes by, and stand elsewhere now.
				for (const info of live.first.holes) {
					if (!live.holes.has(info.id)) live.holes.set(info.id, { info, depth: -1 });
				}
			}
		}
		const current = await holeNow(live, record, holeId, text);
		if (current === undefined) {
			return failure(
				"invalid_params",
				`Hole ${holeId} of run ${runId} cannot be found in the script as it stands with its fills; amend the run to go on.`,
			);
		}
		let compiled: Awaited<ReturnType<typeof compileHoleFill>>;
		try {
			compiled = await compile(
				{
					source: { text, path: record.effectivePath },
					script: live.script,
					fill: { text: fill.text, path: textOf(fill.path) ?? record.effectivePath },
				},
				current.id,
			);
		} catch (error) {
			return failure("invalid_params", messageOf(error));
		}
		if (!compiled.ok) {
			return failure(
				"diagnostics",
				`The fill does not typecheck: ${compiled.diagnostics.length} problem(s).`,
				compiled.diagnostics,
			);
		}
		const missing = this.missingDefinition(compiled.script);
		if (missing !== undefined) return failure("AgentDefinitionNotFound", missing);
		const filled = await live.driver.fillHole(holeId, compiled);
		if (!filled) return failure("invalid_params", `Hole ${holeId} of run ${runId} does not wait for a fill.`);
		live.splices.push({ at: current.start, by: compiled.effectiveText.length - text.length });
		live.script = compiled.script;
		live.source = compiled.effectiveText;
		knowHoles(live, compiled.script, live.splices.length);
		return {
			ok: true,
			data: {
				effectivePath: record.effectivePath,
				// The draft or the file of the user is rewritten too; a script whose file is the effective one is not.
				...(record.scriptPath === record.effectivePath ? {} : { scriptPath: record.scriptPath }),
			},
		};
	}

	/**
	 * What a wait answers with: the snapshot as it is, or, for a run that settled while its record
	 * could not be written, why that is not kept (the snapshot goes with the answer as its data).
	 */
	private waited(record: RunRecord): EngineResult<RunSnapshot> {
		const snapshot = runSnapshot(record, this.now());
		const unkept = isSettled(record.status) ? this.unkept.get(record.id) : undefined;
		return unkept === undefined ? { ok: true, data: snapshot } : unkeptWait(record, unkept, this.recordFile(record), snapshot);
	}

	/** The run a control request names, with the driver behind it. */
	private async driverOf(runId: unknown): Promise<EngineResult<LiveRun>> {
		const id = textOf(runId);
		if (id === undefined) return failure("invalid_params", '"run_id" names a run.');
		const record = await this.load(id);
		if (!this.owned(record)) return unknownRun(id);
		const entry = this.active.get(id);
		if (entry === undefined) return this.undriven(record);
		return { ok: true, data: entry };
	}

	/**
	 * The answer of a method that needs a driver for a run nothing here drives. One that reads as going on
	 * is a run whose owner is gone or is another process: nothing will ever settle it or take an
	 * answer, so what can be done with it is said here.
	 */
	private undriven(record: RunRecord): EngineResult<never> {
		const going = record.status === "running" || record.status === "paused";
		return failure(
			"invalid_params",
			going
				? `Run ${record.id} reads as ${record.status}, but nothing drives it: no process runs it, or another one does. Resume it to replay it from its journal, or stop it to discard it.`
				: `Run ${record.id} is ${record.status} and nothing drives it; resume it to run it again.`,
		);
	}

	/** The subagent a control request names: by key, by name, or by the ask it is part of. */
	private agentKeyFor(record: RunRecord, named: { agent?: unknown; askId?: unknown }): string | undefined {
		const askId = textOf(named.askId);
		if (askId !== undefined) {
			const match = /^ask-(.+)-\d+$/.exec(askId);
			if (match !== null && record.agents.some((agent) => agent.key === match[1])) return match[1];
		}
		const agent = textOf(named.agent);
		if (agent !== undefined) return record.agents.find((candidate) => candidate.key === agent || candidate.name === agent)?.key;
		return undefined;
	}

	/** Sends a message to the running ask of a subagent, or holds it for the agent's next ask. */
	async steer(params: SteerParams): Promise<CoreResult<{ state: "delivered" | "queued" | "missed" }>> {
		return asCore(await this.steerRun(params));
	}

	private async steerRun(params: SteerParams): Promise<EngineResult<{ state: "delivered" | "queued" | "missed" }>> {
		const extra = refused("steer", params ?? {});
		if (extra !== undefined) return extra;
		const entry = await this.driverOf(params?.runId);
		if (!entry.ok) return entry;
		const record = entry.data.record;
		if (textOf(params.message) === undefined) return failure("invalid_params", '"message" is a text.');
		const named = params.agent !== undefined || params.askId !== undefined;
		// A subagent that is named and is not there gets nothing: the driver says `missed`.
		const key = named ? (this.agentKeyFor(record, params) ?? "") : record.agents.length === 1 ? record.agents[0].key : undefined;
		if (key === undefined)
			return failure("invalid_params", "Name the subagent: by its key, by its name, or by the ask it is part of.");
		return { ok: true, data: { state: await entry.data.driver.steer(key, params.message, params.mode ?? "steer") } };
	}

	/** Stops the whole run, or discards one that nothing drives. One ask cannot be stopped alone: the driver can pause one, or stop the run. */
	async stop(params: StopParams): Promise<CoreResult<{ runId: string; status: RunStatus; stopReason?: StopReason }>> {
		return asCore(await this.stopRun(params));
	}

	private async stopRun(
		params: StopParams,
	): Promise<EngineResult<{ runId: string; status: RunStatus; stopReason?: StopReason }>> {
		const extra = refused("stop", params ?? {});
		if (extra !== undefined) return extra;
		const id = textOf(params?.runId);
		if (id === undefined) return failure("invalid_params", '"run_id" names a run.');
		const record = await this.load(id);
		if (!this.owned(record)) return unknownRun(id);
		if (params.askId !== undefined) {
			return failure("invalid_params", "One ask cannot be stopped alone: stop the run, or pause the ask.");
		}
		const entry = this.active.get(id);
		if (entry === undefined) {
			// Nothing here drives the run, whatever its record says of its owner: a stop discards it.
			if (beyondDiscard(record))
				return failure("invalid_params", `Run ${id} is ${record.status} already; there is nothing to stop.`);
			return this.discarded(id);
		}
		await entry.driver.stop("user");
		// The run is stopped when the engine is done with its settle too: the notice, the card, and the panel.
		await entry.settled;
		const unkept = this.unkept.get(id);
		if (unkept !== undefined) {
			return failure(
				"record_not_kept",
				`Run ${id} was stopped, but its record could not be written to ${this.recordFile(entry.record)}: ${unkept}. Nothing on the disk says the run stopped: after a restart it is offered as interrupted, or as it last stood there.`,
			);
		}
		return { ok: true, data: { runId: entry.record.id, status: entry.record.status } };
	}

	/** Discards a run that nothing drives: it ends as discarded without anything running or being stopped. */
	async discard(params: { runId: string }): Promise<CoreResult<{ runId: string; status: RunStatus; stopReason: StopReason }>> {
		return asCore(await this.discardOf(params));
	}

	private async discardOf(params: {
		runId: string;
	}): Promise<EngineResult<{ runId: string; status: RunStatus; stopReason: StopReason }>> {
		const id = textOf(params?.runId);
		if (id === undefined) return failure("invalid_params", '"run_id" names a run.');
		const record = await this.load(id);
		if (!this.owned(record)) return unknownRun(id);
		if (this.active.has(id)) {
			return failure(
				"invalid_params",
				`Run ${id} goes on in this session; stop it: a run that is driven is stopped, not discarded.`,
			);
		}
		if (beyondDiscard(record))
			return failure("invalid_params", `Run ${id} is ${record.status} already; there is nothing to discard.`);
		return this.discarded(id);
	}

	/**
	 * Marks a run that nothing here drives as discarded, as `discardRun` does: stopped with
	 * the reason `discard`, its steps and holes that waited cancelled, whatever its record says of the
	 * process that made it. What the engine holds is what the disk holds from then on, whoever waits on the
	 * run is answered, and the screens follow. No notice and no card go out: nothing ran here, and the
	 * call that asked for it says what came of it.
	 */
	private async discarded(runId: string): Promise<EngineResult<{ runId: string; status: RunStatus; stopReason: StopReason }>> {
		let record: RunRecord;
		try {
			record = await discardRun(this.runsDirectory, runId, this.now());
		} catch (error) {
			return failure("invalid_params", messageOf(error));
		}
		// What the engine holds from now on is the record as the disk holds it.
		this.known.set(record.id, record);
		this.unkept.delete(record.id);
		void this.noteWritten(record.id);
		// Nothing drives the run, by the word of whoever asked: what a lost owner left running in it ends too.
		try {
			await this.endLeftoversOf(dirname(record.originalPath), record.id, record.name);
		} catch (error) {
			this.notify(`pi-subflow could not end the commands left in run ${record.id}: ${messageOf(error)}`, "warning");
		}
		this.revision++;
		if (!this.disposed) this.publisher().run(record);
		this.answerWaiters(record);
		for (const listener of this.changes) safe(listener, record);
		this.syncPanel();
		this.askRender();
		return { ok: true, data: { runId: record.id, status: record.status, stopReason: "discard" } };
	}

	/** Pauses the whole run, or the running ask of one of its subagents. */
	async pause(params: PauseParams): Promise<CoreResult<{ runId: string; status: RunStatus }>> {
		return asCore(await this.pauseRun(params));
	}

	private async pauseRun(params: PauseParams): Promise<EngineResult<{ runId: string; status: RunStatus }>> {
		const extra = refused("pause", params ?? {});
		if (extra !== undefined) return extra;
		const entry = await this.driverOf(params?.runId);
		if (!entry.ok) return entry;
		const record = entry.data.record;
		const key = params.agent === undefined && params.askId === undefined ? undefined : this.agentKeyFor(record, params);
		if (key === undefined && (params.agent !== undefined || params.askId !== undefined)) {
			return failure("invalid_params", "No subagent of the run is named so.");
		}
		await entry.data.driver.pause(key);
		return { ok: true, data: { runId: record.id, status: record.status } };
	}

	/** Continues a paused run, or replays a stopped one. */
	async resume(
		params: { runId: string; agent?: string; message?: string },
		options: { card?: boolean } = {},
	): Promise<CoreResult<{ runId: string; status: RunStatus }>> {
		return asCore(await this.resumeRun(params, options));
	}

	private async resumeRun(
		params: { runId: string; agent?: string; message?: string },
		options: { card?: boolean } = {},
	): Promise<EngineResult<{ runId: string; status: RunStatus }>> {
		const extra = refused("resume", params ?? {});
		if (extra !== undefined) return extra;
		const id = textOf(params?.runId);
		if (id === undefined) return failure("invalid_params", '"run_id" names a run.');
		// The place is taken before the first await: a run that starts again needs one as a new run does.
		const place = this.takePlace();
		try {
			const record = await this.load(id);
			if (!this.owned(record)) return unknownRun(id);
			const entry = this.active.get(id);
			if (entry === undefined) {
				// A run that starts again appends a `started` card unless a tool row records the start, as the tool of the model does.
				const resumed = await this.resumeStored(record, options.card !== false, place);
				return resumed.ok ? { ok: true, data: { runId: resumed.data.runId, status: resumed.data.status } } : resumed;
			}
			await entry.driver.resume();
			const message = textOf(params.message);
			if (message !== undefined && params.agent !== undefined) {
				await entry.driver.steer(params.agent, message, "follow_up");
			}
			return { ok: true, data: { runId: record.id, status: record.status } };
		} finally {
			this.giveBack(place);
		}
	}

	// ---------- Saved workflows ----------

	/**
	 * The saved workflows of the workspace and of the user, read from the two directories on every
	 * call: what was stored since the session started, by hand or by another
	 * process, is listed. A directory that cannot be read lists nothing, as no listing does.
	 */
	listSaved(): SavedListing {
		try {
			return listSavedWorkflowsSync(this.cwdNow, this.agentDir);
		} catch {
			return { workflows: [], damaged: [] };
		}
	}

	/**
	 * Saves a workflow, and nothing runs. The script is compiled as the run that starts from its
	 * file compiles it, before anything is stored: what does not compile is refused
	 * with its diagnostics, and a file that stands there already is replaced only when the call
	 * says `overwrite`.
	 */
	async save(input: NewSavedWorkflow): Promise<EngineResult<SavedWorkflow>> {
		if (!isRecord(input)) return failure("invalid_params", "The saved workflow is an object with a name, a scope, and a script.");
		try {
			const path = await saveWorkflow(this.cwdNow, this.agentDir, input, (script) => this.checkScript(script));
			const entry = await findSavedWorkflow(this.cwdNow, this.agentDir, input.name);
			if (entry === undefined || isDamagedSavedWorkflow(entry)) {
				return failure("invalid_params", `The saved workflow at ${path} cannot be read back.`);
			}
			return { ok: true, data: entry };
		} catch (error) {
			if (error instanceof DoesNotCompile) return failure("diagnostics", error.message, error.diagnostics);
			return failure("invalid_params", messageOf(error));
		}
	}

	/**
	 * Compiles a script about to be stored, as the run that starts from its file compiles it, with
	 * the block the file holds and under its path. Throws what carries the
	 * diagnostics when it does not compile, so that nothing is stored.
	 */
	private async checkScript(script: ScriptSource): Promise<void> {
		const { compileScript } = await loadCompiler();
		const compiled = await compileScript(script, "run");
		if (compiled.ok) return;
		throw new DoesNotCompile(`The script does not typecheck: ${compiled.diagnostics.length} problem(s).`, compiled.diagnostics);
	}

	/** Reads the saved workflows once at a session start, where a directory that cannot be read is told; a call that lists reads on its own. */
	private async refreshSaved(): Promise<void> {
		await listSavedWorkflows(this.cwdNow, this.agentDir);
	}

	agentDefinitions(): AgentDefinitionEntry[] {
		return this.listDefinitions();
	}

	/** The directories the definitions are read from, in the order they take precedence: the project's only when it is trusted. */
	private definitionDirectories(): Array<[string, AgentDefinitionScope]> {
		const directories: Array<[string, AgentDefinitionScope]> = [];
		if (this.trustedNow) directories.push([join(this.cwdNow, ".pi", "agents"), "project"]);
		directories.push([join(this.agentDir, "agents"), "user"]);
		return directories;
	}

	/**
	 * The definition of a name. The functions of `subagent/agents.ts` read the agent directory of the
	 * package, while the engine may have been given another, so it reads the same two directories itself.
	 */
	private findDefinition(name: string): AgentDefinition | undefined {
		if (!AGENT_NAME_PATTERN.test(name)) return undefined;
		for (const [directory, scope] of this.definitionDirectories()) {
			const entry = readDefinition(join(directory, `${name}.md`), name, scope);
			if (entry !== undefined && !isInvalidAgentDefinition(entry)) return entry;
		}
		return undefined;
	}

	/** Every definition file, with the reason of one that cannot be used. */
	private listDefinitions(): AgentDefinitionEntry[] {
		const entries: AgentDefinitionEntry[] = [];
		for (const [directory, scope] of this.definitionDirectories()) {
			let names: string[] = [];
			try {
				names = readdirSync(directory)
					.filter((name) => name.endsWith(".md"))
					.sort();
			} catch {
				// A directory that is not there holds no definition.
			}
			for (const name of names) {
				const entry = readDefinition(join(directory, name), name.slice(0, -3), scope);
				if (entry !== undefined) entries.push(entry);
			}
		}
		return entries;
	}

	// ---------- A snippet ----------

	/**
	 * Runs a snippet synchronously: with `args`, `run`, `log`, `files`, `git`, and `world.run`, which asks
	 * first. The signal is the one pi gave the tool call: a call that was already
	 * aborted runs nothing, and one that is aborted later ends the snippet and the command it started.
	 */
	async evalSnippet(
		source: ScriptSource,
		timeoutMs: number,
		options: EngineCallOptions = {},
	): Promise<EngineResult<{ value: unknown }>> {
		if (gone(options.signal)) return failure("aborted", SNIPPET_NOT_RUN);
		const { compileScript } = await loadCompiler();
		if (!isRecord(source) || typeof source.text !== "string")
			return failure("invalid_params", '"script" is the text of the snippet.');
		if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			return failure("invalid_params", '"eval_timeout_ms" is a number of milliseconds above 0.');
		}
		const path = textOf(source.path) ?? "<eval>";
		const compiled = await compileScript({ text: source.text, path }, "eval");
		if (!compiled.ok)
			return failure(
				"diagnostics",
				`The snippet does not typecheck: ${compiled.diagnostics.length} problem(s).`,
				compiled.diagnostics,
			);
		// Nobody waits for the value of a call that was aborted while its snippet compiled.
		if (gone(options.signal)) return failure("aborted", SNIPPET_NOT_RUN);
		return this.runSnippet(compiled.script, timeoutMs, options.signal);
	}

	/**
	 * Runs what a snippet compiled to in a sandbox of its own, answers what it asks of the world, and
	 * stops it at its timeout. The signal of the call ends the snippet the same way.
	 * The sandbox and the command the snippet started read one signal, so whatever ends the snippet
	 * ends the command with it: nothing a snippet started outlives it.
	 */
	private runSnippet(script: CompiledScript, timeoutMs: number, signal?: AbortSignal): Promise<EngineResult<{ value: unknown }>> {
		const controller = new AbortController();
		const own = controller.signal;
		const onError = (): void => undefined;
		let sandbox: SandboxSession;
		try {
			sandbox = startSandbox({
				js: script.js,
				memoryLimitBytes: this.settings.sandboxMemoryMiB * MIB,
				onCall: (call) => void this.snippetCall(call, sandbox, own),
				onIdle: onError,
				onVmEvent: onError,
				signal: own,
				startedAt: this.now(),
			});
		} catch (error) {
			return Promise.resolve(failure("sandbox_error", messageOf(error)));
		}
		let timedOut = false;
		let wasCancelled = false;
		const onCancel = (): void => {
			wasCancelled = true;
			controller.abort(new Error("The user cancelled the call."));
		};
		if (signal !== undefined) {
			signal.addEventListener("abort", onCancel, { once: true });
			if (signal.aborted) onCancel();
		}
		const timer = this.timers.set(() => {
			timedOut = true;
			controller.abort(new Error(`The snippet ran out of its ${timeoutMs} ms.`));
		}, timeoutMs);
		const over = async (answer: () => Promise<EngineResult<{ value: unknown }>>): Promise<EngineResult<{ value: unknown }>> => {
			this.timers.clear(timer);
			signal?.removeEventListener("abort", onCancel);
			await sandbox.close().catch(nothing);
			return answer();
		};
		return sandbox.result.then(
			(result) =>
				over(async () => {
					if (result.ok) return { ok: true, data: { value: result.value } };
					// What ended the snippet is said here: the call was cancelled, and not that it ran out of its time.
					if (wasCancelled) return failure("aborted", SNIPPET_CANCELLED);
					return snippetOutcome(script, result, timedOut);
				}),
			(error) => over(async () => failure("sandbox_error", messageOf(error))),
		);
	}

	/** Answers one request a snippet makes: a read of the workspace, a question to git, a command the user approved, or a note. */
	private async snippetCall(call: CodemodeHostCall, sandbox: SandboxSession, signal: AbortSignal): Promise<void> {
		const request = isRecord(call.args) ? call.args : {};
		const op = textOf(request.op) ?? "";
		const seq = call.id;
		const deliver = (outcome: SandboxOutcome): void => {
			try {
				sandbox.deliver(seq, this.now(), call.id, outcome);
			} catch {
				// A snippet that ended takes no more results.
			}
		};
		const [first, second] = Array.isArray(request.args) ? request.args : [];
		try {
			if (op === "run") {
				const cmd = textOf(request.cmd) ?? "";
				const approval = await this.approveCommand(cmd, request.args);
				if (approval !== "approved") {
					// Where nobody can be asked, the snippet is told that, and not that the user did not approve.
					const mode = this.context()?.mode;
					deliver({
						ok: false,
						code: "Rejected",
						message:
							approval === "declined"
								? "The user did not approve the command."
								: `Nobody can be asked to approve the command ${mode === undefined ? "in this session" : `in ${mode} mode`}, so it did not run. To run it without asking, set autoApprove to true in the subflow settings, or put PI_SUBFLOW_AUTO_APPROVE=1 in the environment.`,
					});
					return;
				}
				const args = Array.isArray(request.args) ? request.args.map(String) : [];
				deliver({
					ok: true,
					value: await runCommand(this.cwdNow, cmd, args, request.opts as RunCommandOptions | undefined, signal),
				});
			} else if (op === "glob") {
				deliver({ ok: true, value: await globFiles(this.cwdNow, textOf(first) ?? "") });
			} else if (op === "read") {
				deliver({ ok: true, value: await readFileIn(this.cwdNow, textOf(first) ?? "") });
			} else if (op === "grep") {
				deliver({ ok: true, value: await grepFiles(this.cwdNow, textOf(first) ?? "", textOf(second)) });
			} else if (op === "git") {
				deliver({ ok: true, value: await gitAnswer(this.cwdNow, request.fn, first, second) });
			} else if (op === "log" || op === "report" || op === "phase" || op === "artifact" || op === "declare") {
				// A snippet keeps no run: what it logs, reports, or declares goes nowhere.
				deliver({ ok: true, value: undefined });
			} else {
				deliver({
					ok: false,
					message: `An eval snippet has args, run, log, files, git, and world.run; it cannot call ${op === "" ? "that" : op}.`,
					code: "Unsupported",
				});
			}
		} catch (error) {
			deliver({ ok: false, message: messageOf(error) });
		}
	}

	/** Asks the user before a snippet runs a command, wherever a user can be asked. Where nobody can be, the answer says so. */
	private async approveCommand(cmd: string, args: unknown): Promise<Approval> {
		if (this.autoApproved()) return "approved";
		const context = this.context();
		if (context === undefined || (context.mode !== "tui" && context.mode !== "rpc") || typeof context.ui.confirm !== "function") {
			return "unasked";
		}
		const line = [cmd, ...(Array.isArray(args) ? args.map(String) : [])].join(" ");
		try {
			return (await context.ui.confirm("Run a command from the workflow snippet?", line)) ? "approved" : "declined";
		} catch {
			return "declined";
		}
	}

	// ---------- The doctor ----------

	/** Checks that the `pi` child, the sandbox, the compiler, git, and the storage directory all work. */
	async doctor(): Promise<DoctorLine[]> {
		const invocation = piInvocation();
		return runDoctor({
			piCommand: this.options.piCommand ?? [invocation.command, ...invocation.prefix],
			sandbox: () => this.sandboxProbe(),
			cwd: this.cwdNow,
			trusted: this.trustedNow,
			storageDir: workflowRoot(this.agentDir, this.options.storageDir ?? this.settings.storageDir),
			rawSettings: this.rawSettings,
		});
	}

	/** Starts a trivial sandbox, checks that it answers, and stops it again. */
	private async sandboxProbe(): Promise<string | undefined> {
		const onError = (): void => undefined;
		const session = startSandbox({
			js: "return 6 * 7;",
			memoryLimitBytes: this.settings.sandboxMemoryMiB * MIB,
			onCall: onError,
			onIdle: onError,
			onVmEvent: onError,
			startedAt: this.now(),
		});
		try {
			const result = await session.result;
			if (!result.ok) throw new Error(result.error.message);
			if (result.value !== 42) throw new Error(`The sandbox answered ${JSON.stringify(result.value)} where 42 was expected.`);
			return undefined;
		} finally {
			await session.close().catch(nothing);
		}
	}

	// ---------- The live panel and the monitor ----------

	/** Shows or hides the live panel for this session; the setting `widget` decides whether it can be shown at all. */
	setPanel(on: boolean): void {
		this.panelRequested = on;
		this.syncPanel();
		this.tellScreens();
	}

	/** Whether the user wants the live panel: `widget off` removes it until `widget on` puts it back. */
	panelWanted(): boolean {
		return this.panelRequested;
	}

	/** Sets the form of the panel: the one run then shows every live item on a line of its own. */
	setPanelExpanded(on: boolean): void {
		// A press of the key that came before this command is behind the user's choice, not after it.
		this.readKeyState();
		if (on === this.panelExpanded) return;
		this.panelExpanded = on;
		this.askRender(true);
	}

	/**
	 * The form of the panel: the one run shows every live item on a line of its own, and `ctrl+o`, the key
	 * of pi that expands its tool output, folds it back. The extension cannot register that key—pi keeps
	 * it for itself—so the panel reads the state of pi instead: a change of it is a press of the key.
	 *
	 * Only a press the panel could see counts, which is why the state is read again when the panel is
	 * shown and when a command sets one of its forms: the key moves while no panel shows, folding pi's
	 * own output, and that press is not the panel's.
	 */
	private panelForm(): boolean {
		const expanded = this.context()?.ui.getToolsExpanded?.();
		if (expanded === undefined) return this.panelExpanded;
		if (this.toolOutputExpanded !== undefined && expanded !== this.toolOutputExpanded) this.panelExpanded = !this.panelExpanded;
		this.toolOutputExpanded = expanded;
		return this.panelExpanded;
	}

	/**
	 * Takes the state of the key that folds the panel as it stands, without counting it as a press: it is
	 * the point a later press is measured from.
	 */
	private readKeyState(): void {
		this.toolOutputExpanded = this.context()?.ui.getToolsExpanded?.();
	}

	/** The timer of the clock: it looks once a second whether a screen needs a new frame. The pulse has a timer of its own, `frame`. */
	private startTicking(): void {
		if (this.tick !== undefined) return;
		this.tick = this.timers.set(() => {
			this.tick = undefined;
			if (this.active.size === 0 && this.monitorRender === undefined) return;
			// What another process of the project did since is a change of what the screens list.
			this.rescanRuns(false);
			// A tick asks for a frame only when a run changed since the last one, or when one still
			// goes and the second moved: only then does a frame differ from the one the screens hold.
			if (this.revision !== this.toldRevision || this.active.size > 0) {
				this.toldRevision = this.revision;
				this.tellScreens();
				this.askRender();
			}
			this.startTicking();
		}, TICK_MS);
	}

	/** Asks pi for a frame, when a run changed, the second moved, or a frame of the pulse is forced. */
	private askRender(force = false): void {
		if (!this.panelShown && this.monitorRender === undefined) return;
		const now = this.now();
		const second = Math.floor(now / 1000);
		if (!force && second === this.renderedSecond && this.revision === this.renderedRevision) return;
		this.renderedSecond = second;
		this.renderedRevision = this.revision;
		// The panel paints the frame it is asked for: its time moves the durations of the steps and the pulse.
		this.panelTime = now;
		try {
			if (this.panelShown) this.requestRender?.();
			// A frame the pulse forces moves the panel alone: the monitor lays its own out on the timer of the clock.
			if (!force) this.monitorRender?.();
		} catch {
			// The terminal belongs to pi.
		}
		this.startFrames();
	}

	/**
	 * Arms the next frame of the pulse while the panel is shown and a glyph of it moves: nothing else
	 * of the panel moves between the seconds, so the timer stops as soon as no glyph would, and
	 * `askRender` arms it again when one starts to move. While the monitor is open the panel is
	 * covered, so no frame of the pulse is asked for either.
	 */
	private startFrames(): void {
		if (this.frame !== undefined || !this.panelShown || this.monitorRender !== undefined || !this.animates()) return;
		this.frame = this.timers.set(() => {
			this.frame = undefined;
			if (!this.panelShown || !this.animates()) return;
			this.askRender(true);
		}, PULSE_MS);
	}

	/**
	 * Whether a glyph of the panel moves between the seconds, so that the pulse has to ask for the
	 * next frame. `pulses` answers from what the panel draws: a step that works. The line that names a
	 * run holds a word and no glyph, and nothing moves while every step is paused, waiting, or
	 * settled, so no frame is asked for.
	 */
	private animates(): boolean {
		return pulses(this.panelViews());
	}

	/** Tells every screen that follows the runs, as the monitor does. */
	private tellScreens(): void {
		for (const screen of this.screens) safe(screen, undefined);
	}

	private syncPanel(): void {
		this.showPanel(this.panelRequested && this.settings.widget && this.active.size > 0 && !this.closing);
	}

	private showPanel(on: boolean): void {
		if (on === this.panelShown) return;
		const context = this.context();
		const ui = context?.ui;
		if (!on) {
			this.panelShown = false;
			this.requestRender = undefined;
			// The key is noted as it stands now, so a press made while nothing shows is not replayed later.
			this.readKeyState();
			if (this.frame !== undefined) {
				this.timers.clear(this.frame);
				this.frame = undefined;
			}
			try {
				ui?.setWidget?.(PANEL_KEY, undefined);
			} catch {
				// The UI belongs to pi.
			}
			return;
		}
		if (context?.mode !== "tui" || ui?.setWidget === undefined) return;
		// The state of the key the panel follows is taken as it stands now: a press made while it was
		// hidden folded pi's output, not the panel.
		this.readKeyState();
		const panel = livePanelFactory(this.panelSource);
		ui.setWidget(PANEL_KEY, (tui, theme) => {
			// The panel reads no clock and keeps no timer: the engine asks for its frames through the terminal.
			const terminal = (tui as TuiSource).terminal;
			this.panelRows = () => terminal.rows;
			this.requestRender = () => tui.requestRender();
			return panel(tui as TUI, theme);
		});
		this.panelShown = true;
		this.renderedRevision = -1;
		this.askRender();
	}

	/** The active runs with their views, made again with the current time whenever a run changed or the second did. */
	private panelViews(): readonly PanelRun[] {
		const now = this.now();
		const second = Math.floor(now / 1000);
		if (this.panelRevision === this.revision && this.panelSecond === second) return this.panelRuns;
		this.panelRevision = this.revision;
		this.panelSecond = second;
		this.panelTime = now;
		this.panelRuns = [...this.active.values()].map(({ record }) => panelRunOf(record, now));
		return this.panelRuns;
	}

	/**
	 * Every run known as the monitor lists it, made again only when a run changed, or when a second
	 * passed over a run whose time moves: what a summary of a run that settled shows does not move
	 * with the clock, so a workspace at rest makes no new list for a frame. The same array is handed
	 * out until then, so the monitor keeps the frame it has instead of laying one out again.
	 */
	private monitorViews(): readonly RunSummary[] {
		// The runs directory is read again, at most once a second, so that the list is of the project as it stands.
		this.rescanRuns(false);
		const now = this.now();
		const stamp = `${this.revision}:${this.active.size > 0 ? Math.floor(now / 1000) : "-"}`;
		if (stamp === this.monitorStamp) return this.monitorRuns;
		this.monitorStamp = stamp;
		this.monitorRuns = [...this.known.values()].map((record) => runSummary(record, now));
		return this.monitorRuns;
	}

	/** Whether a run still goes, so what the monitor shows of it moves with the clock. */
	private stillGoes(record: RunRecord): boolean {
		return record.status === "running" || record.status === "paused";
	}

	/** The monitor snapshot of one run, made again only when a run changed, or when a second passed while it still goes. */
	private monitorViewOf(runId: string): MonitorSnapshot | undefined {
		const record = this.known.get(runId);
		if (record === undefined) return undefined;
		const now = this.now();
		const stamp = `${this.revision}:${this.stillGoes(record) ? Math.floor(now / 1000) : "-"}`;
		const held = this.monitorSnapshots.get(runId);
		if (held !== undefined && held.stamp === stamp) return held.view;
		const view = monitorSnapshotOf(record, now);
		this.monitorSnapshots.set(runId, { stamp, view });
		return view;
	}

	/** Opens the monitor in the terminal UI; what it closes with is put in the editor for the main agent to act on. */
	async openMonitor(): Promise<void> {
		const context = this.context();
		if (context?.mode !== "tui" || typeof context.ui.custom !== "function") return;
		// While the monitor is open its tick goes on, with a run of this engine or without: each tick
		// reads the runs of the project again, so that what another process does reaches the list.
		this.startTicking();
		const monitor = monitorFactory(this.monitor);
		let action: MonitorAction | undefined;
		try {
			action = await context.ui.custom<MonitorAction | undefined>((tui, theme, keys, done) => {
				this.monitorRender = () => tui.requestRender();
				return monitor(tui as TuiSource, theme, keys, done);
			});
		} catch {
			action = undefined;
		} finally {
			this.monitorRender = undefined;
		}
		if (action === undefined) return;
		try {
			context.ui.setEditorText?.(actionText(action));
		} catch {
			// The editor belongs to pi.
		}
	}

	/**
	 * What becomes of a stop, a pause, or a resume the monitor asked for. The monitor shows no answer of
	 * its own, so a refusal is told to the user, and so is a stop that discarded the run because nothing
	 * drove it; a stop, a pause, or a resume that went through shows in the list itself.
	 */
	private fromMonitor(asked: Promise<CoreResult<{ runId: string; stopReason?: StopReason }>>): void {
		void asked.then(
			(answer) => {
				if (!answer.ok) this.notify(answer.message, "warning");
				else if (answer.data.stopReason === "discard") {
					const { runId } = answer.data;
					const name = this.known.get(runId)?.name;
					this.notify(
						`Run ${name === undefined ? runId : `"${name}" (${runId})`} is discarded: nothing drove it, so nothing was stopped.`,
					);
				}
			},
			(error: unknown) => this.notify(messageOf(error), "warning"),
		);
	}

	// ---------- The RPC surface ----------

	/** Starts a run in the background. The server asked the user through `confirm` before, unless `autoApprove` applies. */
	async spawn(params: SpawnParams): Promise<CoreResult<{ runId: string; status: "running" }>> {
		return asCore(await this.spawnRun(params));
	}

	private async spawnRun(params: SpawnParams): Promise<EngineResult<{ runId: string; status: "running" }>> {
		// The place is taken before the first await, as every call that may start a run does. The one the
		// approval held was given back when it ended: an approval may never be followed by its spawn.
		const place = this.takePlace();
		try {
			const spot = spotOf(params);
			const held = this.approved.get(spot);
			this.approved.delete(spot);
			const ready: EngineResult<Prepared> =
				held !== undefined && held.kind === "spawn" ? { ok: true, data: held.prepared } : await this.prepareSpawn(params, place);
			if (!ready.ok) return ready;
			const started = await this.launch(ready.data, false, undefined, place);
			return started.ok ? { ok: true, data: { runId: started.data.runId, status: "running" } } : started;
		} finally {
			this.giveBack(place);
		}
	}

	/** Amends a run: a new script, new settings, or both. */
	async update(params: UpdateParams): Promise<CoreResult<{ runId: string; status: RunStatus }>> {
		return asCore(await this.updateRun(params));
	}

	private async updateRun(params: UpdateParams): Promise<EngineResult<{ runId: string; status: RunStatus }>> {
		const place = this.takePlace();
		try {
			const spot = spotOf(params);
			const held = this.approved.get(spot);
			this.approved.delete(spot);
			const ready: EngineResult<AmendReady> =
				held !== undefined && held.kind === "update" ? { ok: true, data: held.ready } : await this.prepareUpdate(params, place);
			if (!ready.ok) return ready;
			if (ready.data.inPlace !== undefined) return { ok: true, data: ready.data.inPlace };
			if (ready.data.ready === undefined) return failure("invalid_params", "The run cannot be amended.");
			return await this.commitAmend({ predecessor: ready.data.predecessor, ready: ready.data.ready }, "user", place);
		} finally {
			this.giveBack(place);
		}
	}

	/** The approval rule for the RPC server: the same rules as the tools, asked before `spawn` and `update`. */
	async confirm(request: {
		method: "spawn" | "update";
		params: SpawnParams | UpdateParams;
	}): Promise<boolean | { code: string; message: string }> {
		if (this.autoApproved()) return true;
		const params = request.params;
		// While the user is asked, the call holds the place of the run it may start. It is
		// given back when the approval ends: the spawn or the update that follows takes a place of its own,
		// since an approval may never be followed by its call.
		const place = this.takePlace();
		try {
			if (request.method === "update") {
				const ready = await this.prepareUpdate(params as UpdateParams, place);
				if (!ready.ok) return { code: ready.code, message: ready.message };
				// A retune of the concurrency changes nothing the user is asked about, so it needs no approval.
				if (ready.data.inPlace !== undefined) return true;
				if (ready.data.ready === undefined) return { code: "invalid_params", message: "The run cannot be amended." };
				const spot = spotOf(params);
				this.approved.set(spot, { kind: "update", ready: ready.data });
				const decision = await this.approve(
					ready.data.ready.plan,
					`the amend of run "${ready.data.predecessor.id}"`,
					ready.data.ready.definitions,
				);
				const ok = decision.approval === "approved";
				// The model and the thinking level the user picked go on the prepared run before `update` takes it from the held entry.
				if (ok) this.applyOverrides(ready.data.ready, decision);
				// A refused amend keeps nothing: only an approval holds its prepared entry until `update` takes it.
				if (!ok) this.approved.delete(spot);
				return ok;
			}
			const ready = await this.prepareSpawn(params as SpawnParams, place);
			if (!ready.ok) return { code: ready.code, message: ready.message };
			const spot = spotOf(params);
			this.approved.set(spot, { kind: "spawn", prepared: ready.data });
			const decision = await this.approve(ready.data.plan, `the run "${ready.data.record.name}"`, ready.data.definitions);
			const ok = decision.approval === "approved";
			// The model and the thinking level the user picked go on the prepared run before `spawn` takes it from the held entry.
			if (ok) this.applyOverrides(ready.data, decision);
			if (!ok) this.approved.delete(spot);
			return ok;
		} finally {
			this.giveBack(place);
		}
	}

	/** What an RPC `spawn` starts, in the words of the tools; `delegate.ts` validates the tasks. `place` is the place the call holds for the run. */
	private async prepareSpawn(params: SpawnParams, place?: Place): Promise<EngineResult<Prepared>> {
		if (!isRecord(params)) return failure("invalid_params", "The params of a spawn are an object with a kind.");
		const unknown = Object.keys(params).filter((field) => !SPAWN_FIELDS.has(field));
		if (unknown.length > 0) return failure("invalid_params", `These are not fields of a spawn: ${unknown.join(", ")}.`);
		const limits = this.readLimits(rpcLimits(params));
		if (!limits.ok) return failure("invalid_params", limits.message);
		const options: RunOptions = {
			maxConcurrency: params.max_concurrency as number | undefined,
			subagentModel: (params.subagent_model !== undefined ? params.subagent_model : params.subagentModel) as
				| string
				| null
				| undefined,
			mcp: params.mcp as boolean | undefined,
		};
		if (params.kind === "script") {
			const origin: ScriptOrigin =
				params.script !== undefined
					? {
							kind: "script",
							text: params.script as string,
							...(params.args === undefined ? {} : { args: params.args as Record<string, unknown> }),
						}
					: params.path !== undefined
						? {
								kind: "path",
								path: params.path as string,
								...(params.args === undefined ? {} : { args: params.args as Record<string, unknown> }),
							}
						: {
								kind: "saved",
								name: params.saved as string,
								...(params.args === undefined ? {} : { args: params.args as Record<string, unknown> }),
							};
			return this.prepare({ name: textOf(params.name) ?? "Workflow", origin, options, limits: limits.data }, {}, place);
		}
		if (params.kind === "delegate") {
			return this.prepareDelegation(
				{ tasks: params.tasks as DelegateTask[], ...(params.mode === undefined ? {} : { mode: params.mode as DelegateMode }) },
				{ name: textOf(params.name), limits: limits.data },
				place,
			);
		}
		return failure("invalid_params", 'kind is "script" or "delegate".');
	}

	/** What an RPC `update` amends, in the words of the tools. `place` is the place the call holds for the successor. */
	private async prepareUpdate(params: UpdateParams, place?: Place): Promise<EngineResult<AmendReady>> {
		if (!isRecord(params)) return failure("invalid_params", "The params of an update are an object with a runId.");
		const unknown = Object.keys(params).filter((field) => !UPDATE_PARAMS.has(field));
		if (unknown.length > 0) return failure("invalid_params", `These are not fields of an update: ${unknown.join(", ")}.`);
		const settings = params.settings ?? {};
		if (!isRecord(settings)) return failure("invalid_params", '"settings" is an object.');
		const unknownSettings = Object.keys(settings).filter((field) => !UPDATE_FIELDS.has(field));
		if (unknownSettings.length > 0)
			return failure("invalid_params", `These are not settings of an update: ${unknownSettings.join(", ")}.`);
		const limits = this.readLimits(rpcLimits(settings));
		if (!limits.ok) return failure("invalid_params", limits.message);
		const origin: ScriptOrigin | undefined =
			params.script !== undefined
				? { kind: "script", text: params.script }
				: params.path !== undefined
					? { kind: "path", path: params.path }
					: undefined;
		// Only the settings the call gives: an amend that carries nothing but a concurrency
		// retunes a running run in place, and that answer turns on the keys it holds.
		// `??` would read an explicit null as an absence, and a null subagent model names the session's.
		const maxConcurrency = settings.max_concurrency !== undefined ? settings.max_concurrency : settings.maxConcurrency;
		const subagentModel = settings.subagent_model !== undefined ? settings.subagent_model : settings.subagentModel;
		return this.prepareAmend(
			{
				runId: params.runId,
				origin,
				options: {
					...(maxConcurrency !== undefined ? { maxConcurrency: maxConcurrency as number } : {}),
					...(subagentModel !== undefined ? { subagentModel: subagentModel as string | null } : {}),
					...(settings.mcp !== undefined ? { mcp: settings.mcp as boolean } : {}),
				},
				limits: Object.keys(limits.data).length === 0 ? undefined : limits.data,
			},
			place,
		);
	}

	/** The last messages of the session of one subagent, oldest first; nothing when the run keeps no such session. */
	transcript(runId: string, agent: string | undefined, lines: number): TranscriptView["lines"] {
		const record = this.known.get(runId);
		if (record === undefined) return [];
		const chosen =
			record.agents.find((candidate) => candidate.key === agent) ??
			(agent === undefined ? undefined : record.agents.find((candidate) => candidate.name === agent)) ??
			(agent === undefined && record.agents.length === 1 ? record.agents[0] : undefined);
		if (chosen === undefined) return [];
		const directory = this.directoryOf(record);
		const recorded = chosen.sessionFile === undefined ? undefined : join(directory, chosen.sessionFile);
		const path = this.sessionPath(record.id, chosen.key, join(directory, "sessions"), recorded);
		return path === undefined ? [] : this.tails.tail(`${record.id}\n${chosen.key}`, path, Math.max(1, Math.floor(lines) || 1));
	}

	/**
	 * The file a transcript is read from: the one the record names while it is there, and else the
	 * newest session of the agent, which is pinned until it is gone and re-listed once a second so
	 * a session the run writes later takes the pin. Only the file a transcript can come from is
	 * looked at, so a frame of the monitor does not list the sessions of a run and stat every file
	 * in them for the one agent it follows.
	 */
	private sessionPath(runId: string, key: string, sessions: string, recorded: string | undefined): string | undefined {
		if (recorded !== undefined) {
			try {
				statSync(recorded);
				return recorded;
			} catch {
				// The file the record names is gone: the newest one left takes its place, as it did.
			}
		}
		const at = `${runId}\n${key}`;
		const held = this.sessionFiles.get(at);
		if (held !== undefined) {
			let heldAt: number;
			let heldIno: number;
			try {
				const stats = statSync(held.path);
				heldAt = stats.mtimeMs;
				heldIno = stats.ino;
			} catch {
				// The file the pin held is gone, and the tail it fed is stale with it: a file written
				// back under the same name can carry the inode the delete freed, and the tail would
				// grow it from where the old read stopped. The tail goes with the pin.
				this.sessionFiles.delete(at);
				this.tails.forget(at);
				return this.pinNewestSession(at, sessions, key);
			}
			// The pin stands in for a session file the record never named (a run resumed before its
			// first write, or one a crash cut short), and nothing else watches the directory, so a
			// session the run writes later would stay unseen for the rest of the pi session while
			// the pin lived. So the pin is refreshed, not kept forever: the monitor reads the
			// transcript once a frame, and a frame comes at most once a second (TICK_MS), so the
			// re-scan rides that path throttled to one a second — a readdir over the run's one
			// directory, and only while a pin is held, for a run whose record names a live file
			// never reaches this branch. The pin does not outlive the run: its settle drops it, and
			// the first view after that lists the directory once more — the newer session shows up
			// while the run still goes, for a settled run draws no frames to re-scan in.
			const now = this.now();
			if (now - held.scannedAt >= TICK_MS) {
				let path = held.path;
				const found = newestSession(sessions, key);
				// A different file takes the pin over when it is at least as new as the pin and not
				// the pinned inode again: a session the run wrote in the same millisecond as the
				// pin's last write has to take over, while one that stats the same is the pin, which
				// leaves it alone. Within one scan the ranking stays strictly newer, so ties keep
				// the file the listing found first.
				if (found !== undefined && found !== held.path) {
					try {
						const stats = statSync(found);
						if (stats.mtimeMs >= heldAt && stats.ino !== heldIno) path = found;
					} catch {
						// A file that left between the scan and its stat is nobody's session: the pin stays.
					}
				}
				this.sessionFiles.set(at, { path, scannedAt: now });
				return path;
			}
			return held.path;
		}
		return this.pinNewestSession(at, sessions, key);
	}

	/** Lists the sessions of the run once and pins the newest, with the time of the scan. */
	private pinNewestSession(at: string, sessions: string, key: string): string | undefined {
		const found = newestSession(sessions, key);
		if (found !== undefined) this.sessionFiles.set(at, { path: found, scannedAt: this.now() });
		return found;
	}

	/** Adds what one turn of the main agent consumed, which `cost` reports next to what the subagents spent. */
	noteParentTurn(usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } }): void {
		this.parentUsage.input += usage.input;
		this.parentUsage.output += usage.output;
		this.parentUsage.cacheRead += usage.cacheRead;
		this.parentUsage.cacheWrite += usage.cacheWrite;
		this.parentUsage.cost += usage.cost.total;
		this.parentUsage.turns += 1;
	}

	/**
	 * Takes that the model of the session changed, as `model_select` tells it after `/model` or a cycling
	 * of the models: a run or a delegation that starts from now and names no model uses it. One that
	 * started before keeps the model its record names.
	 */
	noteModel(model: { provider: string; id: string } | undefined): void {
		if (model === undefined) return;
		this.session.model = `${model.provider}/${model.id}`;
		if (this.contextNow !== undefined) this.contextNow.model = this.session.model;
	}

	/** Takes that the thinking level of the session changed, as `thinking_level_select` tells it: the asks that start from now take it as their default. */
	noteThinking(level: unknown): void {
		if (level === undefined) return;
		this.session.thinking = String(level);
		if (this.contextNow !== undefined) this.contextNow.thinking = this.session.thinking;
	}
}

/** Makes the engine of a session: the one object that starts, looks at, and changes every run. */
export function createEngine(pi: EnginePi, options: EngineOptions = {}): Engine {
	return new SessionEngine(pi, options);
}

/** What keeps a subscription to the event bus alive for the life of the runtime, as `trackEventBusSubscription` does. */
type SubscriptionKeeper = (unsubscribe: () => void) => () => void;

/** What a tool or a command is told while no session has started. */
const NO_SESSION = "pi-subflow is not ready: the session has not started yet.";
/** What a tool or a command is told while the extension is disabled. */
const DISABLED = "pi-subflow is disabled: `enabled` is false in the `subflow` settings.";

/**
 * The engine of a session as the tools, the commands, and the handlers of the extension see it.
 * pi lets an extension do nothing but register while it is loaded: every action method of its
 * runtime throws until the extension is loaded, and making the engine reads the settings. So the
 * engine is made when the session starts. Until then a tool or a command that is called throws
 * one message, which both turn into a failing answer, and a handler does nothing.
 */
class EngineSlot {
	private current: SessionEngine | undefined;
	/** What a call fails with while there is no engine. */
	private refusal = NO_SESSION;
	/** The engine a tool or a command calls: the one the session made, and a throw while there is none. */
	readonly engine: Engine = new Proxy({} as Engine, {
		get: (_target, name) => {
			const current = this.current;
			if (current === undefined) throw new Error(this.refusal);
			const member: unknown = Reflect.get(current, name, current);
			return typeof member === "function" ? member.bind(current) : member;
		},
	});

	/** The engine the session made. */
	get made(): SessionEngine | undefined {
		return this.current;
	}

	/**
	 * Makes the engine when the session starts, and gives it. A session that starts again keeps the
	 * engine it has, which adopts it. The extension disabled by its settings has none.
	 */
	open(make: () => SessionEngine): SessionEngine | undefined {
		if (this.current !== undefined) return this.current;
		const engine = make();
		if (!engine.settings.enabled) {
			this.refusal = DISABLED;
			return undefined;
		}
		this.current = engine;
		return engine;
	}
}

/**
 * What pi loads. In the child of a subagent it registers nothing, so a child never starts runs of its
 * own. Elsewhere it only registers, because pi lets an extension do nothing else while it is loaded:
 * the five tools, `/subflow`, `/workflow`, `/goal`, `/agent`, the cards, and the handlers of the session. They all close
 * over an engine that `session_start` makes, which is also when the RPC server and the panel come.
 */
export default function registerWorkflowExtension(pi: ExtensionAPI): void {
	registerWorkflowExtensionWith(pi);
}

/** What the default export does, with what a test changes: the runner, the storage directory, the clock, and the timers. */
export function registerWorkflowExtensionWith(pi: ExtensionAPI, options: EngineOptions = {}): void {
	if (process.env[CHILD_ENV] === "1") return;
	const slot = new EngineSlot();
	registerTools(pi, slot.engine);
	registerSubflowCommand(pi, slot.engine);
	registerWorkflowCommand(pi, slot.engine);
	registerGoalCommand(pi, slot.engine);
	registerAgentCommand(pi, slot.engine);
	registerCardRenderers(pi);
	pi.on("session_start", async (event, ctx) => {
		const engine = slot.open(() => new SessionEngine(pi, options));
		if (engine === undefined) return;
		// The runtime is replaced at a reload: what listens to the bus of the old one is released with it.
		const keep = keeperOf(pi, ctx);
		// The server listens at once and announces once the session is known: the engine has its session only
		// from `start`, which adopts it, and the announcement names it.
		const server = createRpcServer(engine, pi.events, {
			autoApprove: () => engine.settings.autoApprove,
			announce: false,
		});
		keep(() => server.dispose());
		try {
			await engine.start(event.reason, contextOf(ctx));
		} finally {
			server.announce();
		}
	});
	pi.on("session_shutdown", async () => {
		await slot.made?.shutdown();
	});
	// A compaction is a moment no notice may interrupt: pi is summarizing, and `/compact` has just
	// aborted the main turn. The engine holds them until it ends, then says again what a manual one
	// may have stranded: a question or a hole whose announcement went out before it.
	pi.on("session_before_compact", (event) => {
		slot.made?.beginCompaction(event.reason);
	});
	pi.on("session_compact", () => {
		slot.made?.endCompaction();
	});
	pi.on("session_compact_failed", () => {
		slot.made?.endCompaction();
	});
	// The model and the thinking level are read when the session starts, and a change of either is no
	// new session: `/model` and the keybinding of the thinking level only tell of it here.
	pi.on("model_select", (event) => {
		slot.made?.noteModel(event.model);
	});
	pi.on("thinking_level_select", (event) => {
		slot.made?.noteThinking(event.level);
	});
	// What the main agent itself spent, which `cost` reports as the parent.
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role === "assistant" && message.usage !== undefined) slot.made?.noteParentTurn(message.usage);
	});
}

/** How a subscription is kept alive, where pi offers it: on the context, or on the object it handed the extension. */
function keeperOf(pi: ExtensionAPI, ctx: ExtensionContext): SubscriptionKeeper {
	const candidates: Array<{ trackEventBusSubscription?: SubscriptionKeeper }> = [ctx as never, pi as never];
	const found = candidates.find((holder) => typeof holder.trackEventBusSubscription === "function");
	return found?.trackEventBusSubscription?.bind(found) ?? ((unsubscribe: () => void) => unsubscribe);
}

// ---------- Helpers without the engine ----------

/** A mebibyte. */
const MIB = 1024 * 1024;
/** The params an RPC `update` takes. */
const UPDATE_PARAMS: ReadonlySet<string> = new Set(["runId", "script", "path", "settings"]);

/** Reads and parses one definition file; nothing when no file is there, and the reason when one cannot be used. */
function readDefinition(path: string, name: string, scope: AgentDefinitionScope): AgentDefinitionEntry | undefined {
	let content: string;
	try {
		if (!statSync(path).isFile()) return undefined;
		content = readFileSync(path, "utf8");
	} catch (error) {
		return isMissing(error) ? undefined : { name, path, scope, reason: `the file cannot be read: ${messageOf(error)}` };
	}
	return parseAgentDefinition(content, name, path, scope);
}

/** Whether an error says that a path is not there. */
function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** What the driver reads in the definition file of an agent. */
function definitionView(found: AgentDefinition): AgentDefinitionView {
	return {
		systemPrompt: found.systemPrompt,
		path: found.path,
		...(found.tools === undefined ? {} : { tools: [...found.tools] }),
		...(found.model === undefined ? {} : { model: found.model }),
		...(found.thinking === undefined ? {} : { thinking: found.thinking }),
		...(found.mcp === undefined ? {} : { mcp: found.mcp }),
		...(found.maxToolCalls === undefined ? {} : { maxToolCalls: found.maxToolCalls }),
		...(found.context === undefined ? {} : { context: found.context }),
		...(found.label === undefined ? {} : { label: found.label }),
	};
}

/** The names of runs with their ids, as one text. */
function names(records: readonly RunRecord[]): string {
	return records.map((record) => `${record.name} (${record.id})`).join(", ");
}

/** One line of the dialog that lists the interrupted runs: name, id, last phase, age, and spend. */
function interruptedLine(found: InterruptedRun, now: number): string {
	const { run, interruptedAt } = found;
	// The phase the run was in: the active one, or the last one it entered when none is active any more.
	const entered = [...run.phaseStates].reverse().find((state) => state.state !== "pending");
	const phase = entered === undefined ? "none started" : (run.phases[entered.index]?.name ?? "none started");
	const minutes = Math.max(0, Math.round((now - interruptedAt) / 60_000));
	return `- ${run.name} (${run.id}): last phase ${phase}, interrupted ${minutes} minute(s) ago, ${run.usage.cost.toFixed(4)} USD spent`;
}

/** The label of a delegation: what its one task is, or how many tasks it has. */
function delegationName(tasks: readonly DelegateTask[]): string {
	if (tasks.length === 1) return `Delegate: ${firstLine(tasks[0].task).slice(0, 80) || "one task"}`;
	return `Delegate: ${tasks.length} tasks`;
}

/** The record a new run holds for a subagent of its predecessor: its identity, to continue where it was. */
function carried(agent: AgentRecord): AgentRecord {
	return { key: agent.key, name: agent.name, asks: 0, state: "idle" };
}

/** Checks the arguments of a run against what its script declares, with the defaults filled in. */
function checkArgs(metadata: SavedMetadata | undefined, values: unknown): Checked<Record<string, unknown>> {
	if (metadata?.args === undefined) return { ok: true, data: isRecord(values) ? { ...values } : {} };
	const checked = validateSavedArgs(metadata, values);
	return checked.ok
		? { ok: true, data: checked.args }
		: { ok: false, message: checked.problems.join(" "), problems: checked.problems };
}

/** Whether a path lies inside a directory. */
function inside(directory: string, path: string): boolean {
	const rel = relative(directory, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Whether a run has nothing left to discard: every run that is over but one that was stopped as interrupted, which `discardRun` takes, as the dialog of a session start does. */
function beyondDiscard(record: RunRecord): boolean {
	return isSettled(record.status) && !(record.status === "stopped" && record.stopReason === "interrupted");
}

/** What the answer of an amend that failed says of the predecessor that gave way to it: where it stands, and what can be done with it. */
function gaveWay(id: string, status: RunStatus): string {
	const stood = status === "stopped" ? "stopped again, as the amend left it" : status;
	return ` Run ${id}, which was to be replaced, is ${stood}: ${status === "stopped" ? "resume it, or amend it anew" : "amend it anew"}.`;
}

/** Whether options carry nothing but a concurrency, which retunes a running run in place. */
function retunesOnly(options: RunOptions | undefined): boolean {
	return isRecord(options) && Object.keys(options).length === 1 && options.maxConcurrency !== undefined;
}

/** Highlights the script as pi does, and shows it plain wherever pi has no theme yet. */
function plainHighlight(code: string, lang: string): readonly string[] {
	try {
		return highlightCode(code, lang);
	} catch {
		return code.split("\n");
	}
}

/** The plan of a run as the lines of a confirmation that has no dialog of its own. */
function planText(plan: PlanView, definitions: readonly string[]): string {
	const none = "none";
	const chosen = plan.modelOverride !== undefined;
	return [
		`Run "${plan.name}" from ${plan.source.label === "" ? plan.source.kind : plan.source.label}.`,
		`Phases: ${plan.phases.map((phase) => phase.name).join(", ") || none}.`,
		`Agents: ${plan.agents}; asks: ${plan.asks}; commands: ${plan.commands}.`,
		`Agent definitions: ${definitions.join(", ") || none}.`,
		`Model: ${
			effectiveModel(plan) === "" ? "the model of the session" : effectiveModel(plan)
		}${chosen ? ", chosen by the user for every subagent over what the script and the definitions name" : ""}; thinking: ${
			effectiveThinking(plan) === "" ? "the level pi gives the model" : effectiveThinking(plan)
		}${plan.thinkingOverride === undefined ? "" : ", chosen by the user for every subagent"}; concurrency: ${plan.maxConcurrency}; MCP: ${plan.mcp ? "on" : "off"}.`,
		...plan.models.map((entry) => {
			const by = entry.source === "script" ? "the script" : `the definition ${entry.name}`;
			return `Model named by ${by}: ${entry.model}${chosen ? ", overridden" : ""}.`;
		}),
		...plan.definitions.flatMap((definition) =>
			definition.thinking === undefined
				? []
				: [
						`Thinking named by the definition ${definition.name}: ${definition.thinking}${
							plan.thinkingOverride === undefined ? "" : ", overridden"
						}.`,
					],
		),
		`Tools: ${plan.tools.join(", ") || none}.`,
		`Budgets: timeout ${plan.budgets.timeout.limit === undefined ? none : formatDuration(plan.budgets.timeout.limit)}; tool calls ${
			plan.budgets.toolCalls.limit === undefined ? none : plan.budgets.toolCalls.limit
		}; cost ${plan.budgets.cost.limit === undefined ? none : `${formatUsd(plan.budgets.cost.limit)} USD`}.`,
		...plan.warnings.map((warning) => `Warning: ${warning}`),
	].join("\n");
}

/** The key an approved RPC request is kept under, from its confirmation to the call that starts it. */
function spotOf(params: unknown): string {
	return JSON.stringify(params) ?? "";
}

/** The limits an RPC request names, in the words of the tools or in those of the record. */
function rpcLimits(params: Record<string, unknown>): Record<string, unknown> {
	return {
		timeoutMs: params.timeout_ms ?? params.timeoutMs,
		maxToolCalls: params.max_tool_calls ?? params.maxToolCalls,
		maxCost: params.max_cost ?? params.maxCost,
	};
}

/** What git answers a script. */
async function gitAnswer(workspace: string, fn: unknown, first: unknown, second: unknown): Promise<unknown> {
	if (fn === "changedFiles") return gitChangedFiles(workspace, textOf(first));
	if (fn === "diff") return gitDiff(workspace, textOf(first), textOf(second));
	if (fn === "status") return gitStatus(workspace);
	return gitLog(workspace, typeof first === "number" ? first : undefined);
}

/** What a snippet ended in, as the engine answers it. */
async function snippetOutcome(
	script: CompiledScript,
	result: CodemodeResult,
	timedOut: boolean,
): Promise<EngineResult<{ value: unknown }>> {
	// The only place a snippet's failure is mapped back to its script; the load is shared with the compile above it.
	const { mapLocation } = await loadCompiler();
	if (result.ok) return { ok: true, data: { value: result.value } };
	const { error } = result;
	if (timedOut || error.kind === "timeout") return failure("timeout", error.message);
	if (error.kind === "aborted") return failure("aborted", error.message);
	if (error.kind === "script") {
		const at = /:(\d+):(\d+)/.exec(error.stack ?? "");
		const located = at === null ? undefined : mapLocation(script, Number(at[1]), Number(at[2]));
		return failure("eval_failed", error.message, {
			name: textOf(error.name) ?? "Error",
			message: error.message,
			...(located === undefined ? {} : { location: `${located.line}:${located.column}` }),
		});
	}
	return failure("sandbox_error", error.message);
}

/** One active run as the live panel draws it: its views, its questions not answered, and its holes that wait. */
function panelRunOf(record: RunRecord, now: number): PanelRun {
	const snapshot = runSnapshot(record, now);
	const pending = new Set(record.questions.filter(isPending).map((question) => question.id));
	const waiting = new Set(record.holes.filter((hole) => hole.status === "waiting").map((hole) => hole.id));
	return {
		summary: runSummary(record, now),
		phases: snapshot.phases,
		steps: snapshot.steps,
		logs: snapshot.logs,
		questions: snapshot.questions.filter((question) => pending.has(question.id)),
		holes: snapshot.holes.filter((hole) => waiting.has(hole.id)),
	};
}

/** One run with everything the monitor shows of it: the snapshot and the presets its reported items feed. */
function monitorSnapshotOf(record: RunRecord, now: number): MonitorSnapshot {
	const latest = new Map<string, ArtifactRecord>();
	for (const artifact of record.artifacts) {
		if (!PRESETS.has(artifact.kind)) continue;
		const seen = latest.get(artifact.id);
		if (seen === undefined || artifact.version > seen.version) latest.set(artifact.id, artifact);
	}
	return {
		...runSnapshot(record, now),
		presets: [...latest.values()].map((artifact) => ({
			id: artifact.id,
			kind: artifact.kind as PresetView["kind"],
			title: artifact.title,
			spec: isRecord(artifact.spec) ? { ...artifact.spec } : {},
			items: record.reports.filter((report) => report.tag === artifact.id).map((report) => report.item),
		})),
	};
}

/** What the monitor closed with, as a text for the editor: the main agent makes the tool call. */
function actionText(action: MonitorAction): string {
	if (action.kind === "steer") {
		return `Steer the subagent ${action.agent} of the run "${action.runName}" (${action.runId}): call workflow_steer with the message: ${action.text}`;
	}
	if (action.kind === "reply") {
		return `Answer the subagent ${action.agent} of the run ${action.runId}: call workflow_reply with action "answer" for question ${action.questionId}, with the message: ${action.text}`;
	}
	return `Fill the hole ${action.holeId} of the run (${action.runId}), which is at ${action.path}:${action.line}: call workflow_reply with action "fill_hole" and a script. ${action.text}`;
}

/**
 * The newest session file of a subagent in the sessions of a run, read without waiting. The naming
 * and the choice of the newest file are the same as in the child's `findSessionFile`: only the IO
 * differs, because the UI cannot wait for it. Both wrappers call `newestSessionPath`.
 */
function newestSession(directory: string, key: string): string | undefined {
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return undefined;
	}
	const candidates: { name: string; modifiedAt: number }[] = [];
	for (const name of names) {
		try {
			const stats = statSync(join(directory, name));
			if (stats.isFile()) candidates.push({ name, modifiedAt: stats.mtimeMs });
		} catch {
			// A file that left meanwhile is nobody's session.
		}
	}
	return newestSessionPath(directory, key, candidates);
}
