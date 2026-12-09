/**
 * Records that every module of the extension shares: the state of a run and its phases, steps,
 * agents, artifacts, holes, and questions.
 *
 * `RunRecord` is the single source of truth for a run and is persisted as `run.json`. The terminal
 * reads it through view models and never mutates it. This module has no imports so every other
 * module can depend on it.
 */

/** Whether a run is going, is held by a pause, has settled, or was replaced by an amend. */
export type RunStatus = "running" | "paused" | "completed" | "errored" | "stopped" | "superseded";

/**
 * Why a run stopped before it completed. `discard` marks an interrupted run that the user chose
 * not to resume.
 */
export type StopReason = "user" | "model" | "interrupted" | "provider" | "budget" | "discard";

/** Token, cost, and turn totals: of one ask while it runs, of the whole run once summed. */
export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

/** A node of the phase graph the analyzer inferred from the phase markers of the script. */
export interface PhaseNode {
	/** Index of the phase marker, in order of first appearance in the script. */
	index: number;
	name: string;
	/** Indices of the phases that can follow this one. */
	successors: number[];
	/** Steps the phase owns that are asks. */
	asks: number;
	/** Steps the phase owns that are `world.run` commands. */
	commands: number;
	/** The last marker of the phase sits in a loop body and has an edge back to the body's first marker. */
	loop: boolean;
}

/** The state of one phase while a run is going. */
export interface PhaseState {
	/** Index of the phase in `RunRecord.phases`. */
	index: number;
	state: "pending" | "active" | "done" | "failed" | "cached";
	/** How many times the phase was entered. */
	entered: number;
}

/** The facade call a step records: an ask, a `world.run`, or one of the file and git reads. */
export type StepKind = "ask" | "run" | "glob" | "read" | "grep" | "changedFiles" | "diff" | "status" | "log";

/** Where a step is between being issued by the script and having its result delivered. */
export type StepState =
	| "queued"
	| "running"
	| "paused"
	| "replayed"
	| "cached"
	| "done"
	| "failed"
	| "cancelled"
	| "waiting-provider"
	| "waiting-answer";

export interface StepRecord {
	/** Sandbox call number. */
	id: number;
	kind: StepKind;
	/** Phase name. */
	phase: string;
	/** `"L<line>C<column>"` in the script. */
	site: string;
	/** Display name. */
	agent?: string;
	/** Instructions, or "cmd arg…", at most 200 characters. */
	label: string;
	state: StepState;
	/** Epoch ms. */
	startedAt?: number;
	/** Epoch ms. */
	endedAt?: number;
	/** The subagent's current tool call, e.g. "bash npm test". */
	activity?: string;
	/** The tail of what the subagent writes while it makes no tool call: its thinking, or its reply. */
	writing?: { kind: "thinking" | "text"; tail: string };
	touched?: "none" | "read" | "write";
	usage?: UsageTotals;
	error?: string;
	/** Epoch ms when a transient provider error is next retried; set while the step waits for the provider. */
	retryAt?: number;
	/** Tool calls the subagent made over all attempts of the ask, a resume included; the two protocol tools are not counted. */
	toolCalls?: number;
}

/** The git worktree an agent works in for the whole run. Paths are relative to the run directory. */
export interface WorktreeRecord {
	/** The worktree checkout, `<runDir>/worktrees/<agentKey>`. */
	path: string;
	/** The branch the worktree was created on, `wf/<runId>/<agentKey>`. */
	branch: string;
	/** The commit the worktree was created from. */
	baseCommit: string;
	/** The patch of the agent's changes, `<runDir>/worktrees/<agentKey>.patch`. */
	patchPath: string;
	files: string[];
}

/** One agent of a run: what it is and where its work stands. */
export interface AgentRecord {
	/**
	 * The agent key of `runtime/keys.ts`: a slug that is valid as a git branch component, a
	 * directory name, and a pi session id.
	 */
	key: string;
	name: string;
	persona?: string;
	model?: string;
	definition?: string;
	/** Where the conversation of the agent starts: a fresh session, or a fork of the host one. */
	context?: "fresh" | "fork";
	/** The short display name the ask gave the agent, shown where the run lists what it is doing. */
	label?: string;
	/** Asks made on the agent so far. */
	asks: number;
	state: "idle" | "running" | "paused";
	/** The subagent's current tool call. */
	activity?: string;
	/** Relative to the run directory. */
	sessionFile?: string;
	worktree?: WorktreeRecord;
}

/** A line the script wrote with `log`. */
export interface LogRecord {
	at: number;
	phase: string;
	message: string;
}

/** An item the script passed to `report`: a JSON value. */
export interface ReportRecord {
	at: number;
	phase: string;
	tag?: string;
	item: unknown;
}

/** Something a run produces for the user: a file, a document, or one of the preset displays. */
export interface ArtifactRecord {
	id: string;
	kind: "file" | "markdown" | "chart" | "table" | "metrics" | "board";
	title: string;
	version: number;
	path?: string;
	primary: boolean;
	/** The declaration of a preset artifact. */
	spec?: unknown;
	/** Report items tagged with this artifact's id. */
	items: unknown[];
}

export type HoleStatus = "waiting" | "filled" | "cancelled";

/** One hole site of the script, created when the site is first reached. */
export interface HoleRecord {
	/** `hole#` plus the first eight hex characters of the sha256 of the site. */
	id: string;
	site: string;
	name: string;
	typeName: string;
	prompt: string;
	line: number;
	column: number;
	/** The script bindings a fill sees in its snapshot. */
	bindings: { name: string; type: string }[];
	status: HoleStatus;
	/** How often the site was reached. */
	reaches: number;
	askedAt?: number;
	filledAt?: number;
	fillPath?: string;
}

/** A question a subagent asked the main agent through the child tool. */
export interface QuestionRecord {
	id: string;
	askId: string;
	agent: string;
	question: string;
	evidence: string;
	askedAt: number;
	answeredAt?: number;
	answer?: string;
}

/**
 * The budgets of a run. `timeoutMs` is in milliseconds, `maxToolCalls` counts the tool calls of
 * one ask, and `maxCost` is in US dollars.
 */
export interface Limits {
	timeoutMs?: number;
	/** `0` or omitted: no limit. */
	maxToolCalls?: number;
	maxCost?: number;
}

/**
 * The whole state of one run. The times of the run itself are strings; the times inside its
 * steps, logs, and reports are numbers.
 */
export interface RunRecord {
	version: 1;
	/** `"wf-"` plus 12 hex characters. */
	id: string;
	name: string;
	status: RunStatus;
	stopReason?: StopReason;
	createdAt: string;
	startedAt?: string;
	endedAt?: string;
	cwd: string;
	/** Of the pi session that started the run: `ctx.sessionManager.getSessionId()`. */
	sessionId: string;
	/** Of the process that owns the run; automatic resume checks that it is still alive. */
	ownerPid: number;
	/** What an amend reads and what a fill rewrites: the draft, the user's file, or `effectivePath`. */
	scriptPath: string;
	/** `<runDir>/original.ts`, the script as it was first compiled. */
	originalPath: string;
	/** `<runDir>/effective.ts`, the script with every fill spliced in. */
	effectivePath: string;
	/** The sha256 of the text at `originalPath`, which `compiled.json` was built from. */
	scriptHash: string;
	source: { kind: "script" | "path" | "saved" | "delegate"; name?: string };
	/** Amend: the id of the predecessor run. */
	importedFrom?: string;
	resumedFrom?: string;
	/**
	 * `subagentModel` is the model of a subagent that names none: what an RPC request or the settings gave the run.
	 * `modelOverride` is the model the user chose for every subagent in the confirmation dialog, which beats
	 * what the script, a definition file, and `subagentModel` name; no tool and no RPC request names it.
	 * `thinkingOverride` is the thinking level the user chose there for every subagent, as they chose it: a model that
	 * does not support it runs at the nearest level it does, as pi clamps every level to the model it runs.
	 */
	options: { maxConcurrency: number; subagentModel?: string; modelOverride?: string; thinkingOverride?: string; mcp: boolean };
	limits: Limits;
	/** The arguments the run was created with, as the script reads them as `args`. Left out when it was created without any. */
	args?: Record<string, unknown>;
	/** Agents that work in isolated git worktrees. */
	worktreeAgents: string[];
	/** Child asks the run started: each ask once, and each attempt of one after a transient provider error. Cached and replayed asks are not counted. */
	spawns: number;
	/** Set while the run is paused. */
	pausedAt?: number;
	/** Time spent paused; excluded from the timeout budget. */
	pausedMs: number;
	/**
	 * How long the run was active up to the last write of its record: the time it was going, without
	 * the time it was paused or lay stopped between two attempts of it. A resume counts it against
	 * `limits.timeoutMs`. Left out by a record written before it kept this time.
	 */
	activeMs?: number;
	phases: PhaseNode[];
	phaseStates: PhaseState[];
	steps: StepRecord[];
	agents: AgentRecord[];
	/** The latest lines the run wrote with `log`, and the notes its subagents left; a line that is not there was dropped. */
	logs: LogRecord[];
	/** How many of the oldest lines were dropped from `logs`, which keeps the latest 2000. Left out while none was. */
	logsDropped?: number;
	reports: ReportRecord[];
	artifacts: ArtifactRecord[];
	holes: HoleRecord[];
	questions: QuestionRecord[];
	usage: UsageTotals;
	result?: { value: unknown };
	error?: { name: string; message: string; location?: string };
	/** Event keys already delivered to the main agent. */
	notified: string[];
}
