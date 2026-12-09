/**
 * The five tools the model calls: `workflow`, `workflow_run`, `workflow_steer`, `workflow_reply`, and
 * `workflow_delegate`.
 *
 * Each tool does three things and none of the work itself: it validates its arguments, it calls the
 * engine of the session once, and it shapes the answer into the text the model
 * reads and the `details` its row in the transcript is drawn from. Compiling, asking the user,
 * starting, stopping, and notifying are the engine's.
 *
 * The parameters of each tool are a JSON Schema that accepts exactly the fields this file documents:
 * a field the schema does not name is refused, an `action` is one of its words, `max_concurrency` is
 * a whole number of at least 1 (the session's `maxConcurrentSubagentsPerSession` setting caps it), and `tasks`
 * holds at least one task. Which fields an action takes
 * cannot be said in a schema, so it is checked here when the tool runs: a field an action does not
 * use is refused, never ignored.
 *
 * Nothing is thrown into pi. An engine answer that is not ok, and whatever the engine throws, comes
 * back as an error result that names the code, so the model can correct the call.
 *
 * `index.ts` owns the engine. The types the tools call it through are declared here, as the engine
 * contract declares them, because the tools are their first caller.
 */

import { resolve } from "node:path";

import { type AgentToolResult, type ExtensionAPI, getAgentDir, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import { Type } from "typebox";

import { authoringUiOf, handleWorkflowAgentCall, type WorkflowAgentCall } from "./agent-authoring.ts";
import type { Diagnostic, SavedArg, ScriptSource } from "./compiler/types.ts";
import {
	type DelegateInput,
	type DelegateResumeCall,
	type DelegateTask,
	preflightDelegate,
	taskName,
	validateDelegateCall,
} from "./delegate.ts";
import type { DoctorLine } from "./doctor.ts";
import type { CoreResult, SubflowCore, TranscriptView } from "./integration/rpc.ts";
import { ANSWER_CHARS, cutText } from "./notify.ts";
import type { WorkflowSettings } from "./settings.ts";
import { readText } from "./store/fs.ts";
import type { DamagedSavedWorkflow, NewSavedWorkflow, SavedListing, SavedWorkflow } from "./store/saved.ts";
import { type AgentDefinitionEntry, isInvalidAgentDefinition } from "./subagent/agents.ts";
import { formatDuration, formatTokens, formatUsd } from "./tui/format.ts";
import { renderCall, renderResult } from "./tui/tool-rows.ts";
import { effectiveModel, effectiveThinking, type PlanView, type RunSnapshot, type RunSummary, runSummary } from "./tui/view.ts";
import type { Limits, RunRecord, RunStatus, StopReason } from "./types.ts";

// The engine, as the engine contract specifies it.

/** What the engine answers: its data, or a failure with a code and a message. Never thrown. */
export type EngineResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string; data?: unknown };

/** Where the script of a run comes from. */
export type ScriptOrigin =
	| { kind: "script"; text: string }
	| { kind: "path"; path: string; args?: Record<string, unknown> }
	| { kind: "saved"; name: string; args?: Record<string, unknown> };

/** What starts a run from a script. */
export interface CreateWorkflowInput {
	/** The label of the run, in the user's language. */
	name: string;
	origin: ScriptOrigin;
	/** Only the fields the call gives; the engine uses its defaults for the rest. */
	options?: { maxConcurrency?: number; subagentModel?: string | null; mcp?: boolean };
	/** Only the limits the call gives. */
	limits?: Limits;
}

/** What replaces a run with a revised script or with other settings. */
export interface AmendInput {
	runId: string;
	/** Absent: the predecessor's script is kept and only the settings change. */
	origin?: ScriptOrigin;
	/** Only the fields the call gives; the predecessor's value is kept for the rest. */
	options?: CreateWorkflowInput["options"];
	/** Only the limits the call gives; the predecessor's value is kept for the rest. */
	limits?: Limits;
}

/** A run the engine has just started. */
export interface StartedRun {
	runId: string;
	status: RunStatus;
	/** The file an inline script was saved as, when it was. */
	draftPath?: string;
	/** What the run will do, when the engine made a plan of it. */
	plan?: PlanView;
}

/**
 * What a method that can wait on the user takes besides its input: the signal pi gives the tool
 * call. When it fires the method asks no more, starts nothing, and answers as a
 * rejection does, saying that the user cancelled.
 */
export interface EngineCallOptions {
	signal?: AbortSignal;
}

/**
 * What `workflow_delegate` with `run` hands the engine: the input `delegate.ts` validates, with the
 * limits of the run, which `DelegateInput` has no field for.
 */
export interface DelegateRunInput extends DelegateInput {
	/** Only the limits the call gives. */
	limits?: Limits;
}

/**
 * What `workflow_delegate` with `resume` hands the engine: the call `delegate.ts` maps onto a task,
 * with the run whose subagent continues, which `DelegateResumeCall` has no field for.
 */
export interface DelegateResumeInput extends DelegateResumeCall {
	/** The run whose subagent continues the conversation. */
	runId: string;
}

/** The engine of a session: everything that starts, looks at, or changes a run. */
export interface Engine extends SubflowCore {
	readonly settings: WorkflowSettings;
	readonly cwd: string;
	readonly trusted: boolean;
	createWorkflow(input: CreateWorkflowInput, options?: EngineCallOptions): Promise<EngineResult<StartedRun>>;
	/** Asks the user first where `confirmDelegate` is set. The signal is pi's. */
	createDelegation(input: DelegateRunInput, options?: EngineCallOptions): Promise<EngineResult<StartedRun>>;
	/** Replaces a run, or retunes it in place. The signal is pi's. */
	amendRun(input: AmendInput, options?: EngineCallOptions): Promise<EngineResult<StartedRun>>;
	/**
	 * The method of the RPC surface, with one thing more for a caller inside the package: a run that has to
	 * start again appends no `started` card with `card: false`, because the tool row of the model records the start.
	 */
	resume(
		params: { runId: string; agent?: string; message?: string },
		options?: { card?: boolean },
	): Promise<CoreResult<{ runId: string; status: RunStatus }>>;
	/** Marks a run that nothing drives `stopped` with the stop reason `discard`, whatever the recorded pid says. */
	discard(params: { runId: string }): Promise<CoreResult<{ runId: string; status: RunStatus; stopReason: StopReason }>>;
	/** Asks the user as a delegation does where `confirmDelegate` is set. The signal is pi's. */
	resumeDelegation(call: DelegateResumeInput, options?: EngineCallOptions): Promise<EngineResult<StartedRun>>;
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
	/** Stores over a workflow of the same name only when the input says `overwrite`. */
	save(input: NewSavedWorkflow): Promise<EngineResult<SavedWorkflow>>;
	/** The signal ends the snippet and starts nothing. */
	evalSnippet(source: ScriptSource, timeoutMs: number, options?: EngineCallOptions): Promise<EngineResult<{ value: unknown }>>;
	agentDefinitions(): AgentDefinitionEntry[];
	doctor(): Promise<DoctorLine[]>;
	setPanel(on: boolean): void;
	/** Sets the form of the panel: the one run then shows every live item on a line of its own, or folds back. */
	setPanelExpanded(on: boolean): void;
	/** Whether the user wants the live panel: `widget off` removes it until `widget on` puts it back. */
	panelWanted?(): boolean;
	openMonitor(): Promise<void>;
}

// What a result carries.

/** Why a `wait` ended, which the snapshot it ends with does not say. */
export type WaitReason = "settled" | "waiting" | "timeout" | "aborted";

/** A `wait` that ended: the run as it is then, and what ended the wait. */
export interface WaitDetails {
	snapshot: RunSnapshot;
	reason: WaitReason;
}

/** What a steer ended in: the subagent has the message now, gets it with its next ask, or can get it never. */
export type SteerState = "delivered" | "queued" | "missed";

/** One message of a subagent's session, as the integration surface reads it. */
export type TranscriptLine = TranscriptView["lines"][number];

/**
 * The `details` of a result of one of the five tools: what its row is drawn from. `kind` says which fields are there.
 */
export type WorkflowToolDetails =
	| { kind: "started"; runId: string; status: RunStatus; draftPath?: string; plan?: PlanView; wait?: WaitDetails }
	| { kind: "snapshot"; snapshot: RunSnapshot }
	| { kind: "wait"; snapshot: RunSnapshot; reason: WaitReason }
	| { kind: "runs"; runs: RunSummary[] }
	| { kind: "controlled"; runId: string; status: RunStatus }
	| { kind: "transcript"; runId: string; agent?: string; lines: TranscriptLine[] }
	| { kind: "steered"; runId: string; state: SteerState }
	| { kind: "answered"; questionId: string; delivered: boolean }
	| { kind: "filled"; holeId: string; effectivePath: string; scriptPath?: string }
	| { kind: "saved"; workflow: SavedWorkflow }
	| { kind: "savedList"; workflows: SavedWorkflow[]; damaged: DamagedSavedWorkflow[] }
	| { kind: "eval"; value: unknown }
	| { kind: "definitions"; definitions: AgentDefinitionEntry[] }
	| { kind: "error"; code: string; message: string; diagnostics?: Diagnostic[] };

/** The result of one call of one of the tools. */
type ToolResult = AgentToolResult<WorkflowToolDetails>;

/** The statuses a run has settled in: it will not change unless it is resumed. */
const SETTLED: ReadonlySet<RunStatus> = new Set<RunStatus>(["completed", "errored", "stopped", "superseded"]);

/** What holds a run up, in words, by the `waiting` of its view. */
const WAITING: Readonly<Record<RunSnapshot["run"]["waiting"], string>> = {
	none: "",
	answer: "your answer",
	hole: "a hole fill",
	provider: "the provider",
};

/** The default of `timeout_ms` of `wait`, in milliseconds. */
const WAIT_TIMEOUT_MS = 300_000;

/** The default of `eval_timeout_ms`, in milliseconds. */
const EVAL_TIMEOUT_MS = 60_000;

/** The lines `transcript` returns when `lines` is left out. */
const TRANSCRIPT_LINES = 20;

/**
 * How long a blocking delegation waits when nothing else ends the wait. The delegation rule bounds
 * that wait by the run alone, so this is as good as no bound: the longest a timer of Node takes. It
 * is not `Infinity`, which such a timer would cut to a millisecond.
 */
const BLOCKING_WAIT_MS = 2_147_483_647;

/** The most characters of one result the model reads: about what pi's own tools allow, so a large snapshot cannot flood the context. */
const MAX_TEXT_CHARS = 40_000;

/** What to do next, by the code of a failure; nothing where the message already says it. */
const HINTS: Readonly<Record<string, string>> = {
	rejected: "The user did not approve this run, so nothing ran. Start it again only when the user asks for it.",
	diagnostics: "Correct the script and call again; nothing ran.",
	script_unchanged: 'Change the script, or leave out "script" and "path" to amend only the settings.',
	unknown_run: 'Call workflow_run with action "list" to see which runs there are.',
	limit_reached: "Wait for a running run to settle, or stop one with workflow_run.",
};

// The schemas.

/** A plain `enum` of strings, the form every provider accepts, typed for TypeBox wherever this file is checked. */
function enumeration<const T extends readonly string[]>(values: T, description: string) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], description });
}

/** Any JSON object, for a field whose names the model chooses. */
function anyObject(description: string) {
	return Type.Unsafe<Record<string, unknown>>({ type: "object", description });
}

/** A text a call gives. */
function aText(description: string) {
	return Type.String({ description });
}

/** The declaration of one argument of a saved workflow, as `arg_declarations` takes it. */
const SavedArgSchema = Type.Object(
	{
		type: enumeration(["string", "number", "boolean", "json"], "What the argument holds."),
		description: Type.Optional(aText("What the argument is for.")),
		required: Type.Optional(Type.Boolean({ description: "Whether a run needs the argument." })),
		default: Type.Optional(Type.Unknown({ description: "What an argument that is not given reads as." })),
	},
	{ additionalProperties: false },
);

/** The parameters of `workflow`. */
const WorkflowSchema = Type.Object(
	{
		action: enumeration(
			["create", "amend", "save", "list_saved", "eval"],
			"create starts a run, amend revises one, save stores a script by name, list_saved lists what is stored, eval runs a snippet now.",
		),
		name: Type.Optional(
			aText(
				'create: the label of the run, in the user\'s language. save: the name the workflow is started by later: a lower-case letter or a digit first, then lower-case letters, digits, ".", "_", "-", at most 64 characters.',
			),
		),
		script: Type.Optional(
			aText(
				"create, amend, eval: the script or the snippet as text. save: the script to store. An inline script of create is saved as a draft, and the result names the file.",
			),
		),
		path: Type.Optional(
			aText(
				"create, amend, eval: a TypeScript file with the script or the snippet, relative to the working directory or absolute.",
			),
		),
		saved: Type.Optional(aText("create: the name of a saved workflow to start.")),
		args: Type.Optional(anyObject("create with path or saved: the arguments the script reads as args, by name.")),
		run_id: Type.Optional(aText("amend: the id of the run to revise.")),
		max_concurrency: Type.Optional(
			Type.Integer({
				minimum: 1,
				description:
					"create, amend: how many subagents of the run work at the same time; a whole number of at least 1. The session's maxConcurrentSubagentsPerSession setting caps it.",
			}),
		),
		// No `subagent_model` parameter, on purpose, and no `model_override` or `thinking_override` either: the
		// model that calls this tool could name any model at call time and spend the user's balance on one they
		// did not choose. A subagent inherits the model of the session unless the script persona or an agent
		// definition names one, and the thinking level of the session unless a definition names one; the user
		// alone overrides both, with the `subagentModel` setting or with a model and a level picked in the
		// confirmation dialog, which beat every other.
		mcp: Type.Optional(
			Type.Boolean({ description: "create, amend: whether subagents may use the MCP servers configured for the session." }),
		),
		timeout_ms: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: "create, amend: how long the whole run may take, in milliseconds; 0 or omitted means no limit.",
			}),
		),
		max_tool_calls: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: "create, amend: tool calls one subagent may make per ask; 0 or omitted means no limit.",
			}),
		),
		max_cost: Type.Optional(
			Type.Number({
				minimum: 0,
				description: "create, amend: the most the run may cost in US dollars; 0 or omitted means no limit.",
			}),
		),
		description: Type.Optional(aText("save: one paragraph that tells a model when the workflow fits; list_saved returns it.")),
		when_to_use: Type.Optional(aText("save: when to use the workflow.")),
		scope: Type.Optional(
			enumeration(
				["project", "global"],
				"save: project keeps the file in .pi/subflows of the workspace, global with the user's pi configuration.",
			),
		),
		script_path: Type.Optional(aText("save: a TypeScript file whose script is stored.")),
		arg_declarations: Type.Optional(
			Type.Record(Type.String(), SavedArgSchema, { description: "save: the arguments the script reads as args, by name." }),
		),
		overwrite: Type.Optional(
			Type.Boolean({
				description:
					"save: replace the workflow that is stored under the name already. Without it a name that is stored is refused and nothing is written.",
			}),
		),
		eval_timeout_ms: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 600_000,
				description: "eval: how long the snippet may take, in milliseconds; 60000 by default and at most 600000.",
			}),
		),
	},
	{ additionalProperties: false },
);

type WorkflowParams = Static<typeof WorkflowSchema>;
type WorkflowAction = WorkflowParams["action"];

/** The parameters of `workflow_run`. */
const WorkflowRunSchema = Type.Object(
	{
		action: enumeration(
			["get", "list", "wait", "stop", "pause", "resume", "discard", "transcript"],
			"What to do with the run, or with every run for list.",
		),
		run_id: Type.Optional(aText("The run, by the id a start result, a notice, or list gave. Every action but list needs it.")),
		timeout_ms: Type.Optional(
			Type.Integer({ minimum: 1, description: "wait: how long to block at most, in milliseconds; 300000 by default." }),
		),
		agent: Type.Optional(
			aText(
				"pause: the subagent whose running ask is paused instead of the whole run. transcript: the subagent whose session is read; the only one when the run has one.",
			),
		),
		lines: Type.Optional(
			Type.Integer({ minimum: 1, description: "transcript: how many messages to return, oldest first; 20 by default." }),
		),
	},
	{ additionalProperties: false },
);

type WorkflowRunParams = Static<typeof WorkflowRunSchema>;
type WorkflowRunAction = WorkflowRunParams["action"];

/** The parameters of `workflow_steer`. */
const WorkflowSteerSchema = Type.Object(
	{
		run_id: aText("The run, by the id a start result, a notice, or workflow_run list gave."),
		agent: aText("The subagent to steer, by the name the agents of the snapshot give."),
		message: aText("What the subagent should know or do differently."),
		mode: Type.Optional(
			enumeration(
				["steer", "follow_up"],
				"steer, the default, reaches the subagent during the turn it is on; follow_up delivers the message once that turn has ended.",
			),
		),
	},
	{ additionalProperties: false },
);

/** The parameters of `workflow_reply`. */
const WorkflowReplySchema = Type.Object(
	{
		action: enumeration(["answer", "fill_hole"], "answer replies to a question; fill_hole gives the body of a hole."),
		run_id: aText("The run that waits, by the id its notice gave."),
		question_id: Type.Optional(aText("answer: the question_id of the question notice.")),
		hole_id: Type.Optional(aText("fill_hole: the hole_id of the hole notice.")),
		message: Type.Optional(aText("answer: the text the subagent receives.")),
		script: Type.Optional(
			aText(
				"fill_hole: the statements of an async function that sees the bindings the notice lists and returns the type of the hole.",
			),
		),
		path: Type.Optional(aText("fill_hole: a file that holds those statements, relative to the working directory or absolute.")),
	},
	{ additionalProperties: false },
);

type WorkflowReplyParams = Static<typeof WorkflowReplySchema>;
type WorkflowReplyAction = WorkflowReplyParams["action"];

/** One task of a delegation. */
const DelegateTaskSchema = Type.Object(
	{
		agent: Type.Optional(aText("A definition by name, as workflow_delegate list shows; the subagent takes its role from it.")),
		name: Type.Optional(aText('The name the run knows the subagent by, and the one a steer names; "agent-<n>" when omitted.')),
		task: aText("What the subagent does. Quotes and line breaks are fine."),
		persona: Type.Optional(aText("The system prompt of a subagent that reads no definition.")),
		// No `model` field, on purpose, here and on resume: the model that calls this tool could
		// name any model per task and spend the user's balance on one they did not choose, and a
		// delegation asks nothing by default. A subagent runs on the model of the session unless
		// the agent definition behind `agent` names one.
		mcp: Type.Optional(Type.Boolean({ description: "Lets the subagent use the MCP servers configured for the session." })),
		worktree: Type.Optional(Type.Boolean({ description: "Gives the subagent a git worktree of its own." })),
		cwd: Type.Optional(
			aText("The directory the subagent works in, relative to the working directory or absolute; it has to exist."),
		),
		context: Type.Optional(
			enumeration(
				["fresh", "fork"],
				'Where the subagent starts: "fresh", the default, from an empty conversation; "fork" from a copy of this conversation, so it reads what happened here before the task.',
			),
		),
		label: Type.Optional(
			Type.String({
				maxLength: 40,
				description: "A short display name for the subagent, at most 40 characters, shown where the run says what it is doing.",
			}),
		),
		timeout_ms: Type.Optional(
			Type.Integer({
				minimum: 1,
				description: "How long the task may take, in milliseconds; the limit of the run when omitted.",
			}),
		),
		output: Type.Optional(aText("A file the subagent writes its full report to, answering with a short summary.")),
		output_schema: Type.Optional(anyObject("A JSON Schema, describing an object, that a structured answer has to match.")),
	},
	{ additionalProperties: false },
);

/** The parameters of `workflow_delegate`. */
const WorkflowDelegateSchema = Type.Object(
	{
		action: Type.Optional(
			enumeration(
				["run", "list", "resume"],
				"run, the default, starts tasks; list shows the agent definitions; resume continues one subagent.",
			),
		),
		tasks: Type.Optional(
			Type.Array(DelegateTaskSchema, {
				minItems: 1,
				description: "run: one task or more; they all start unless mode is serial.",
			}),
		),
		mode: Type.Optional(
			enumeration(
				["parallel", "serial"],
				"run: parallel, the default, starts every task at once; serial starts them one by one, and each gets the answer before it.",
			),
		),
		async: Type.Optional(
			Type.Boolean({
				description:
					"true, the default: the run goes to the background and a notice brings the answers. false: this call blocks until the run settles or needs you.",
			}),
		),
		timeout_ms: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"run: how long the whole run may take, in milliseconds; resume: how long the task may take. 0 in run means no limit.",
			}),
		),
		max_tool_calls: Type.Optional(
			Type.Integer({ minimum: 0, description: "run: tool calls one subagent may make per ask; 0 or omitted means no limit." }),
		),
		max_cost: Type.Optional(
			Type.Number({ minimum: 0, description: "run: the most the run may cost in US dollars; 0 or omitted means no limit." }),
		),
		run_id: Type.Optional(aText("resume: the run whose subagent continues.")),
		agent: Type.Optional(
			aText("resume: the subagent to continue, by its name; it may be left out when the run had exactly one."),
		),
		task: Type.Optional(aText("resume: what the subagent does next.")),
		name: Type.Optional(aText("resume: another name, which makes it another subagent with an empty conversation.")),
		persona: Type.Optional(
			aText("resume: another system prompt; for a subagent that reads a definition, it takes the place of the definition."),
		),
		mcp: Type.Optional(Type.Boolean({ description: "resume: whether the subagent may use the MCP servers of the session." })),
		worktree: Type.Optional(
			Type.Boolean({ description: "resume: false takes the worktree away it had; it keeps it otherwise." }),
		),
		cwd: Type.Optional(aText("resume: the directory the subagent works in instead.")),
		output: Type.Optional(aText("resume: a file the subagent writes its full report to.")),
		output_schema: Type.Optional(
			anyObject("resume: a JSON Schema, describing an object, that a structured answer has to match."),
		),
	},
	{ additionalProperties: false },
);

type WorkflowDelegateParams = Static<typeof WorkflowDelegateSchema>;
type WorkflowDelegateAction = Exclude<WorkflowDelegateParams["action"], undefined>;

// What the descriptions say, each for a model that has never seen the package.

const WORKFLOW_DESCRIPTION =
	"Runs workflow scripts: short TypeScript that sends tasks to several subagents in named phases, with typed answers and gates between them. " +
	"Use it when a job needs that structure; use workflow_delegate for plain tasks. " +
	"create typechecks a script, asks the user to approve it, and starts it in the background. " +
	"amend replaces a run with a revised script, or new settings alone, without asking again. " +
	"save stores a script under a name, overwrite replaces one that is stored there, list_saved lists what is stored, and eval runs a snippet now and returns its value. " +
	"A start returns the run id every other workflow tool needs. A script that does not compile comes back as diagnostics, and nothing runs.";

const WORKFLOW_RUN_DESCRIPTION =
	"Looks at and controls the runs of this workspace, whether a workflow or a delegation started them. " +
	"get returns the whole snapshot of one run (status, phases, steps, agents, usage, error, open questions and holes, artifacts): " +
	"read it when a notice wakes you or when the user asks how it goes. list returns every run, newest first. " +
	"wait blocks this call until the run settles, times out, is aborted, or needs you; ending the turn and waiting for the notice is usually better. " +
	"stop, pause, and resume control a run, discard gives up an interrupted run for good, and transcript shows the last messages of one subagent.";

const WORKFLOW_STEER_DESCRIPTION =
	"Sends guidance to one subagent of a running run: when a stalled notice names it, when the user changes the direction, " +
	"or when an answer elsewhere changes what it should do. " +
	"run_id is the run, agent the subagent's name as the snapshot lists it, message what it should know. " +
	"The result says delivered (it has the message now), queued (the subagent was idle; it gets the message with its next ask), " +
	"or missed (neither was possible). To hold one subagent, pause it with workflow_run instead.";

const WORKFLOW_REPLY_DESCRIPTION =
	"Answers a subagent or fills a hole of a run that waits on you; neither asks the user. " +
	'With action "answer", message is the answer to the question_id of a question notice. ' +
	'With action "fill_hole", script is the body the hole_id of a hole notice asks for: the statements of an async function ' +
	"that sees the bindings the notice lists and returns the type of the hole; path names a file that holds them. " +
	"The result names every file a fill wrote. The run goes on at once.";

const WORKFLOW_DELEGATE_DESCRIPTION =
	"Hands tasks to subagents without a script: one task or several, at once or in serial. " +
	"Each task has task (the instructions) and optionally agent, name, persona, mcp, worktree, cwd, " +
	"context (fresh or fork), label, timeout_ms, output, output_schema. " +
	"A task cannot name a model: a subagent runs on the session's, or its definition's. " +
	"The run goes to the background and a notice brings the answers; with async false the call blocks and returns them. " +
	"A failed task errors the run, naming it; the other answers still come. " +
	"list shows the agent definitions; resume continues one subagent with a new task. " +
	// A delegation asks nothing by default; with `confirmDelegate` on, the engine shows the confirmation of a `create` first.
	"Nothing asks the user unless the confirmDelegate setting is on; then the user approves it first.";

// The fields each action takes: those it cannot be called without and those it reads when they are given.

/** The fields of one action. */
interface FieldUse {
	/** The fields the action cannot be called without. */
	needs: readonly string[];
	/** The fields the action reads when the call gives them. */
	takes: readonly string[];
}

const WORKFLOW_FIELDS: Readonly<Record<WorkflowAction, FieldUse>> = {
	create: {
		needs: ["name"],
		takes: ["script", "path", "saved", "args", "max_concurrency", "mcp", "timeout_ms", "max_tool_calls", "max_cost"],
	},
	amend: {
		needs: ["run_id"],
		takes: ["script", "path", "max_concurrency", "mcp", "timeout_ms", "max_tool_calls", "max_cost"],
	},
	save: {
		needs: ["name", "scope"],
		takes: ["script", "script_path", "description", "when_to_use", "arg_declarations", "overwrite"],
	},
	list_saved: { needs: [], takes: [] },
	eval: { needs: [], takes: ["script", "path", "eval_timeout_ms"] },
};

const RUN_FIELDS: Readonly<Record<WorkflowRunAction, FieldUse>> = {
	get: { needs: ["run_id"], takes: [] },
	list: { needs: [], takes: [] },
	wait: { needs: ["run_id"], takes: ["timeout_ms"] },
	stop: { needs: ["run_id"], takes: [] },
	pause: { needs: ["run_id"], takes: ["agent"] },
	resume: { needs: ["run_id"], takes: [] },
	discard: { needs: ["run_id"], takes: [] },
	transcript: { needs: ["run_id"], takes: ["agent", "lines"] },
};

const REPLY_FIELDS: Readonly<Record<WorkflowReplyAction, FieldUse>> = {
	answer: { needs: ["run_id", "question_id", "message"], takes: [] },
	fill_hole: { needs: ["run_id", "hole_id"], takes: ["script", "path"] },
};

const DELEGATE_FIELDS: Readonly<Record<WorkflowDelegateAction, FieldUse>> = {
	run: { needs: ["tasks"], takes: ["mode", "async", "timeout_ms", "max_tool_calls", "max_cost"] },
	list: { needs: [], takes: [] },
	resume: {
		needs: ["run_id", "task"],
		takes: ["agent", "name", "persona", "mcp", "worktree", "cwd", "timeout_ms", "output", "output_schema", "async"],
	},
};

/** The fields of a `resume` call that override what the subagent kept from its predecessor. */
const RESUME_OVERRIDES = ["name", "persona", "mcp", "worktree", "cwd", "timeout_ms", "output", "output_schema"] as const;

/** Whether a field holds something: not left out, not null, and not an empty text. */
function isPresent(value: unknown): boolean {
	return value !== undefined && value !== null && value !== "";
}

/** The value of a field, read from any object of arguments. */
function field(params: object, name: string): unknown {
	return (params as Record<string, unknown>)[name];
}

/** The text of a field the call gave, or `undefined`. */
function textOf(params: object, name: string): string | undefined {
	const value = field(params, name);
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** The fields of `names` that the call gives, as a fresh object. */
function pick(params: object, names: readonly string[]): Record<string, unknown> {
	const chosen: Record<string, unknown> = {};
	for (const name of names) {
		if (isPresent(field(params, name))) chosen[name] = field(params, name);
	}
	return chosen;
}

/**
 * Every problem of the fields of a call for one action: a field the action does not take, and one it
 * needs that the call does not give.
 */
function fieldProblems(params: object, action: string, use: FieldUse): string[] {
	const allowed = [...use.needs, ...use.takes];
	const problems: string[] = [];
	// The action itself names the fields; every other field has to be one of them.
	for (const name of Object.keys(params)) {
		if (name !== "action" && isPresent(field(params, name)) && !allowed.includes(name)) {
			problems.push(
				`"${name}" is not a field of action "${action}"; it takes ${allowed.length === 0 ? "no other field" : allowed.join(", ")}.`,
			);
		}
	}
	for (const name of use.needs) {
		if (!isPresent(field(params, name))) problems.push(`Action "${action}" needs "${name}".`);
	}
	return problems;
}

/** The problem of fields of which the call has to give exactly one, or at most one when `least` is 0; `undefined` when it gives that. */
function choiceProblem(params: object, action: string, names: readonly string[], least: 0 | 1): string | undefined {
	const count = names.filter((name) => isPresent(field(params, name))).length;
	if (count === least || (least === 0 && count === 1)) return undefined;
	return count === 0
		? `Action "${action}" needs one of ${names.join(", ")}.`
		: `Action "${action}" takes only one of ${names.join(", ")}, not ${count} of them.`;
}

/** A field the check before has made sure of. A call without it is a fault of this module, and ends as `internal`. */
function given<T>(value: T | undefined, name: string): T {
	if (value === undefined) throw new Error(`"${name}" is missing, which the check before should have refused.`);
	return value;
}

/** The fields of one action, as its table names them; a word that is no action has none, which only a call that skipped the schema can give. */
function fieldsOf(table: Readonly<Record<string, FieldUse>>, action: string): FieldUse | undefined {
	return Object.hasOwn(table, action) ? table[action] : undefined;
}

/** The message of an error, whatever it is. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A value as one line of JSON. */
function json(value: unknown): string {
	return JSON.stringify(value) ?? String(value);
}

/** A counted noun for a message: `1 question`, `0 holes`. */
function count(noun: string, amount: number): string {
	return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}

/** The first line of a text that says something, trimmed. */
function firstLine(text: string): string {
	return (
		text
			.split(/\r\n|[\n\r\u2028\u2029]/)
			.map((line) => line.trim())
			.find((line) => line !== "") ?? ""
	);
}

/** A path without the `@` some models put before one. */
function withoutAt(path: string): string {
	return path.startsWith("@") ? path.slice(1) : path;
}

/** A duration for a message, as long as it reads short: `250ms`, `45s`, `5m`, `1h 2m`. */
function minutes(ms: number): string {
	if (ms < 60_000) return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
	const total = Math.round(ms / 60_000);
	return total < 60 ? `${total}m` : `${Math.floor(total / 60)}h ${total % 60}m`;
}

/**
 * The text of one result, cut when it is larger than the model should read in one result. The cut is
 * said in the text, with what the part left out was.
 */
function bounded(text: string): string {
	if (text.length <= MAX_TEXT_CHARS) return text;
	return `${text.slice(0, MAX_TEXT_CHARS)}\n… Cut after ${MAX_TEXT_CHARS} characters to protect the context; the rest is left out.`;
}

// Results.

/** A result for the model: one text, and the details its row is drawn from. */
function result(text: string, details: WorkflowToolDetails): ToolResult {
	return { content: [{ type: "text", text: bounded(text) }], details };
}

/** What a failure adds to its message. */
interface FailureExtra {
	/** One line each after the message: the problems of a call. */
	lines?: readonly string[];
	/** The problems of a script that did not compile, one line each where `diagnosticLine` says where. */
	diagnostics?: Diagnostic[];
}

/**
 * One diagnostic of a script that did not compile: where it is, then what is wrong. The place is
 * `path:line:column` when the diagnostic names the text it is in, and `line:column` when it names
 * none. A diagnostic of a fill counts from the first line of the fill and not of the script, so
 * its line says that it is in the fill: a bare position would be read as one of the script.
 */
function diagnosticLine(item: Diagnostic): string {
	const place = item.path === undefined ? `${item.line}:${item.column}` : `${item.path}:${item.line}:${item.column}`;
	return item.text === "fill" ? `${place} (in the fill)  ${item.message}` : `${place}  ${item.message}`;
}

/** The result of a call that failed: an error for the model that names the code, and nothing thrown. */
function failure(code: string, message: string, extra: FailureExtra = {}): ToolResult {
	const lines = [`${code}: ${message}`, ...(extra.lines ?? [])];
	for (const item of extra.diagnostics ?? []) lines.push(diagnosticLine(item));
	const hint = HINTS[code];
	if (hint !== undefined) lines.push(hint);
	const diagnostics = extra.diagnostics?.length === 0 ? undefined : extra.diagnostics;
	return {
		content: [{ type: "text", text: bounded(lines.join("\n")) }],
		details: { kind: "error", code, message, ...(diagnostics === undefined ? {} : { diagnostics }) },
		isError: true,
	};
}

/** The result for a call whose fields an action does not take. */
function invalid(tool: string, problems: readonly string[]): ToolResult {
	return failure("invalid_params", `The call of ${tool} cannot be made as it is; nothing ran.`, { lines: problems });
}

/** The result for an answer of the engine that is not ok. */
function refused(answer: { code: string; message: string; data?: unknown }): ToolResult {
	const diagnostics = answer.code === "diagnostics" && Array.isArray(answer.data) ? (answer.data as Diagnostic[]) : undefined;
	return failure(answer.code, answer.message, { diagnostics });
}

/** The failure of the fields of a call for one action, or `undefined` when the call can go on. */
function fieldFailure(
	params: object,
	tool: string,
	table: Readonly<Record<string, FieldUse>>,
	action: string,
): ToolResult | undefined {
	const use = fieldsOf(table, action);
	const problems = use === undefined ? [`"${action}" is not an action of ${tool}.`] : fieldProblems(params, action, use);
	return problems.length === 0 ? undefined : invalid(tool, problems);
}

/**
 * Runs the body of a tool and keeps what it throws from reaching pi. Only a fault can end here: the
 * arguments were checked and the engine answers with a code, so the code is `internal`.
 */
async function guarded(body: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
	try {
		return await body();
	} catch (error) {
		return failure("internal", `The engine of the session failed: ${messageOf(error)}`);
	}
}

/** Whether a value is an object and not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The number a field holds, or `fallback` when the call gives no number. */
function numberOf(call: Record<string, unknown>, name: string, fallback: number): number {
	const value = field(call, name);
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * The text of a script the call gives inline or by path, as the engine compiles it. A path is read
 * here because `ScriptSource` is a text; `inlineName` is what diagnostics name for an inline text.
 */
async function readSource(
	cwd: string,
	script: string | undefined,
	path: string | undefined,
	inlineName: string,
): Promise<{ ok: true; source: ScriptSource } | { ok: false; problem: string }> {
	if (script !== undefined) return { ok: true, source: { text: script, path: inlineName } };
	const name = withoutAt(given(path, "path"));
	const absolute = resolve(cwd, name);
	try {
		const content = await readText(absolute);
		if (content === undefined) return { ok: false, problem: `"path" names ${name}, and there is no file there.` };
		return { ok: true, source: { text: content, path: absolute } };
	} catch (error) {
		return { ok: false, problem: `"path" names ${name}, which cannot be read: ${messageOf(error)}` };
	}
}

/** The options of a run as the call gives them: only the fields it gives. No `subagent_model` here — the schema refuses it, so the model cannot name a subagent model at call time. */
function optionsOf(call: Record<string, unknown>): CreateWorkflowInput["options"] {
	const maxConcurrency = field(call, "max_concurrency");
	const mcp = field(call, "mcp");
	return {
		...(typeof maxConcurrency === "number" ? { maxConcurrency } : {}),
		...(typeof mcp === "boolean" ? { mcp } : {}),
	};
}

/** The limits of a run as the call gives them, or `undefined` when it gives none. */
function limitsOf(call: Record<string, unknown>): Limits | undefined {
	const timeoutMs = field(call, "timeout_ms");
	const maxToolCalls = field(call, "max_tool_calls");
	const maxCost = field(call, "max_cost");
	if (timeoutMs === undefined && maxToolCalls === undefined && maxCost === undefined) return undefined;
	return {
		...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
		...(typeof maxToolCalls === "number" ? { maxToolCalls } : {}),
		...(typeof maxCost === "number" ? { maxCost } : {}),
	};
}

/** The details of a run that was just started. */
function started(run: StartedRun): { runId: string; status: RunStatus; draftPath?: string; plan?: PlanView } {
	return {
		runId: run.runId,
		status: run.status,
		...(run.draftPath === undefined ? {} : { draftPath: run.draftPath }),
		...(run.plan === undefined ? {} : { plan: run.plan }),
	};
}

// What the model reads.

/** The limits of a run in words: each with its limit, or unlimited. */
function budgetsText(budgets: PlanView["budgets"]): string {
	return [
		`timeout ${budgets.timeout.limit === undefined ? "unlimited" : minutes(budgets.timeout.limit)}`,
		`tool calls ${budgets.toolCalls.limit === undefined ? "unlimited" : `${budgets.toolCalls.limit} per ask`}`,
		`cost ${budgets.cost.limit === undefined ? "unlimited" : `${formatUsd(budgets.cost.limit)} at most`}`,
	].join(" · ");
}

/** What ends the wait for a run, from the run as it is when the wait ends. A run that neither settled nor waits was left by the clock or by the signal. */
function waitReason(snapshot: RunSnapshot, signal: AbortSignal | undefined): WaitReason {
	if (SETTLED.has(snapshot.run.status)) return "settled";
	if (snapshot.run.waiting === "answer" || snapshot.run.waiting === "hole") return "waiting";
	return signal?.aborted === true ? "aborted" : "timeout";
}

/** How far a run is: its phases and its asks, done of all. */
function progress(snapshot: RunSnapshot): string {
	const phases = snapshot.phases.filter((phase) => phase.state === "done" || phase.state === "cached").length;
	const asks = snapshot.phases.reduce(
		(sum, phase) => ({ done: sum.done + phase.asks.done, total: sum.total + phase.asks.total }),
		{ done: 0, total: 0 },
	);
	return `${phases}/${snapshot.phases.length} phases · ${asks.done}/${asks.total} asks`;
}

/**
 * What the text of a snapshot leaves out, because the result that holds it says the same another
 * way: the return value and the reports, when the result lists the answer of each task of a
 * delegation, cut where it is long, so no answer comes twice.
 */
interface SnapshotTextOptions {
	answers: boolean;
}

/** The snapshot with what the model acts on first and what can be large last. Nothing is left out but what `options` says. */
function ordered(snapshot: RunSnapshot, options: SnapshotTextOptions): Record<string, unknown> {
	return {
		run: snapshot.run,
		questions: snapshot.questions,
		holes: snapshot.holes,
		...(options.answers ? { returnValue: snapshot.returnValue } : {}),
		agents: snapshot.agents,
		artifacts: snapshot.artifacts,
		phases: snapshot.phases,
		steps: snapshot.steps,
		logs: snapshot.logs,
		...(options.answers ? { reports: snapshot.reports } : {}),
	};
}

/** What to do about a run that waits on the model. */
const REPLY_HINT =
	'Answer a question with workflow_reply, action "answer", this run_id, and its question_id; fill a hole with action "fill_hole" and its hole_id.';

/**
 * The run as the model reads it: what it is and how far it is, what waits, what went wrong or came
 * out, and then everything as JSON. Without its answers, when the result lists them itself.
 */
function snapshotText(snapshot: RunSnapshot, options: Partial<SnapshotTextOptions> = {}): string {
	const answers = options.answers !== false;
	const { run } = snapshot;
	const lines = [
		`Run ${run.id} is ${run.status}${run.stopReason === undefined ? "" : ` (${run.stopReason})`}: ${run.name}`,
		`${progress(snapshot)} · ${formatDuration(run.elapsedMs)} · tokens ${formatTokens(run.usage.input)} in, ${formatTokens(run.usage.output)} out` +
			` · ${formatUsd(run.usage.costUsd)}${run.budgets.cost.limit === undefined ? "" : ` of ${formatUsd(run.budgets.cost.limit)}`}`,
	];
	if (snapshot.agents.length > 0) {
		lines.push(
			`Subagents: ${snapshot.agents
				.map((agent) => `${agent.name} (${agent.state}${agent.activity === undefined ? "" : `: ${agent.activity}`})`)
				.join("; ")}`,
		);
	}
	if (run.error !== undefined) {
		lines.push(
			`Error: ${run.error.name}${run.error.location === undefined ? "" : ` at ${run.error.location}`}: ${run.error.message}`,
		);
	}
	if (snapshot.questions.length > 0 || snapshot.holes.length > 0) {
		lines.push(
			`It waits on you (status "waiting"): ${count("question", snapshot.questions.length)}, ${count("hole", snapshot.holes.length)}.`,
		);
		for (const question of snapshot.questions) {
			lines.push(`  question ${question.id} from ${question.agent}: ${question.question}`);
			if (question.evidence !== "") lines.push(`    evidence: ${question.evidence}`);
		}
		for (const hole of snapshot.holes) {
			lines.push(`  hole ${hole.id} ${hole.name}, a ${hole.type}, at line ${hole.line}: ${hole.prompt}`);
			if (hole.bindings.length > 0)
				lines.push(`    bindings: ${hole.bindings.map((binding) => `${binding.name}: ${binding.type}`).join("; ")}`);
		}
		lines.push(REPLY_HINT);
	}
	if (answers && snapshot.returnValue !== undefined) lines.push(`Returned: ${json(snapshot.returnValue)}`);
	if (snapshot.artifacts.length > 0) {
		lines.push(
			`Artifacts: ${snapshot.artifacts
				.map((artifact) => `${artifact.title} (${artifact.kind}${artifact.primary ? ", primary" : ""})`)
				.join("; ")}`,
		);
	}
	lines.push(
		answers
			? "The snapshot as JSON, in this order: run, questions, holes, returnValue, agents, artifacts, phases, steps, logs, reports."
			: "The snapshot as JSON, in this order: run, questions, holes, agents, artifacts, phases, steps, logs. The answers of the tasks are the lines above, each cut where it was long; workflow_run get returns them whole.",
	);
	lines.push(json(ordered(snapshot, { answers })));
	return lines.join("\n");
}

/** What ended a `wait`, in a line that says what the run does next. */
function waitLead(details: WaitDetails, timeoutMs: number): string {
	const { run } = details.snapshot;
	return details.reason === "settled"
		? `The wait is over: run ${run.id} settled.`
		: details.reason === "waiting"
			? `The wait ended because run ${run.id} needs you.`
			: details.reason === "aborted"
				? `The wait was aborted. Run ${run.id} was not stopped: it goes on in the background, and a notice wakes you when it settles or needs you.`
				: `The wait timed out after ${minutes(timeoutMs)}. Run ${run.id} was not stopped: it goes on in the background, and a notice wakes you when it settles or needs you. Call wait again to keep waiting.`;
}

/** The text of a `wait` that ended: what ended it, then the run. */
function waitText(details: WaitDetails, timeoutMs: number): string {
	return `${waitLead(details, timeoutMs)}\n${snapshotText(details.snapshot)}`;
}

/**
 * What the code of a wait that failed says of the run: the line that follows the start of a delegation
 * the call blocked on, before why the wait failed. The engine answers `record_not_kept` for a run that
 * settled while its record could not be written, which is over; and the `invalid_params` of a wait for
 * a run that nothing here drives, for which no notice comes, whether it goes on nowhere
 * or in another process. Any other code says nothing of the run, which goes on then as its start left it.
 */
const WAIT_FAILED: Readonly<Record<string, string>> = {
	record_not_kept: "The run is over and nothing goes on",
	invalid_params: "No notice will come, since nothing here drives the run",
};

/** Why the engine did not answer a wait, said with what became of the run. */
function waitFailedText(waited: { code: string; message: string }): string {
	const became = WAIT_FAILED[waited.code] ?? "It goes on in the background: waiting for it failed";
	return `${became} (${waited.code}: ${waited.message}).`;
}

/**
 * How a plan names its model to the model that called the tool: what every subagent runs on, and, where the
 * user picked one in the confirmation dialog, that they did and over which models of the script.
 */
function modelText(plan: PlanView): string {
	const model = effectiveModel(plan) === "" ? "the one of the session" : effectiveModel(plan);
	if (plan.modelOverride === undefined) return model;
	const named = [...new Set(plan.models.map((entry) => entry.model))];
	return `${model} for every subagent, as the user chose${named.length === 0 ? "" : ` over ${named.join(", ")}`}`;
}

/**
 * How a plan names its thinking level to the model that called the tool: the level every subagent runs at
 * when its definition names none, as the model in effect supports it, and, where the user picked one, that they did.
 */
function thinkingText(plan: PlanView): string {
	const level = effectiveThinking(plan) === "" ? "the level pi gives the model" : effectiveThinking(plan);
	return plan.thinkingOverride === undefined ? level : `${level} for every subagent, as the user chose`;
}

/** The text for a run that was just started and goes on in the background. */
function startedText(run: StartedRun, lead: string): string {
	const lines = [lead];
	const { plan } = run;
	if (plan !== undefined) {
		lines.push(
			`Plan: ${count("phase", plan.phases.length)} · ${count("ask", plan.asks)} · ${count("command", plan.commands)} · ${count("subagent", plan.agents)} · ${count("ask", plan.maxConcurrency)} at a time` +
				` · model ${modelText(plan)} · thinking ${thinkingText(plan)} · MCP ${plan.mcp ? "on" : "off"}`,
		);
		lines.push(`Limits: ${budgetsText(plan.budgets)}`);
		for (const warning of plan.warnings) lines.push(`Warning: ${warning}`);
	}
	if (run.draftPath !== undefined) lines.push(`Script: ${run.draftPath}`);
	lines.push(
		`Run ${run.runId} is ${run.status} in the background: a notice wakes you when it settles or needs you. ` +
			'To look at it meanwhile, call workflow_run with action "get" and this run_id.',
	);
	return lines.join("\n");
}

/** One line per task of a delegation: the name its subagent is known by, and the first line of what it does. */
function taskLines(tasks: readonly DelegateTask[], names: readonly string[]): string[] {
	return tasks.map((task, index) => `  ${names[index]}: ${firstLine(task.task)}`);
}

/** An answer of one task as the text of a list: a text as it is, anything else as JSON, cut where it is long and saying so. */
function answerText(value: unknown): string {
	const text = typeof value === "string" ? value : json(value);
	return cutText(text, ANSWER_CHARS, "workflow_run get returns all of it");
}

/** What became of one task of a delegation whose run settled: it has its answer, its ask failed, or neither. */
type TaskOutcome = "answered" | "failed" | "unanswered";

/** One task of a delegation as the result of a blocking call lists it. */
interface TaskLine {
	outcome: TaskOutcome;
	/** The answer, cut where it is long; or why the task has none. */
	text: string;
}

/**
 * What became of each task of a delegation whose run settled, in the order of the call. A completed
 * run has every answer in its return value, under the key of its task. A run that errored has no
 * return value: the script of the delegation reported each answer that came as `{ task<n>: answer }`
 * before it threw, and its steps say which task failed.
 */
function taskLinesOf(snapshot: RunSnapshot, tasks: readonly DelegateTask[]): TaskLine[] {
	const reported = new Map<string, unknown>();
	for (const { item } of snapshot.reports) {
		if (!isRecord(item)) continue;
		const [key] = Object.keys(item);
		if (key !== undefined && Object.keys(item).length === 1) reported.set(key, item[key]);
	}
	const returned = isRecord(snapshot.returnValue) ? snapshot.returnValue : undefined;
	return tasks.map((_task, index) => {
		const key = `task${index + 1}`;
		const inReturn = returned !== undefined && Object.hasOwn(returned, key);
		if (inReturn || reported.has(key))
			return { outcome: "answered", text: answerText(inReturn ? returned[key] : reported.get(key)) };
		const failed = snapshot.steps.find((step) => step.phase === index && step.state === "failed");
		return failed === undefined
			? { outcome: "unanswered", text: "no answer (the run ended before the task answered or before the script reported it)" }
			: { outcome: "failed", text: `failed: ${failed.error ?? "its ask failed"}` };
	});
}

/**
 * The text for a delegation the call blocked on and whose run settled: what ended the wait, then
 * each task with its answer or why it has none, then the run without its return value and its
 * reports, which said the same.
 */
function settledDelegationText(tasks: readonly DelegateTask[], names: readonly string[], wait: WaitDetails): string {
	const lines = taskLinesOf(wait.snapshot, tasks);
	const of = (outcome: TaskOutcome): number => lines.filter((line) => line.outcome === outcome).length;
	return [
		waitLead(wait, BLOCKING_WAIT_MS),
		`Tasks: ${of("answered")} answered · ${of("failed")} failed · ${of("unanswered")} without an answer.`,
		...lines.map((line, index) => `  task${index + 1} (${names[index]}): ${line.text}`),
		snapshotText(wait.snapshot, { answers: false }),
	].join("\n");
}

/** One line of a list of runs. */
function runLine(summary: RunSummary, foreign: boolean): string {
	const { run } = summary;
	const waiting = run.waiting === "none" ? "" : ` · waits for ${WAITING[run.waiting]}`;
	return (
		`${run.id} ${run.status}${run.stopReason === undefined ? "" : ` (${run.stopReason})`} · ${run.name} · ${summary.phasesFinished}/${summary.phasesTotal} phases` +
		` · ${summary.asks.done}/${summary.asks.total} asks · ${formatDuration(run.elapsedMs)} · ${formatUsd(run.usage.costUsd)}${waiting}` +
		`${foreign ? " · started by another session" : ""}`
	);
}

/** The time a run was created, for ordering; a time that cannot be read sorts as the start of the epoch. */
function createdAt(record: RunRecord): number {
	const ms = Date.parse(record.createdAt);
	return Number.isNaN(ms) ? 0 : ms;
}

/** The argument of a saved workflow in words. */
function argText(name: string, arg: SavedArg): string {
	const parts: string[] = [arg.type];
	if (arg.required === true) parts.push("required");
	if (arg.default !== undefined) parts.push(`default ${json(arg.default)}`);
	return `${name} (${parts.join(", ")})`;
}

/** What a session with no agent definition is told about creating one by hand. */
function noDefinitionsText(engine: Engine): string {
	return [
		'No agent definition is defined here, so "agent" can name none. A task without "agent" is a plain subagent that takes its role from the "persona" you give it.',
		"To create one, run /agent create <name> to author it in the terminal, or write by hand a Markdown file named <name>.md: YAML frontmatter with version, name, and description " +
			"(optionally whenToUse, tools, model, thinking, mcp, maxToolCalls), and the system prompt as its body.",
		`Put it in ${engine.cwd}/.pi/agents (project; read only when the project is trusted) or in ${getAgentDir()}/agents (user). ` +
			"Run /agent show with the name of an existing definition to see its fields.",
	].join("\n");
}

/** What follows a stop, a discard, a pause, or a resume. */
const AFTER_CONTROL: Readonly<Record<"stop" | "discard" | "pause" | "resume", string>> = {
	stop: "It stays so until someone resumes it.",
	discard: "It is not resumed when a session starts, and its artifacts stay until retention deletes the run.",
	pause: 'It keeps what it has. Continue it with action "resume".',
	resume: "A paused run continues where it was held; a stopped one replays its journal from where it was interrupted.",
};

// The tools. Each checks the fields of its action, calls the engine once, and shapes the answer.

/**
 * `create`: a new run from a script, a file, or a saved workflow; the engine asks the user first.
 * The signal is pi's: when the user aborts the call, the engine's question ends and nothing starts.
 */
async function startWorkflow(
	engine: Engine,
	call: Record<string, unknown>,
	signal: AbortSignal | undefined,
): Promise<ToolResult> {
	const choice = choiceProblem(call, "create", ["script", "path", "saved"], 1);
	if (choice !== undefined) return invalid("workflow", [choice]);
	const args = field(call, "args");
	const file = textOf(call, "path");
	const saved = textOf(call, "saved");
	if (isPresent(args) && file === undefined && saved === undefined) {
		return invalid("workflow", ['"args" goes with "path" or "saved", not with an inline "script".']);
	}
	const argPart = isRecord(args) ? { args } : {};
	const origin: ScriptOrigin =
		saved !== undefined
			? { kind: "saved", name: saved, ...argPart }
			: file !== undefined
				? { kind: "path", path: withoutAt(file), ...argPart }
				: { kind: "script", text: given(textOf(call, "script"), "script") };
	const answer = await engine.createWorkflow(
		{
			name: given(textOf(call, "name"), "name"),
			origin,
			options: optionsOf(call),
			limits: limitsOf(call),
		},
		{ signal },
	);
	if (!answer.ok) return refused(answer);
	const { data: run } = answer;
	return result(
		startedText(run, `Started run ${run.runId}${run.plan === undefined ? "" : `: ${run.plan.name}`}; the user approved it.`),
		{ kind: "started", ...started(run) },
	);
}

/**
 * `amend`: a run replaces another, or the same run is retuned in place. The signal is pi's, handed to
 * the engine.
 */
async function reviseRun(engine: Engine, call: Record<string, unknown>, signal: AbortSignal | undefined): Promise<ToolResult> {
	const choice = choiceProblem(call, "amend", ["script", "path"], 0);
	if (choice !== undefined) return invalid("workflow", [choice]);
	const runId = given(textOf(call, "run_id"), "run_id");
	const file = textOf(call, "path");
	const script = textOf(call, "script");
	const origin: ScriptOrigin | undefined =
		file !== undefined
			? { kind: "path", path: withoutAt(file) }
			: script === undefined
				? undefined
				: { kind: "script", text: script };
	const answer = await engine.amendRun(
		{
			runId,
			...(origin === undefined ? {} : { origin }),
			options: optionsOf(call),
			limits: limitsOf(call),
		},
		{ signal },
	);
	if (!answer.ok) return refused(answer);
	const { data: run } = answer;
	const lead =
		run.runId === runId
			? `Run ${run.runId} keeps its script and was retuned in place: nothing was stopped and nothing runs again.`
			: `Run ${run.runId} replaces ${runId} and is ${run.status}; the finished work of the old run is imported into it.`;
	return result(startedText(run, lead), { kind: "started", ...started(run) });
}

/** `save`: a script is stored under a name, over one that is stored there only when the call says so. Nothing runs. */
async function storeWorkflow(engine: Engine, call: Record<string, unknown>): Promise<ToolResult> {
	const choice = choiceProblem(call, "save", ["script", "script_path"], 1);
	if (choice !== undefined) return invalid("workflow", [choice]);
	const source = await readSource(engine.cwd, textOf(call, "script"), textOf(call, "script_path"), "saved.ts");
	if (!source.ok) return invalid("workflow", [source.problem]);
	const scope = textOf(call, "scope");
	const description = textOf(call, "description");
	const whenToUse = textOf(call, "when_to_use");
	const declarations = field(call, "arg_declarations");
	const overwrite = field(call, "overwrite");
	const answer = await engine.save({
		name: given(textOf(call, "name"), "name"),
		scope: scope === "global" ? "global" : "project",
		...(description === undefined ? {} : { description }),
		...(whenToUse === undefined ? {} : { whenToUse }),
		...(isRecord(declarations) ? { args: declarations as Record<string, SavedArg> } : {}),
		...(overwrite === undefined ? {} : { overwrite: overwrite === true }),
		script: source.source.text,
	});
	if (!answer.ok) return refused(answer);
	const workflow = answer.data;
	return result(
		`Saved workflow ${workflow.name} (${workflow.scope}) at ${workflow.path}. ` +
			`Start it with workflow, action "create", and saved: ${json(workflow.name)}.`,
		{ kind: "saved", workflow },
	);
}

/** `list_saved`: what is stored, and which file cannot be used. */
async function listStored(engine: Engine): Promise<ToolResult> {
	const listing = await engine.listSaved();
	const lines = [
		listing.workflows.length === 0 ? "No saved workflow is stored." : `${listing.workflows.length} saved workflows:`,
	];
	for (const workflow of listing.workflows) {
		const args =
			workflow.args === undefined
				? ""
				: ` · args ${Object.entries(workflow.args)
						.map(([name, arg]) => argText(name, arg))
						.join(", ")}`;
		lines.push(`${workflow.name} (${workflow.scope}) · ${workflow.description} · ${workflow.path}${args}`);
	}
	for (const damaged of listing.damaged) {
		lines.push(`${damaged.name} (${damaged.scope}) cannot be used: ${damaged.reason} · ${damaged.path}`);
	}
	if (listing.workflows.length === 0) lines.push('Store one with workflow, action "save".');
	return result(lines.join("\n"), { kind: "savedList", workflows: listing.workflows, damaged: listing.damaged });
}

/** `eval`: a snippet runs now and its value comes back. The signal is pi's: an aborted call ends the snippet. */
async function runSnippet(engine: Engine, call: Record<string, unknown>, signal: AbortSignal | undefined): Promise<ToolResult> {
	const choice = choiceProblem(call, "eval", ["script", "path"], 1);
	if (choice !== undefined) return invalid("workflow", [choice]);
	const source = await readSource(engine.cwd, textOf(call, "script"), textOf(call, "path"), "snippet.ts");
	if (!source.ok) return invalid("workflow", [source.problem]);
	const answer = await engine.evalSnippet(source.source, numberOf(call, "eval_timeout_ms", EVAL_TIMEOUT_MS), { signal });
	if (!answer.ok) return refused(answer);
	return result(json(answer.data.value), { kind: "eval", value: answer.data.value });
}

/** `list`: every run of the workspace, newest first. */
function listRuns(engine: Engine): ToolResult {
	const now = Date.now();
	const records = [...engine.runs()].sort((left, right) => createdAt(right) - createdAt(left));
	const lines = [records.length === 0 ? "No run of this workspace is known." : `${count("run", records.length)}, newest first:`];
	for (const record of records) lines.push(runLine(runSummary(record, now), record.sessionId !== engine.sessionId));
	return result(lines.join("\n"), { kind: "runs", runs: records.map((record) => runSummary(record, now)) });
}

/** `wait`: the call blocks until the run settles, waits on the model, times out, or pi aborts it. The run is never stopped. */
async function waitRun(engine: Engine, call: Record<string, unknown>, signal: AbortSignal | undefined): Promise<ToolResult> {
	const timeoutMs = numberOf(call, "timeout_ms", WAIT_TIMEOUT_MS);
	const answer = await engine.waitFor(given(textOf(call, "run_id"), "run_id"), timeoutMs, signal);
	if (!answer.ok) return refused(answer);
	const reason = waitReason(answer.data, signal);
	return result(waitText({ snapshot: answer.data, reason }, timeoutMs), { kind: "wait", snapshot: answer.data, reason });
}

/** `get`: the whole run as it is now. */
function lookRun(engine: Engine, call: Record<string, unknown>): ToolResult {
	const answer = engine.snapshot(given(textOf(call, "run_id"), "run_id"));
	if (!answer.ok) return refused(answer);
	return result(snapshotText(answer.data), { kind: "snapshot", snapshot: answer.data });
}

/** `stop`, `discard`, `pause`, or `resume`: one call of the engine, and the status the run has then. */
async function controlRun(
	engine: Engine,
	method: "stop" | "discard" | "pause" | "resume",
	call: Record<string, unknown>,
): Promise<ToolResult> {
	const runId = given(textOf(call, "run_id"), "run_id");
	const agent = textOf(call, "agent");
	// A discard is a stop with a reason of its own, which the status alone does not say.
	if (method === "discard") {
		const discarded = await engine.discard({ runId });
		if (!discarded.ok) return refused(discarded);
		const { runId: id, status, stopReason } = discarded.data;
		return result(`Run ${id} is ${status} with the stop reason "${stopReason}". ${AFTER_CONTROL.discard}`, {
			kind: "controlled",
			runId: id,
			status,
		});
	}
	const answer =
		method === "stop"
			? await engine.stop({ runId })
			: method === "pause"
				? await engine.pause({ runId, ...(agent === undefined ? {} : { agent }) })
				: await engine.resume({ runId }, { card: false });
	if (!answer.ok) return refused(answer);
	const { runId: id, status } = answer.data;
	return result(`Run ${id} is ${status}. ${AFTER_CONTROL[method]}`, { kind: "controlled", runId: id, status });
}

/**
 * The problem of the subagent a call names in a run: one that is not in the run, or none where
 * the run has several. `undefined` when the run has the one the call names, or exactly one and the
 * call names none. The names are those of the snapshot, which is all the model knows a subagent by.
 */
function agentProblem(snapshot: RunSnapshot, agent: string | undefined): string | undefined {
	const { agents, run } = snapshot;
	const names = agents.map((candidate) => `"${candidate.name}"`).join(", ");
	if (agent === undefined) {
		if (agents.length === 1) return undefined;
		return agents.length === 0
			? `Run ${run.id} has no subagent.`
			: `Run ${run.id} has ${count("subagent", agents.length)} (${names}); name one with "agent".`;
	}
	if (agents.some((candidate) => candidate.name === agent)) return undefined;
	return agents.length === 0
		? `No subagent named "${agent}" is in run ${run.id}, which has none.`
		: `No subagent named "${agent}" is in run ${run.id}; its subagents are ${names}.`;
}

/**
 * `transcript`: the last messages of one subagent's session. A call that names no subagent of the
 * run is refused before the session is read: the engine answers nothing for such a name, which is
 * also what a subagent that said nothing leaves, so the model could not tell one from the other.
 */
function transcript(engine: Engine, call: Record<string, unknown>): ToolResult {
	const runId = given(textOf(call, "run_id"), "run_id");
	const looked = engine.snapshot(runId);
	if (!looked.ok) return refused(looked);
	if (engine.transcript === undefined) return failure("unsupported", "This session cannot read the transcript of a subagent.");
	const agent = textOf(call, "agent");
	const problem = agentProblem(looked.data, agent);
	if (problem !== undefined) return invalid("workflow_run", [problem]);
	const lines = [...engine.transcript(runId, agent, numberOf(call, "lines", TRANSCRIPT_LINES))];
	const who = agent === undefined ? "its subagent" : `subagent ${agent}`;
	return result(
		[
			`Last ${lines.length} messages of ${who} in run ${runId}, oldest first.`,
			...lines.map((line) => `${line.role}: ${line.text}`),
		].join("\n"),
		{
			kind: "transcript",
			runId,
			...(agent === undefined ? {} : { agent }),
			lines,
		},
	);
}

/** `workflow`: scripts. */
function workflowTool(engine: Engine): ToolDefinition<typeof WorkflowSchema, WorkflowToolDetails> {
	return {
		name: "workflow",
		label: "Workflow",
		description: WORKFLOW_DESCRIPTION,
		parameters: WorkflowSchema,
		async execute(_toolCallId, params, signal) {
			return guarded(async () => {
				const bad = fieldFailure(params, "workflow", WORKFLOW_FIELDS, params.action);
				if (bad !== undefined) return bad;
				const call = params as unknown as Record<string, unknown>;
				switch (params.action) {
					case "create":
						return startWorkflow(engine, call, signal);
					case "amend":
						return reviseRun(engine, call, signal);
					case "save":
						return storeWorkflow(engine, call);
					case "list_saved":
						return listStored(engine);
					default:
						return runSnippet(engine, call, signal);
				}
			});
		},
		renderCall: renderCall("workflow"),
		renderResult: renderResult("workflow"),
	};
}

/** `workflow_run`: look at and control runs. */
function workflowRunTool(engine: Engine): ToolDefinition<typeof WorkflowRunSchema, WorkflowToolDetails> {
	return {
		name: "workflow_run",
		label: "Workflow run",
		description: WORKFLOW_RUN_DESCRIPTION,
		parameters: WorkflowRunSchema,
		async execute(_toolCallId, params, signal) {
			return guarded(async () => {
				const bad = fieldFailure(params, "workflow_run", RUN_FIELDS, params.action);
				if (bad !== undefined) return bad;
				const call = params as unknown as Record<string, unknown>;
				switch (params.action) {
					case "list":
						return listRuns(engine);
					case "wait":
						return waitRun(engine, call, signal);
					case "stop":
					case "pause":
					case "resume":
					case "discard":
						return controlRun(engine, params.action, call);
					case "transcript":
						return transcript(engine, call);
					default:
						return lookRun(engine, call);
				}
			});
		},
		renderCall: renderCall("workflow_run"),
		renderResult: renderResult("workflow_run"),
	};
}

/** `workflow_steer`: guide one subagent. */
function workflowSteerTool(engine: Engine): ToolDefinition<typeof WorkflowSteerSchema, WorkflowToolDetails> {
	return {
		name: "workflow_steer",
		label: "Workflow steer",
		description: WORKFLOW_STEER_DESCRIPTION,
		parameters: WorkflowSteerSchema,
		async execute(_toolCallId, params) {
			return guarded(async () => {
				// A name that is not in the run is refused here, naming the subagents there are: the engine
				// would answer `missed`, which is also what an abort grace answers, and the two read the same.
				const looked = engine.snapshot(params.run_id);
				if (!looked.ok) return refused(looked);
				const problem = agentProblem(looked.data, params.agent);
				if (problem !== undefined) return invalid("workflow_steer", [problem]);
				const answer = await engine.steer({
					runId: params.run_id,
					agent: params.agent,
					message: params.message,
					...(params.mode === undefined ? {} : { mode: params.mode }),
				});
				if (!answer.ok) return refused(answer);
				const { state } = answer.data;
				const what =
					state === "delivered"
						? "has the message now."
						: state === "queued"
							? "was idle, so it gets the message with its next ask."
							: "could not be reached: it has no running ask and no next ask to hold the message for. Look with workflow_run get.";
				return result(`The message to ${params.agent} in run ${params.run_id} ${what}`, {
					kind: "steered",
					runId: params.run_id,
					state,
				});
			});
		},
		renderCall: renderCall("workflow_steer"),
		renderResult: renderResult("workflow_steer"),
	};
}

/** `answer`: the text reaches the subagent that asked. */
async function answerQuestion(engine: Engine, call: Record<string, unknown>): Promise<ToolResult> {
	const questionId = given(textOf(call, "question_id"), "question_id");
	const runId = given(textOf(call, "run_id"), "run_id");
	const answer = await engine.answer(runId, questionId, given(textOf(call, "message"), "message"));
	if (!answer.ok) return refused(answer);
	return result(
		answer.data
			? `The answer was delivered to question ${questionId} of run ${runId}; the subagent goes on.`
			: `Question ${questionId} of run ${runId} does not wait for an answer, so nothing was sent: it was answered already, or its run no longer runs.`,
		{ kind: "answered", questionId, delivered: answer.data },
	);
}

/** `fill_hole`: the body of a hole is compiled in place, and the run goes on with it. */
async function fillHole(engine: Engine, call: Record<string, unknown>): Promise<ToolResult> {
	const choice = choiceProblem(call, "fill_hole", ["script", "path"], 1);
	if (choice !== undefined) return invalid("workflow_reply", [choice]);
	const holeId = given(textOf(call, "hole_id"), "hole_id");
	const runId = given(textOf(call, "run_id"), "run_id");
	const source = await readSource(engine.cwd, textOf(call, "script"), textOf(call, "path"), `${holeId}.ts`);
	if (!source.ok) return invalid("workflow_reply", [source.problem]);
	const answer = await engine.fillHole(runId, holeId, source.source);
	if (!answer.ok) return refused(answer);
	const { effectivePath, scriptPath } = answer.data;
	return result(
		[
			`Hole ${holeId} of run ${runId} is filled; the run goes on with it.`,
			`Effective script: ${effectivePath}`,
			...(scriptPath === undefined ? [] : [`Script rewritten: ${scriptPath}`]),
		].join("\n"),
		{ kind: "filled", holeId, effectivePath, ...(scriptPath === undefined ? {} : { scriptPath }) },
	);
}

/** `workflow_reply`: answer a question or fill a hole. */
function workflowReplyTool(engine: Engine): ToolDefinition<typeof WorkflowReplySchema, WorkflowToolDetails> {
	return {
		name: "workflow_reply",
		label: "Workflow reply",
		description: WORKFLOW_REPLY_DESCRIPTION,
		parameters: WorkflowReplySchema,
		async execute(_toolCallId, params) {
			return guarded(async () => {
				const bad = fieldFailure(params, "workflow_reply", REPLY_FIELDS, params.action);
				if (bad !== undefined) return bad;
				const call = params as unknown as Record<string, unknown>;
				return params.action === "answer" ? answerQuestion(engine, call) : fillHole(engine, call);
			});
		},
		renderCall: renderCall("workflow_reply"),
		renderResult: renderResult("workflow_reply"),
	};
}

/** `list`: the agent definitions of the workspace, and which file cannot be used. */
function listDefinitions(engine: Engine): ToolResult {
	const definitions = engine.agentDefinitions();
	if (definitions.length === 0) return result(noDefinitionsText(engine), { kind: "definitions", definitions });
	const lines = [`${definitions.length} agent definitions:`];
	for (const entry of definitions) {
		lines.push(
			isInvalidAgentDefinition(entry)
				? `${entry.name} (${entry.scope}) cannot be used: ${entry.reason} · ${entry.path}`
				: `${entry.name} (${entry.scope})${entry.model === undefined ? "" : ` · model ${entry.model}`}` +
						`${entry.tools === undefined ? "" : ` · tools ${entry.tools.join(", ")}`} · ${entry.description.replaceAll("\n", " ")} · ${entry.path}`,
		);
	}
	return result(lines.join("\n"), { kind: "definitions", definitions });
}

/**
 * `run`: the tasks are validated, every definition they name is looked up, and the run starts. The
 * signal is pi's, handed to the engine.
 */
async function startDelegation(engine: Engine, call: Record<string, unknown>, waits: boolean, signal: AbortSignal | undefined) {
	const validation = await validateDelegateCall(call, { cwd: engine.cwd });
	if (!validation.ok) return invalid("workflow_delegate", validation.problems);
	const preflight = preflightDelegate({
		tasks: validation.tasks,
		cwd: engine.cwd,
		trusted: engine.trusted,
		agentDir: getAgentDir(),
	});
	if (!preflight.ok) return failure(preflight.error.name, preflight.error.message);
	const answer = await engine.createDelegation(
		{
			tasks: validation.tasks,
			...(validation.mode === "parallel" ? {} : { mode: validation.mode }),
			limits: limitsOf(call),
		},
		{ signal },
	);
	const tasks = validation.tasks;
	return delegationResult(
		engine,
		answer,
		tasks,
		tasks.map((task, index) => taskName(task, index)),
		waits,
		signal,
	);
}

/**
 * `resume`: one subagent of a run continues its conversation with a new task, in a run of its own.
 * The signal is pi's, handed to the engine as it is for a delegation.
 */
async function resumeDelegation(engine: Engine, call: Record<string, unknown>, waits: boolean, signal: AbortSignal | undefined) {
	const validation = await validateDelegateCall(
		{ tasks: [{ ...pick(call, RESUME_OVERRIDES), task: field(call, "task") }] },
		{ cwd: engine.cwd },
	);
	if (!validation.ok) return invalid("workflow_delegate", validation.problems);
	const [task] = validation.tasks;
	const agent = textOf(call, "agent");
	const answer = await engine.resumeDelegation(
		{
			runId: given(textOf(call, "run_id"), "run_id"),
			...(agent === undefined ? {} : { agent }),
			...given(task, "task"),
		},
		{ signal },
	);
	// The subagent keeps the name it had in the run it continues, which the call names or leaves to the run.
	const continued = agent ?? "the subagent of the run";
	return delegationResult(engine, answer, [task], [continued], waits, signal);
}

/**
 * The result of a delegation that was started: one line per task and, when the call blocks, what the
 * wait ended in. A run that was started is reported even when the wait after it fails, with what became
 * of the run, which the code of the failure says. `names` is the name each subagent is known by, which a
 * `resume` takes from the run it continues.
 */
async function delegationResult(
	engine: Engine,
	answer: EngineResult<StartedRun>,
	tasks: readonly DelegateTask[],
	names: readonly string[],
	waits: boolean,
	signal: AbortSignal | undefined,
): Promise<ToolResult> {
	if (!answer.ok) return refused(answer);
	const run = answer.data;
	const lead = `Delegation ${run.runId} started ${run.status} with ${count("task", tasks.length)}.`;
	if (!waits) {
		return result(
			[
				lead,
				...taskLines(tasks, names),
				"It goes on in the background: a completion notice brings you the answers that came as { task1, task2, … }, each cut where long, and names any task that failed; if the notice runs over its ceiling, the run record has every answer whole. A question of a subagent wakes you.",
			].join("\n"),
			{ kind: "started", ...started(run) },
		);
	}
	const waited = await engine.waitFor(run.runId, BLOCKING_WAIT_MS, signal);
	if (!waited.ok) {
		return result([lead, waitFailedText(waited)].join("\n"), { kind: "started", ...started(run) });
	}
	const wait: WaitDetails = { snapshot: waited.data, reason: waitReason(waited.data, signal) };
	// A run that settled is read task by task, each answer cut where it is long; any other end of the wait is the wait's own text.
	const body = wait.reason === "settled" ? settledDelegationText(tasks, names, wait) : waitText(wait, BLOCKING_WAIT_MS);
	return result([lead, ...taskLines(tasks, names), body].join("\n"), {
		kind: "started",
		...started(run),
		wait,
	});
}

/** `workflow_delegate`: tasks with no script. */
function workflowDelegateTool(engine: Engine): ToolDefinition<typeof WorkflowDelegateSchema, WorkflowToolDetails> {
	return {
		name: "workflow_delegate",
		label: "Workflow delegate",
		description: WORKFLOW_DELEGATE_DESCRIPTION,
		parameters: WorkflowDelegateSchema,
		async execute(_toolCallId, params, signal) {
			return guarded(async () => {
				const action = params.action ?? "run";
				const bad = fieldFailure(params, "workflow_delegate", DELEGATE_FIELDS, action);
				if (bad !== undefined) return bad;
				const call = params as unknown as Record<string, unknown>;
				const waits = field(call, "async") === false;
				if (action === "list") return listDefinitions(engine);
				return action === "resume" ? resumeDelegation(engine, call, waits, signal) : startDelegation(engine, call, waits, signal);
			});
		},
		renderCall: renderCall("workflow_delegate"),
		renderResult: renderResult("workflow_delegate"),
	};
}

// The temporary tool of the authoring of agent definitions.

/** What the model reads of `workflow_agent`, before it has seen it in an authoring. */
const WORKFLOW_AGENT_DESCRIPTION =
	"The tool of an agent-definition authoring, which /agent create or /agent edit opens; only then is it declared to you." +
	' With action "propose" you submit the complete draft of a definition: it is validated, and the user decides Save, Test run, or Discard.' +
	" A draft that does not load comes back as its validation error, for you to correct; the user never sees a draft that does not load." +
	' With action "test_run" one ask runs on the current proposal through the engine a delegation takes, which spends tokens; at most three per authoring.' +
	" You cannot write an agent file yourself: the save is the user's, from the review. At most eight proposals an authoring takes.";

/** The complete draft of a definition, as the proposal document lists it, with the persona fields of a loaded definition. */
const WorkflowAgentDraftSchema = Type.Object(
	{
		name: aText("The name of the agent: the one this authoring was opened for."),
		description: aText("One paragraph saying what the agent does, read by /agent list and by the model."),
		whenToUse: Type.Optional(aText("When to reach for the agent, one line.")),
		tools: Type.Optional(
			Type.Union([Type.String(), Type.Array(Type.String())], {
				description: 'The tools of the agent, as a comma list such as "read, grep", or [] for an agent with no tool at all.',
			}),
		),
		model: Type.Optional(aText("The model of the agent, such as provider/model. The model of the run when omitted.")),
		thinking: Type.Optional(aText("The thinking level of the agent.")),
		mcp: Type.Optional(Type.Boolean({ description: "Whether the agent may use the MCP servers configured for the session." })),
		maxToolCalls: Type.Optional(
			Type.Integer({ minimum: 0, description: "Tool calls the agent may make per ask; 0 or omitted is no limit." }),
		),
		context: Type.Optional(
			enumeration(["fresh", "fork"], "Where the agent starts: fresh is an empty conversation, fork a copy of this one."),
		),
		label: Type.Optional(aText("A short display name for the agent, at most 40 characters.")),
		enabled: Type.Optional(
			Type.Boolean({ description: "False marks the definition disabled: nothing spawns it until it is enabled." }),
		),
		system: aText("The system prompt of the agent, the body of its file."),
	},
	{ additionalProperties: false },
);

/** The parameters of `workflow_agent`. */
const WorkflowAgentSchema = Type.Object(
	{
		action: Type.Optional(
			enumeration(
				["propose", "test_run"],
				"propose submits a definition for review; test_run runs one ask on the current proposal.",
			),
		),
		draft: Type.Optional(WorkflowAgentDraftSchema),
		task: Type.Optional(
			aText("test_run: the instructions of the one ask. A propose may give the task it suggests for the review screen."),
		),
		summary: Type.Optional(aText("One sentence for the user on what changed since the previous proposal.")),
	},
	{ additionalProperties: false },
);

/**
 * `workflow_agent`: the temporary tool of an authoring. It is registered once with `defaultActive: false`, so the model is never declared it outside
 * an authoring; `/agent create` and `/agent edit` activate it with `pi.setActiveTools`, and the
 * close of the authoring takes it out in the same update. The tool itself writes nothing: a save
 * is the user's, from the review the proposal opens.
 */
function workflowAgentTool(pi: ExtensionAPI, engine: Engine): ToolDefinition<typeof WorkflowAgentSchema> {
	return {
		name: "workflow_agent",
		label: "Workflow agent",
		description: WORKFLOW_AGENT_DESCRIPTION,
		parameters: WorkflowAgentSchema,
		exposure: "direct",
		defaultActive: false,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			try {
				const answer = await handleWorkflowAgentCall(pi, engine, params as WorkflowAgentCall, authoringUiOf(ctx), signal);
				if (!answer.ok) return failure(answer.code, answer.message);
				return { content: [{ type: "text", text: bounded(answer.text) }], details: undefined };
			} catch (error) {
				return failure("internal", `The engine of the session failed: ${messageOf(error)}`);
			}
		},
	};
}

/**
 * Registers the five tools, active and declared to the model directly, and
 * the temporary `workflow_agent`, which stays inactive until an authoring opens. Each closes over
 * the engine of the session it belongs to.
 */
export function registerTools(pi: ExtensionAPI, engine: Engine): void {
	pi.registerTool(workflowTool(engine));
	pi.registerTool(workflowRunTool(engine));
	pi.registerTool(workflowSteerTool(engine));
	pi.registerTool(workflowReplyTool(engine));
	pi.registerTool(workflowDelegateTool(engine));
	pi.registerTool(workflowAgentTool(pi, engine));
}
