/**
 * The view models of the terminal display: what the terminal reads of a run. One pure function
 * each turns a `RunRecord` into a view, and a component then takes views and the current time and
 * never a record. Model-authored text (names, instructions, activities, messages, questions) is
 * cleaned to one line here, so no renderer meets an escape sequence.
 */

import type { CompiledScript, ScriptSource } from "../compiler/types.ts";
import { effectiveChildTools, type WorkflowSettings } from "../settings.ts";
import type { AgentDefinitionScope } from "../subagent/agents.ts";
import type { Limits, RunRecord, RunStatus, StepKind, StepState, StopReason } from "../types.ts";
import { cleanLine, formatDuration } from "./format.ts";

/**
 * The unions a view shares with the record, carried unchanged: whether a run is going, is held by a
 * pause, has settled, or was replaced by an amend (`RunStatus`), why it stopped before it completed
 * (`StopReason`), the facade call a step records (`StepKind`), and where a step is between being
 * issued by the script and having its result delivered (`StepState`).
 */
export type { RunStatus, StepKind, StepState, StopReason };

/** What holds a run up: nothing, the provider, the user's answer to a question, or the fill of a hole. */
export type Waiting = "none" | "provider" | "answer" | "hole";

/**
 * The state of one phase as a view. It is `PhaseStatus` and not `PhaseState`, which types.ts uses
 * for the record.
 */
export type PhaseStatus = "pending" | "active" | "done" | "failed" | "cached";

/** A budget as the terminal shows it: `used` against `limit`. No limit means unlimited. */
export interface Budget {
	used: number;
	limit?: number;
}

/** How many of something are done and how many there are in all. */
export interface Count {
	done: number;
	total: number;
}

/** One run as a header, a row of the run list, or a card reads it. */
export interface RunView {
	id: string;
	/** Cleaned to one line. */
	name: string;
	status: RunStatus;
	stopReason?: StopReason;
	/** Epoch ms. Absent while the run has not started. */
	startedAt?: number;
	/** Since the start, without the time the run was paused; `0` before the start. */
	elapsedMs: number;
	/** The model of the run as the user chose it: the override, else the `subagentModel` the engine resolves when it creates the run; empty for a record that carries neither. */
	model: string;
	maxConcurrency: number;
	/** Where the script came from: a `saved` workflow by its name, anything else by its path. */
	source: { kind: "script" | "path" | "saved" | "delegate"; label: string };
	resumedFrom?: string;
	amendedFrom?: string;
	/** What holds the run up, if anything. */
	waiting: Waiting;
	/** How long until the provider is asked again, as `4s` or `1m 05s`; absent when no step waits or the attempt is due. */
	retryIn?: string;
	error?: { name: string; message: string; location?: string };
	/** Input and output tokens of the whole run, and what they cost. */
	usage: { input: number; output: number; costUsd: number };
	/** Units: ms for `timeout`, the most tool calls of one attempt of an ask for `toolCalls`, USD for `cost`. */
	budgets: { timeout: Budget; toolCalls: Budget; cost: Budget };
}

/** One phase of the graph. `successors` holds phase indices; one not greater than `index` is a back-edge. */
export interface PhaseView {
	index: number;
	name: string;
	state: PhaseStatus;
	asks: Count;
	commands: Count;
	failed: number;
	/** How many times the phase was entered; `0` before the first time. */
	rounds: number;
	successors: number[];
}

/** One step of a run. `phase` is the index of its phase, or `-1` when the step names no phase of the run. */
export interface StepView {
	id: number;
	kind: StepKind;
	phase: number;
	/** The display name of the subagent; absent for a step that has none. */
	agent?: string;
	/** The instructions, or the command with its arguments. */
	label: string;
	state: StepState;
	/** Epoch ms. */
	startedAt?: number;
	/** Epoch ms. */
	endedAt?: number;
	/** The subagent's current tool call. */
	activity?: string;
	/** The tail of what the subagent writes while it makes no tool call: its thinking, or its reply. */
	writing?: { kind: "thinking" | "text"; tail: string };
	/** Input and output tokens of the ask. */
	tokens?: { input: number; output: number };
	error?: string;
}

/** One agent of a run and where its work stands. */
export interface AgentView {
	name: string;
	definition?: string;
	asksDone: number;
	state: "idle" | "running" | "paused";
	activity?: string;
	sessionFile?: string;
	worktree?: { path: string; branch: string };
}

/** A line the script wrote with `log`. `phase` is a phase index, or `-1`. */
export interface LogView {
	at: number;
	phase: number;
	message: string;
}

/** An item the script passed to `report`. `phase` is a phase index, or `-1`; `item` is a JSON value. */
export interface ReportView {
	at: number;
	phase: number;
	tag?: string;
	item: unknown;
}

/** Something a run produces for the user. */
export interface ArtifactView {
	id: string;
	kind: "file" | "markdown" | "chart" | "table" | "metrics" | "board";
	title: string;
	path?: string;
	primary: boolean;
}

/** A question a subagent asked and nobody has answered yet. */
export interface QuestionView {
	id: string;
	agent: string;
	question: string;
	evidence: string;
	askedAt: number;
}

/** A hole site that waits for its fill. */
export interface HoleView {
	id: string;
	name: string;
	type: string;
	prompt: string;
	line: number;
	bindings: { name: string; type: string }[];
}

/**
 * One run as the monitor detail and a card see it. `questions` holds the questions nobody has
 * answered and `holes` the holes that still wait: what the inbox of the monitor lists.
 */
export interface RunSnapshot {
	run: RunView;
	phases: PhaseView[];
	steps: StepView[];
	agents: AgentView[];
	logs: LogView[];
	reports: ReportView[];
	artifacts: ArtifactView[];
	questions: QuestionView[];
	holes: HoleView[];
	returnValue?: unknown;
}

/** An agent definition a run reads, and where it was read from: the project, or the user's agent directory. */
export interface PlanDefinition {
	name: string;
	scope: AgentDefinitionScope;
	/** The model the file names for its subagent, as `provider/model`; absent when it leaves that to the run. */
	model?: string;
	/** The thinking level the file names for its subagent; absent when it leaves that to the run. */
	thinking?: string;
}

/**
 * A model the script or an agent definition names for its subagents, which they run on unless the user
 * chooses another model for the whole run.
 */
export interface PlanModel {
	/** What names the model: the persona of an `agent(…)` call, or the definition file of an agent. */
	source: "script" | "definition";
	/** The name of the definition file, when it names the model. */
	name?: string;
	/** The model id, as `provider/model`. */
	model: string;
}

/**
 * A limit a subagent sets for itself, which narrows what the limits of the run leave it: how long
 * one of its asks may take, and how many tool calls it may make in one.
 */
export interface AgentLimitView {
	/** The name the run knows the subagent by. */
	name: string;
	/** Wall-clock time one ask may take, in ms. */
	timeoutMs?: number;
	/** Tool calls one ask may make. */
	maxToolCalls?: number;
}

/**
 * The model every subagent of a plan runs on when it names none of its own: the one the user chose over
 * the script and the definitions, else the model of the run. Empty for the model of the session.
 */
export function effectiveModel(plan: Pick<PlanView, "model" | "modelOverride">): string {
	return plan.modelOverride ?? plan.model;
}

/**
 * The thinking level every subagent of a plan runs at when its definition names none: the one the user chose
 * over the definitions and the session, else the level of the session, clamped to the model the run follows as pi
 * clamps it where the subagents run. Empty when nothing names one, which leaves the level to pi and the model.
 */
export function effectiveThinking(plan: Pick<PlanView, "thinking">): string {
	return plan.thinking;
}

/** What a new run will do: the confirmation dialog and the `workflow` result row read it. */
export interface PlanView {
	name: string;
	source: RunView["source"];
	/** The script as it was compiled, and the file the run reads. */
	script: { text: string; path: string };
	/** Every phase pending, with the totals of one round. */
	phases: PhaseView[];
	agents: number;
	asks: number;
	commands: number;
	/** One entry per distinct `world.run` command. */
	commandSet: string[];
	/** The model of the run, else the default subagent model of the settings; empty for the session model. */
	model: string;
	/** The models the script and the agent definitions name for their subagents. Empty when neither names one. */
	models: PlanModel[];
	/** The model the user chose for every subagent over what the script and the definitions name. Absent while none was chosen. */
	modelOverride?: string;
	/** The thinking level a subagent whose definition names none runs at: the level of the session, or the level the user chose, clamped to the model the run follows. Empty when nothing names one. */
	thinking: string;
	/** The thinking level the user chose for every subagent, as they chose it; `thinking` says the level in effect. Absent while none was chosen. */
	thinkingOverride?: string;
	maxConcurrency: number;
	/** The working tools of a subagent that names none of its own. */
	tools: string[];
	mcp: boolean;
	/** Nothing is used yet. */
	budgets: RunView["budgets"];
	/**
	 * The agent definitions the run reads, in the order the script names them, each with where it was
	 * read from. Empty when the run reads none.
	 */
	definitions: PlanDefinition[];
	/**
	 * The limits the subagents set for themselves, in the order the script names them. Left out when
	 * no subagent sets any, and by a plan made before anything read them from the script.
	 */
	agentLimits?: AgentLimitView[];
	/** One line per back-edge of the graph: the loop it closes has no fixed bound. */
	warnings: string[];
}

/** One row of the run list and one block of the live panel; `RunView` carries the usage and the waiting state. */
export interface RunSummary {
	run: RunView;
	phasesFinished: number;
	phasesTotal: number;
	asks: Count;
	/** The title of the primary artifact, once the run has one. */
	primaryArtifact?: string;
}

/**
 * What `planView` needs beside the run record. The record holds the name, the source, the options,
 * and the limits; the rest of the plan comes from here.
 */
export interface PlanInput {
	/** The compiled script: its phase totals, its counts, and its command set. */
	script: CompiledScript;
	/** The script as it was compiled: its text, and the file its diagnostics name. */
	source: ScriptSource;
	/** The settings of the extension: the tools of a subagent, and the model a run follows when it names none. */
	settings: WorkflowSettings;
	/**
	 * The agent definitions the references of the script read, each with where it was read from, as
	 * the engine resolved them. Omitted is none.
	 */
	definitions?: readonly PlanDefinition[];
	/** The thinking level of the session, the default of a subagent whose definition names none. Omitted when the session names none. */
	thinking?: string;
	/**
	 * The limits the subagents of the script set for themselves, as the engine read them from it.
	 * Omitted is none.
	 */
	agentLimits?: readonly AgentLimitView[];
}

/** A step that reached its end: its result was produced, replayed, or taken from the cache of an amend. */
const FINISHED: ReadonlySet<StepState> = new Set<StepState>(["done", "failed", "replayed", "cached"]);

/** An ISO time of a record as epoch ms, or `undefined` when it is absent or not a time. */
function parseTime(value: string | undefined): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? undefined : ms;
}

/** The cleaned text, or `undefined` when there was none. */
function cleaned(text: string | undefined): string | undefined {
	return text === undefined ? undefined : cleanLine(text);
}

/** The index of every phase of the record, by name. */
function phasePositions(record: RunRecord): Map<string, number> {
	return new Map(record.phases.map((node) => [node.name, node.index]));
}

/** A limit as a view carries it: `0` and an omitted limit are no limit. */
function limitOf(value: number | undefined): number | undefined {
	return value !== undefined && value > 0 ? value : undefined;
}

/** The time a run has been going: since its start, without every pause, and only up to `now` or to its end. */
function elapsedOf(record: RunRecord, now: number): number {
	const startedAt = parseTime(record.startedAt);
	if (startedAt === undefined) {
		return 0;
	}
	const end = parseTime(record.endedAt) ?? now;
	const heldNow = record.pausedAt === undefined || record.endedAt !== undefined ? 0 : Math.max(0, now - record.pausedAt);
	return Math.max(0, end - startedAt - record.pausedMs - heldNow);
}

/** What holds the run up: a question nobody answered, a hole that waits, or a step the provider sent away. */
function waitingOf(record: RunRecord): Waiting {
	if (record.status !== "running") {
		return "none";
	}
	if (record.questions.some((question) => question.answeredAt === undefined)) {
		return "answer";
	}
	if (record.holes.some((hole) => hole.status === "waiting")) {
		return "hole";
	}
	if (record.steps.some((step) => step.state === "waiting-provider")) {
		return "provider";
	}
	return "none";
}

/** The budgets of a run: the elapsed time, the most tool calls of an ask, and the cost, each against its limit. */
function budgetsOf(limits: Limits, elapsedMs: number, mostToolCalls: number, cost: number): RunView["budgets"] {
	return {
		timeout: { used: elapsedMs, limit: limitOf(limits.timeoutMs) },
		toolCalls: { used: mostToolCalls, limit: limitOf(limits.maxToolCalls) },
		cost: { used: cost, limit: limitOf(limits.maxCost) },
	};
}

/** The most tool calls one attempt of an ask of the run made; a step that carries no count made none. */
function mostToolCallsOf(record: RunRecord): number {
	return Math.max(0, ...record.steps.map((step) => step.toolCalls ?? 0));
}

/**
 * How long until the provider is asked again: the time left until the next attempt that is not due
 * yet among the steps that wait for the provider. Nothing when none waits or every attempt is due.
 */
function retryInOf(record: RunRecord, now: number): string | undefined {
	const due = record.steps.filter(
		(step) => step.state === "waiting-provider" && step.retryAt !== undefined && step.retryAt > now,
	);
	if (due.length === 0) {
		return undefined;
	}
	const next = Math.min(...due.map((step) => step.retryAt ?? now));
	return formatDuration(next - now);
}

/** Where the script came from, as a header or a dialog names it. */
function sourceOf(record: RunRecord): RunView["source"] {
	return {
		kind: record.source.kind,
		label: record.source.kind === "saved" ? (record.source.name ?? "") : record.scriptPath,
	};
}

/** The run as a header, a row of the run list, or a card reads it. */
export function runView(record: RunRecord, now: number): RunView {
	const elapsedMs = elapsedOf(record, now);
	const cost = record.usage.cost;
	return {
		id: record.id,
		name: cleanLine(record.name),
		status: record.status,
		stopReason: record.stopReason,
		startedAt: parseTime(record.startedAt),
		elapsedMs,
		model: record.options.modelOverride ?? record.options.subagentModel ?? "",
		maxConcurrency: record.options.maxConcurrency,
		source: sourceOf(record),
		resumedFrom: record.resumedFrom,
		amendedFrom: record.importedFrom,
		waiting: waitingOf(record),
		retryIn: retryInOf(record, now),
		error:
			record.error === undefined
				? undefined
				: { name: cleanLine(record.error.name), message: cleanLine(record.error.message), location: record.error.location },
		usage: { input: record.usage.input, output: record.usage.output, costUsd: cost },
		budgets: budgetsOf(record.limits, elapsedMs, mostToolCallsOf(record), cost),
	};
}

/**
 * The phases of the run in index order, with the state, the rounds, and the counts of each.
 *
 * A phase that repeats finishes its steps again in every round, while its totals are those of one
 * round, so `done` is held at `total`. `failed` counts every failed step of the phase, whatever its
 * kind.
 */
export function phaseViews(record: RunRecord): PhaseView[] {
	const finished = (name: string, kind: StepKind): number =>
		record.steps.filter((step) => step.phase === name && step.kind === kind && FINISHED.has(step.state)).length;
	return record.phases.map((node): PhaseView => {
		const state = record.phaseStates.find((entry) => entry.index === node.index);
		return {
			index: node.index,
			name: cleanLine(node.name),
			state: state?.state ?? "pending",
			asks: { done: Math.min(finished(node.name, "ask"), node.asks), total: node.asks },
			commands: { done: Math.min(finished(node.name, "run"), node.commands), total: node.commands },
			failed: record.steps.filter((step) => step.phase === node.name && step.state === "failed").length,
			rounds: state?.entered ?? 0,
			successors: [...node.successors],
		};
	});
}

/** The steps of the run, in the order the script issued them. */
export function stepViews(record: RunRecord): StepView[] {
	const positions = phasePositions(record);
	return record.steps.map((step) => ({
		id: step.id,
		kind: step.kind,
		phase: positions.get(step.phase) ?? -1,
		agent: cleaned(step.agent),
		label: cleanLine(step.label),
		state: step.state,
		startedAt: step.startedAt,
		endedAt: step.endedAt,
		activity: cleaned(step.activity),
		writing:
			step.writing === undefined
				? undefined
				: { kind: step.writing.kind === "thinking" ? "thinking" : "text", tail: cleanLine(step.writing.tail) },
		tokens: step.usage === undefined ? undefined : { input: step.usage.input, output: step.usage.output },
		error: cleaned(step.error),
	}));
}

/** The agents of the run, in the order the script declared them. */
export function agentViews(record: RunRecord): AgentView[] {
	return record.agents.map((agent) => ({
		name: cleanLine(agent.name),
		definition: agent.definition,
		asksDone: agent.asks,
		state: agent.state,
		activity: cleaned(agent.activity),
		sessionFile: agent.sessionFile,
		worktree: agent.worktree === undefined ? undefined : { path: agent.worktree.path, branch: agent.worktree.branch },
	}));
}

/** The whole run as the monitor detail reads it. */
export function runSnapshot(record: RunRecord, now: number): RunSnapshot {
	const positions = phasePositions(record);
	return {
		run: runView(record, now),
		phases: phaseViews(record),
		steps: stepViews(record),
		agents: agentViews(record),
		logs: record.logs.map((log) => ({ at: log.at, phase: positions.get(log.phase) ?? -1, message: cleanLine(log.message) })),
		reports: record.reports.map((report) => ({
			at: report.at,
			phase: positions.get(report.phase) ?? -1,
			tag: cleaned(report.tag),
			item: report.item,
		})),
		artifacts: record.artifacts.map((artifact) => ({
			id: artifact.id,
			kind: artifact.kind,
			title: cleanLine(artifact.title),
			path: artifact.path,
			primary: artifact.primary,
		})),
		questions: record.questions
			.filter((question) => question.answeredAt === undefined)
			.map((question) => ({
				id: question.id,
				agent: cleanLine(question.agent),
				question: cleanLine(question.question),
				evidence: cleanLine(question.evidence),
				askedAt: question.askedAt,
			})),
		holes: record.holes
			.filter((hole) => hole.status === "waiting")
			.map((hole) => ({
				id: hole.id,
				name: cleanLine(hole.name),
				type: cleanLine(hole.typeName),
				prompt: cleanLine(hole.prompt),
				line: hole.line,
				bindings: hole.bindings.map((binding) => ({ ...binding })),
			})),
		returnValue: record.result?.value,
	};
}

/** The run as one row of the run list and one block of the live panel read it. */
export function runSummary(record: RunRecord, now: number): RunSummary {
	const phases = phaseViews(record);
	const primary = record.artifacts.find((artifact) => artifact.primary);
	return {
		run: runView(record, now),
		phasesFinished: phases.filter((phase) => phase.state === "done" || phase.state === "cached").length,
		phasesTotal: phases.length,
		asks: phases.reduce((asks: Count, phase) => ({ done: asks.done + phase.asks.done, total: asks.total + phase.asks.total }), {
			done: 0,
			total: 0,
		}),
		primaryArtifact: primary === undefined ? undefined : cleanLine(primary.title),
	};
}

/** One warning per back-edge of the graph: the loop it closes has no fixed bound of its own. */
function loopWarnings(phases: readonly PhaseView[]): string[] {
	const warnings: string[] = [];
	for (const phase of phases) {
		for (const target of phase.successors) {
			if (target <= phase.index && phases[target] !== undefined) {
				warnings.push(`the loop ${phases[target].name} → ${phase.name} has no fixed bound; only the budgets stop it`);
			}
		}
	}
	return warnings;
}

/** What the run will do, from the record of the run and from what it was compiled. */
export function planView(record: RunRecord, input: PlanInput): PlanView {
	const { script, source, settings } = input;
	const phases: PhaseView[] = script.phases.map((phase) => ({
		index: phase.index,
		name: cleanLine(phase.name),
		state: "pending",
		asks: { done: 0, total: phase.asks },
		commands: { done: 0, total: phase.commands },
		failed: 0,
		rounds: 0,
		successors: [...phase.successors],
	}));
	// The name, the scope, the model, and the thinking level are carried: the rest of what a definition file holds is not shown anywhere.
	const definitions: PlanDefinition[] = (input.definitions ?? []).map(({ name, scope, model, thinking }) => ({
		name,
		scope,
		...(model === undefined ? {} : { model }),
		...(thinking === undefined ? {} : { thinking }),
	}));
	// A model is listed once for the script however many personas name it, and once per definition that names it.
	const models: PlanModel[] = [];
	for (const model of script.models) {
		if (!models.some((entry) => entry.source === "script" && entry.model === model)) models.push({ source: "script", model });
	}
	for (const definition of definitions) {
		if (definition.model !== undefined) models.push({ source: "definition", name: definition.name, model: definition.model });
	}
	const modelOverride = record.options.modelOverride;
	const thinkingOverride = record.options.thinkingOverride;
	// A subagent that sets no limit is left out: `0` is no limit here, as it is for the limits of the run.
	const agentLimits: AgentLimitView[] = (input.agentLimits ?? []).flatMap((agent) => {
		const timeoutMs = limitOf(agent.timeoutMs);
		const maxToolCalls = limitOf(agent.maxToolCalls);
		if (timeoutMs === undefined && maxToolCalls === undefined) return [];
		return [
			{
				name: cleanLine(agent.name),
				...(timeoutMs === undefined ? {} : { timeoutMs }),
				...(maxToolCalls === undefined ? {} : { maxToolCalls }),
			},
		];
	});
	return {
		name: cleanLine(record.name),
		source: sourceOf(record),
		script: { text: source.text, path: record.scriptPath || source.path },
		phases,
		agents: script.agentNames.length + script.agentRefs.length,
		asks: script.askCount,
		commands: script.commands.length,
		commandSet: [...script.commands],
		model: record.options.subagentModel || settings.subagentModel,
		models,
		...(modelOverride === undefined ? {} : { modelOverride }),
		thinking: input.thinking ?? "",
		...(thinkingOverride === undefined ? {} : { thinkingOverride }),
		maxConcurrency: record.options.maxConcurrency,
		tools: effectiveChildTools(settings, process.platform),
		mcp: record.options.mcp,
		budgets: budgetsOf(record.limits, 0, 0, 0),
		definitions,
		...(agentLimits.length === 0 ? {} : { agentLimits }),
		warnings: loopWarnings(phases),
	};
}
