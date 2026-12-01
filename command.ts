/**
 * `/subflow` and `/workflow`: the two commands of the user.
 *
 * `/subflow` manages the runs of a workspace: the monitor in the terminal UI, the lists, and the
 * control of a run. `/workflow` makes a workflow: a goal the model of the session authors with the
 * `workflow` tool, a scaffold to edit, and the listing of what is stored.
 *
 * Each command parses its arguments, calls the engine of the session once, and prints what came
 * back through `commandOutput`, so nothing it prints reaches the model of the session. Neither does
 * any of the work itself: the monitor, the doctor, the limits, the control of a run, the compiling
 * and the storing of a script, and the approval of a start are the engine's. The one thing
 * `/workflow` does outside the engine is hand a goal to the model of the session, which is what a
 * command of pi is for.
 *
 * A line that starts with `✗` is drawn as an error and one that starts with `!` as a warning, as the
 * lines of the doctor do; every other line is plain text with the glyphs of the terminal display.
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { formatDoctorLine } from "./doctor.ts";
import type { SessionLimits, StatusSnapshot } from "./integration/events.ts";
import { type CommandOutput, commandOutputFor } from "./notify.ts";
import type { Engine } from "./tools.ts";
import { cleanLine, formatDuration, formatTokens, formatUsd, spanText } from "./tui/format.ts";
import { graphLine } from "./tui/graph.ts";
import { type RunSnapshot, type RunStatus, type RunView, runSummary } from "./tui/view.ts";
import type { RunRecord, StopReason } from "./types.ts";

/** The mode a session runs in: the terminal UI, or one that has no screen for a component. */
type Mode = ExtensionCommandContext["mode"];

/** The arguments `/subflow` takes, in the order its usage lists them. */
type Argument =
	| "monitor"
	| "list"
	| "status"
	| "stop"
	| "resume"
	| "pause"
	| "discard"
	| "steer"
	| "save"
	| "run"
	| "widget"
	| "doctor"
	| "help";

/** What `/subflow` was asked to do. */
export type SubflowCommand =
	| { kind: "monitor" }
	| { kind: "list" }
	| { kind: "status"; runId?: string }
	| { kind: "stop"; runId: string }
	| { kind: "resume"; runId: string }
	| { kind: "pause"; runId: string }
	| { kind: "discard"; runId: string }
	| { kind: "steer"; runId: string; message: string }
	| { kind: "save"; runId: string; name: string }
	| { kind: "run"; name: string; args?: string }
	| { kind: "widget"; on: boolean }
	| { kind: "widget-expanded"; on: boolean }
	| { kind: "doctor" }
	| { kind: "help" }
	| { kind: "unknown"; args: string };

/** What a row needs of a run: what it is called, where it stands, and what holds it up. */
interface RowRun {
	id: string;
	name: string;
	status: RunStatus;
	stopReason?: StopReason;
	waiting: RunView["waiting"];
}

/** The glyph of a run by its status. */
const GLYPHS: Readonly<Record<RunStatus, string>> = {
	running: "◉",
	paused: "║",
	completed: "✓",
	errored: "✗",
	stopped: "!",
	superseded: "›",
};

/** What holds a run up: the glyph that stands in for the one of its status, and the words. */
const WAITING: Readonly<Record<RunView["waiting"], { glyph: string; text: string }>> = {
	none: { glyph: "", text: "" },
	provider: { glyph: "…", text: "waiting for the provider" },
	answer: { glyph: "?", text: "waiting for your answer" },
	hole: { glyph: "+", text: "waiting for a hole fill" },
};

/** The statuses a run is going in: it holds a slot among the active runs. */
const GOING: ReadonlySet<RunStatus> = new Set<RunStatus>(["running", "paused"]);

/** The arguments of the usage, each with what it does. */
const USAGE: Readonly<Record<Argument, readonly [string, string]>> = {
	monitor: ["", "open the monitor, or a summary where there is none"],
	list: ["list", "every run of this workspace, newest first"],
	status: ["status [<id>]", "the limits of the session, and every run or one"],
	stop: ["stop <id>", "stop a run"],
	resume: ["resume <id>", "continue a paused run, or replay a stopped one"],
	pause: ["pause <id>", "hold a run: nothing new starts until it is resumed"],
	discard: ["discard <id>", "give up a stopped run for good, after you confirm it"],
	steer: ["steer <id> <message...>", "guide the one subagent of a run while it works"],
	save: ["save <id> <name>", "store the script of a run as a saved workflow"],
	run: ["run <name> [<args>]", "start a saved workflow by name, with its approval first"],
	widget: ["widget on|off", "show the live panel, or remove it; `widget expanded on|off` folds and expands its one run"],
	doctor: ["doctor", "check that a run can work here"],
	help: ["help", "this usage"],
};

/** The arguments in the order the usage lists them. */
const ARGUMENTS: readonly Argument[] = [
	"monitor",
	"list",
	"status",
	"stop",
	"resume",
	"pause",
	"discard",
	"steer",
	"save",
	"run",
	"widget",
	"doctor",
	"help",
];

/** The width of the written column of the usage: the longest of what the arguments are written as. */
const USAGE_WIDTH = Math.max(...ARGUMENTS.map((argument) => USAGE[argument][0].length));

/** The width the phase graph of `status <id>` is drawn at; the lines of a command have no width of their own. */
const GRAPH_WIDTH = 100;

/** How many drafts of past runs `/workflow list` shows. */
const DRAFTS_SHOWN = 5;

/**
 * Reads the arguments of `/subflow` as pi hands them to the handler: the text after the command
 * name, with any spacing. The message of a steer and the arguments of a run keep the spacing they
 * were typed with. Never throws.
 */
export function parseSubflowCommand(args: string): SubflowCommand {
	const trimmed = args.trim();
	const words = trimmed.split(/\s+/).filter((word) => word !== "");
	const [head, second, ...rest] = words;
	const unknown = (): SubflowCommand => ({ kind: "unknown", args: trimmed });
	// The text after the id, as it was typed: the message of a steer and the arguments of a run are not one word.
	const tail = /\S+\s+\S+(?:\s+([\s\S]+))?$/.exec(trimmed);
	const remainder = tail?.[1]?.trim() ?? "";
	switch (head) {
		case undefined:
			return { kind: "monitor" };
		case "monitor":
			return second === undefined ? { kind: "monitor" } : unknown();
		case "list":
			return second === undefined ? { kind: "list" } : unknown();
		case "status":
			return second === undefined ? { kind: "status" } : rest.length === 0 ? { kind: "status", runId: second } : unknown();
		case "stop":
		case "resume":
		case "pause":
		case "discard":
			return second !== undefined && rest.length === 0 ? { kind: head, runId: second } : unknown();
		case "steer":
			return second !== undefined && remainder !== "" ? { kind: "steer", runId: second, message: remainder } : unknown();
		case "save":
			return second !== undefined && rest.length === 1 ? { kind: "save", runId: second, name: rest[0] } : unknown();
		case "run":
			// The arguments are one JSON value, which is many words: what follows the name is taken as
			// it was typed, and refused as a usage when it is no JSON object.
			if (second === undefined) return unknown();
			return remainder === "" ? { kind: "run", name: second } : { kind: "run", name: second, args: remainder };
		case "widget": {
			if (second === "on" || second === "off") return rest.length === 0 ? { kind: "widget", on: second === "on" } : unknown();
			// The form of the panel is a second word after `widget`: `widget expanded on` and `widget expanded off`.
			if (second === "expanded" && rest.length === 1 && (rest[0] === "on" || rest[0] === "off")) {
				return { kind: "widget-expanded", on: rest[0] === "on" };
			}
			return unknown();
		}
		case "doctor":
			return second === undefined ? { kind: "doctor" } : unknown();
		case "help":
			return second === undefined ? { kind: "help" } : unknown();
		default:
			return unknown();
	}
}

/**
 * Registers `/subflow`, which manages the runs of the workspace. Without arguments it opens the
 * monitor of the terminal UI; in every other mode, and for every other argument, it prints through
 * `output`: an entry of the transcript where an entry is drawn, and the standard output of pi in
 * print mode, where nothing handles an entry. Whatever the engine throws is
 * printed as a failing line instead of reaching pi. A test hands in an `output` of its own, so that
 * nothing reaches the standard output.
 */
export function registerSubflowCommand(pi: ExtensionAPI, engine: Engine, output: CommandOutput = commandOutputFor): void {
	pi.registerCommand("subflow", {
		description:
			"Runs of this workspace: the monitor; or list, status [<id>], stop <id>, resume <id>, pause <id>, discard <id>, steer <id> <message>, save <id> <name>, run <name> [<args>], widget on|off, widget expanded on|off, doctor",
		handler: async (args, ctx) => {
			try {
				const lines = await runSubflow(engine, parseSubflowCommand(args), ctx, confirmOf(ctx));
				if (lines !== undefined) output(pi, lines, ctx.mode);
			} catch (error) {
				output(pi, [`✗ /subflow failed: ${messageOf(error)}`], ctx.mode);
			}
		},
	});
}

/** What asks the user a yes-or-no question: the `ui.confirm` of the session where a dialog can be shown. */
type Confirm = (title: string, message: string) => Promise<boolean>;

/**
 * The confirm of the session, or `undefined` where no dialog can be shown: the answer of a discard
 * is asked in the terminal UI and in RPC mode, and refused in plain text in the other modes.
 */
function confirmOf(ctx: ExtensionCommandContext): Confirm | undefined {
	if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return undefined;
	return (title, message) => ctx.ui.confirm(title, message);
}

/** The lines one invocation of `/subflow` prints, or `undefined` when it opened the monitor and prints nothing. */
async function runSubflow(engine: Engine, command: SubflowCommand, ctx: ExtensionCommandContext, confirm: Confirm | undefined) {
	switch (command.kind) {
		case "monitor":
			if (ctx.mode === "tui") {
				await engine.openMonitor();
				return undefined;
			}
			return summaryLines(engine.status());
		case "list":
			return listLines(engine.runs());
		case "status":
			return command.runId === undefined ? summaryLines(engine.status()) : runLines(engine, command.runId);
		case "stop":
		case "resume":
		case "pause":
			return controlled(engine, command.kind, command.runId);
		case "discard": {
			if (confirm === undefined) {
				return [
					"✗ Discarding needs an answer, and no dialog can be shown here.",
					"Stop the run instead with /subflow stop, which asks nothing: a run nothing drives is not started again when a session starts.",
				];
			}
			const yes = await confirm(
				`Discard run ${command.runId}?`,
				"It is marked stopped for good: it is never resumed, and its artifacts stay only until retention deletes the run.",
			);
			if (!yes) return [`Nothing was discarded: run ${command.runId} stays as it is.`];
			return controlled(engine, "discard", command.runId);
		}
		case "steer":
			return steerLines(engine, command.runId, command.message);
		case "save":
			return saveLines(engine, command.runId, command.name);
		case "run":
			return runSaved(engine, command.name, command.args);
		case "widget":
			engine.setPanel(command.on);
			return [panelLine(engine, command.on, ctx.mode)];
		case "widget-expanded":
			engine.setPanelExpanded(command.on);
			return [expandedLine(engine, command.on, ctx.mode)];
		case "doctor":
			return (await engine.doctor()).map(formatDoctorLine);
		case "help":
			return usageLines("");
		default:
			return usageLines(command.args);
	}
}

/** The lines of `stop <id>`, `resume <id>`, `pause <id>`, and `discard <id>`: one call of the engine, and the status the run has then. */
async function controlled(engine: Engine, method: "stop" | "resume" | "pause" | "discard", runId: string): Promise<string[]> {
	if (method === "stop") {
		const answer = await engine.stop({ runId });
		if (!answer.ok) return failed(answer);
		// A stop of a run that nothing drove discards it: nothing was stopped, and the line says so.
		const discarded =
			"stopReason" in answer.data && answer.data.stopReason === "discard" ? " Nothing drove it, so it is discarded." : "";
		return [`✓ Run ${answer.data.runId} is ${answer.data.status}.${discarded}`];
	}
	if (method === "pause") {
		const answer = await engine.pause({ runId });
		if (!answer.ok) return failed(answer);
		return [`✓ Run ${answer.data.runId} is ${answer.data.status}. Nothing new starts until it is resumed.`];
	}
	if (method === "discard") {
		const answer = await engine.discard({ runId });
		if (!answer.ok) return failed(answer);
		return [
			`✓ Run ${answer.data.runId} is ${answer.data.status} with the stop reason "${answer.data.stopReason}". It is not resumed when a session starts, and its artifacts stay until retention deletes the run.`,
		];
	}
	const answer = await engine.resume({ runId });
	if (!answer.ok) return failed(answer);
	return [`✓ Run ${answer.data.runId} is ${answer.data.status}.`];
}

/** The one failing line a refused call of the engine prints. */
function failed(answer: { code: string; message: string }): string[] {
	return [`✗ ${answer.code}: ${answer.message}`];
}

/**
 * The lines of `steer <id> <message...>`: the same path as the `workflow_steer` tool, with the mode
 * `steer`. The run is looked at first, so that a run with no subagent or with several is refused
 * here, naming what it has, instead of the message going nowhere.
 */
async function steerLines(engine: Engine, runId: string, message: string): Promise<string[]> {
	const looked = engine.snapshot(runId);
	if (!looked.ok) return [`✗ ${looked.code}: ${looked.message}`];
	const agents = looked.data.agents;
	if (agents.length === 0) return [`✗ Run ${runId} has no subagent to steer.`];
	if (agents.length > 1) {
		const names = agents.map((agent) => `"${agent.name}"`).join(", ");
		return [
			`✗ Run ${runId} has ${agents.length} subagents (${names}); steer one of them from the monitor, or with workflow_steer.`,
		];
	}
	const agent = agents[0]?.name ?? "";
	const answer = await engine.steer({ runId, agent, message, mode: "steer" });
	if (!answer.ok) return [`✗ ${answer.code}: ${answer.message}`];
	const { state } = answer.data;
	const what =
		state === "delivered"
			? "has the message now."
			: state === "queued"
				? "was idle, so it gets the message with its next ask."
				: "could not be reached: it has no running ask and no next ask to hold the message for.";
	return [`✓ The subagent ${agent} of run ${runId} ${what}`];
}

/**
 * The lines of `save <id> <name>`: the same path as the save action of the `workflow` tool. The
 * script of the run goes to the engine, which compiles it and stores it; a name that is stored
 * already is refused by the engine, unless the user asks to overwrite it there.
 */
async function saveLines(engine: Engine, runId: string, name: string): Promise<string[]> {
	const looked = engine.snapshot(runId);
	if (!looked.ok) return [`✗ ${looked.code}: ${looked.message}`];
	const { source } = looked.data.run;
	if (source.kind === "delegate") return [`✗ Run ${runId} was a delegation, which has no script to save.`];
	if (source.kind === "saved") {
		return [`✗ Run ${runId} came from the saved workflow ${JSON.stringify(source.label)}; it is saved already.`];
	}
	let script: string;
	try {
		script = readFileSync(source.label, "utf8");
	} catch (error) {
		return [`✗ The script of the run, at ${source.label}, cannot be read: ${messageOf(error)}`];
	}
	const answer = await engine.save({
		name,
		scope: "project",
		description: `The script of run ${runId}, saved with /subflow save.`,
		script,
	});
	if (!answer.ok) return [`✗ ${answer.code}: ${answer.message}`];
	const workflow = answer.data;
	return [
		`✓ Saved workflow ${workflow.name} (${workflow.scope}) at ${workflow.path}.`,
		`Start it with /subflow run ${workflow.name}.`,
	];
}

/**
 * The lines of `run <name> [<args>]`: the same path as the create action of the `workflow` tool
 * with a saved workflow, so the plan is shown for approval before anything runs. The arguments,
 * when they are given, are one JSON object; anything else is a usage.
 */
async function runSaved(engine: Engine, name: string, rawArgs: string | undefined): Promise<string[]> {
	let args: Record<string, unknown> | undefined;
	if (rawArgs !== undefined) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawArgs) as unknown;
		} catch {
			return usageLines(
				`run ${name} ${rawArgs}`,
				`✗ The arguments of a saved workflow are one JSON object; this is not: ${rawArgs}`,
			);
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return usageLines(
				`run ${name} ${rawArgs}`,
				`✗ The arguments of a saved workflow are one JSON object; this is not: ${rawArgs}`,
			);
		}
		args = parsed as Record<string, unknown>;
	}
	const answer = await engine.createWorkflow({
		name,
		origin: { kind: "saved", name, ...(args === undefined ? {} : { args }) },
	});
	if (!answer.ok) return [`✗ ${answer.code}: ${answer.message}`];
	const started = answer.data;
	return [`✓ Run ${started.runId} is ${started.status}.`];
}

/**
 * What became of `widget on|off`, as it is. The live panel exists in the terminal UI alone, is
 * wanted only while the setting `widget` allows it, and shows only while a run of the session goes
 * on: the line follows those three, so that it never announces a panel nobody sees.
 */
function panelLine(engine: Engine, on: boolean, mode: Mode): string {
	if (mode !== "tui") {
		return on
			? "✗ The live panel exists in the terminal UI alone; nothing is shown here."
			: "The live panel exists in the terminal UI alone; nothing is shown here.";
	}
	if (!engine.settings.widget) {
		return "! The live panel stays off: `widget` is false in the subflow settings. Turn it on there to see the panel.";
	}
	const going = engine.limits().activeRuns;
	if (!on) return going > 0 ? "Live panel removed." : "Live panel off. No run goes on, so none was shown.";
	return going > 0 ? "Live panel shown." : "Live panel on. It shows while a run goes on, and no run goes on now.";
}

/**
 * What became of `widget expanded on|off`, as it is. The form belongs to the panel of a single run,
 * which exists in the terminal UI alone, shows only while a run goes on, and shows at all only while
 * the user wants it: the line follows those, so that it never announces a form nobody sees.
 */
function expandedLine(engine: Engine, on: boolean, mode: Mode): string {
	if (mode !== "tui") {
		return on
			? "✗ The live panel exists in the terminal UI alone; nothing is shown here."
			: "The live panel exists in the terminal UI alone; nothing is shown here.";
	}
	if (!engine.settings.widget) {
		return "! The live panel stays off: `widget` is false in the subflow settings. Turn it on there to see the panel.";
	}
	const going = engine.limits().activeRuns;
	// The panel shows only while the user wants it: `widget off` removed it, so the form waits for it.
	if (engine.panelWanted?.() === false) {
		return on
			? "Live panel expanded from now on. It shows once `widget on` puts it back and a run goes on."
			: "Live panel folded back to the glance. It shows once `widget on` puts it back and a run goes on.";
	}
	if (going === 0) {
		return on
			? "Live panel expanded from now on. It shows while a run goes on, and no run goes on now."
			: "Live panel folded back to the glance. It shows while a run goes on, and no run goes on now.";
	}
	if (going > 1) {
		return `The one run of the panel is ${on ? "expanded" : "folded"} from now on; with ${going} runs the panel keeps a compact block each.`;
	}
	return on
		? "Live panel expanded: the one run shows every live item on a line of its own."
		: "Live panel folded back to the glance.";
}

/** The message of an error, whatever it is. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The limits of the session in one line. A spawn limit of `0` is unlimited. */
function limitsLine(limits: SessionLimits): string {
	const spawns =
		limits.maxSpawnsPerSession === 0 || limits.remainingSpawns === null
			? `${limits.usedSpawns} used, no limit`
			: `${limits.usedSpawns} of ${limits.maxSpawnsPerSession} used, ${limits.remainingSpawns} left`;
	return `Limits: asks ${limits.activeAsks} of ${limits.maxConcurrentAsks} in flight · runs ${limits.activeRuns} of ${limits.maxActiveRuns} active · spawns ${spawns}`;
}

/** One run as a row: its glyph, status, name, and id, then the facts given, then what holds it up. */
function row(run: RowRun, facts: readonly string[]): string {
	const waiting = WAITING[run.waiting];
	const head = `${waiting.glyph === "" ? GLYPHS[run.status] : waiting.glyph} ${run.status}${run.stopReason === undefined ? "" : ` (${run.stopReason})`}`;
	return [head, run.name, run.id, ...facts, waiting.text].filter((part) => part !== "").join(" · ");
}

/** What a row needs of a run the integration surface lists. */
function rowOf(run: StatusSnapshot["runs"][number]): RowRun {
	const stopReason = run.stopReason;
	const waiting = run.waiting.questions.length > 0 ? "answer" : run.waiting.holes.length > 0 ? "hole" : "none";
	return {
		id: run.runId,
		name: run.name,
		status: run.status,
		...(stopReason === undefined ? {} : { stopReason: stopReason as StopReason }),
		waiting,
	};
}

/** How many phases and asks of a snapshot are done, of all. */
function progressOf(snapshot: RunSnapshot): { phases: string; asks: string } {
	const phases = snapshot.phases.filter((phase) => phase.state === "done" || phase.state === "cached").length;
	const asks = snapshot.phases.reduce(
		(sum, phase) => ({ done: sum.done + phase.asks.done, total: sum.total + phase.asks.total }),
		{ done: 0, total: 0 },
	);
	return { phases: `${phases}/${snapshot.phases.length} phases`, asks: `${asks.done}/${asks.total} asks` };
}

/** The title line of a list of runs: how many are going and how many have settled. */
function titleLine(statuses: readonly RunStatus[], tail: string): string {
	const going = statuses.filter((status) => GOING.has(status)).length;
	return `Workflow runs · this workspace · ${going} going · ${statuses.length - going} settled${tail}`;
}

/** The summary of a session: every run the integration surface lists, then the limits. */
function summaryLines(status: StatusSnapshot): string[] {
	return [
		titleLine(
			status.runs.map((run) => run.status),
			"",
		),
		...status.runs.map((run) => row(rowOf(run), [run.phase === "" ? "" : `phase ${run.phase}`, formatUsd(run.usage.cost)])),
		limitsLine(status.limits),
	];
}

/** A time a record was created, for ordering; one that cannot be read sorts first. */
function timeOf(value: string): number {
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? 0 : ms;
}

/** The lines of `list`: every run of the workspace, newest first. */
function listLines(records: readonly RunRecord[]): string[] {
	const newest = [...records].sort((left, right) => timeOf(right.createdAt) - timeOf(left.createdAt));
	const now = Date.now();
	const summaries = newest.map((record) => runSummary(record, now));
	return [
		titleLine(
			summaries.map((summary) => summary.run.status),
			" · newest first",
		),
		...summaries.map((summary) =>
			row(summary.run, [
				`${summary.phasesFinished}/${summary.phasesTotal} phases`,
				`${summary.asks.done}/${summary.asks.total} asks`,
				formatDuration(summary.run.elapsedMs),
				formatUsd(summary.run.usage.costUsd),
			]),
		),
	];
}

/** One run in detail: what it is, its graph, how far and at what cost, and what waits or went wrong. */
function snapshotLines(snapshot: RunSnapshot): string[] {
	const { run } = snapshot;
	const lines = [row(run, [])];
	if (snapshot.phases.length > 0) lines.push(`  ${spanText(graphLine(snapshot.phases, GRAPH_WIDTH))}`);
	const { phases, asks } = progressOf(snapshot);
	const timeout = run.budgets.timeout;
	const cost = run.budgets.cost.limit === undefined ? "" : ` of ${formatUsd(run.budgets.cost.limit)}`;
	const left =
		timeout.limit === undefined
			? ""
			: ` · ${formatDuration(Math.max(0, timeout.limit - timeout.used))} left of ${formatDuration(timeout.limit)}`;
	lines.push(
		`  ${formatDuration(run.elapsedMs)} · ${phases} · ${asks} · ↑${formatTokens(run.usage.input)} ↓${formatTokens(run.usage.output)}` +
			` · ${formatUsd(run.usage.costUsd)}${cost}${left}`,
	);
	lines.push(
		`  ${run.source.kind} ${run.source.label} · model ${run.model === "" ? "of the session" : run.model} · ${run.maxConcurrency} asks at a time`,
	);
	if (snapshot.agents.length > 0) {
		lines.push(
			`  subagents: ${snapshot.agents
				.map((agent) => `${agent.name} (${agent.state}${agent.activity === undefined ? "" : `: ${agent.activity}`})`)
				.join("; ")}`,
		);
	}
	for (const question of snapshot.questions) lines.push(`  question ${question.id} from ${question.agent}: ${question.question}`);
	for (const hole of snapshot.holes) lines.push(`  hole ${hole.id} ${hole.name}, a ${hole.type}: ${hole.prompt}`);
	if (run.error !== undefined) {
		lines.push(
			`  error: ${run.error.name}${run.error.location === undefined ? "" : ` at ${run.error.location}`}: ${run.error.message}`,
		);
	}
	if (snapshot.returnValue !== undefined)
		lines.push(`  returned: ${JSON.stringify(snapshot.returnValue) ?? String(snapshot.returnValue)}`);
	if (snapshot.artifacts.length > 0)
		lines.push(`  artifacts: ${snapshot.artifacts.map((artifact) => artifact.title).join("; ")}`);
	return lines;
}

/** The lines of `status <id>`: the run, with the limits beside it. */
function runLines(engine: Engine, runId: string): string[] {
	const looked = engine.snapshot(runId);
	if (!looked.ok) return [`✗ ${looked.code}: ${looked.message}`];
	return [...snapshotLines(looked.data), limitsLine(engine.status().limits)];
}

/** What an argument the command does not know is told, with every argument it takes. */
function usageLines(args: string, headline?: string): string[] {
	const lines = [headline ?? (args === "" ? "Usage:" : `✗ /subflow takes no "${args}". Usage:`)];
	for (const argument of ARGUMENTS) {
		const [written, meaning] = USAGE[argument];
		lines.push(`/subflow ${written.padEnd(USAGE_WIDTH)} ${meaning}`.replace(/\s+$/, ""));
	}
	if (args.split(/\s+/)[0] === "agent") {
		lines.push("Agent definitions have a command of their own: /agent list, /agent show <name>.");
	}
	return lines;
}

// ---------- `/workflow`: the creation of a workflow ----------

/** What `/workflow` was asked to do. */
export type WorkflowCommand =
	| { kind: "usage" }
	| { kind: "goal"; goal: string }
	| { kind: "new"; name: string }
	| { kind: "list" }
	| { kind: "unknown"; args: string };

/** The scaffold a new saved workflow starts from: one phase with one hole the user fills, and one ask. The worker carries an inline persona, so the scaffold runs before any definition file exists. */
export const NEW_WORKFLOW_TEMPLATE = [
	'phase("First");',
	'const decision = await hole<string>("decision", "Describe what this workflow should do, in one line.");',
	'const worker = agent("worker", { system: "You do the work. Report what you did in a few sentences." });',
	"const notes = await worker.ask(decision);",
	"log(notes);",
	"",
].join("\n");

/** The description a scaffold is stored with, until it is edited. */
const TEMPLATE_DESCRIPTION = "A scaffold made with /workflow new. Edit the file, then start it with /subflow run.";

/** What a goal becomes in the context of the model: the order to author the workflow with the tool. */
function authorMessage(goal: string): string {
	return [
		"Author a workflow for the goal below, and start it: write the script as the pi-subflow skill asks, " +
			'call the `workflow` tool with action "create" and the script, and wait for the approval of the user. ' +
			"Nothing runs before it is approved.",
		`Goal: ${goal}`,
	].join("\n");
}

/**
 * Reads the arguments of `/workflow` as pi hands them to the handler. The goal is whatever is left
 * after the arguments it takes, with the words of a run command refused: the runs are managed with
 * `/subflow`, and a goal that began with one of those words would be authored as one. Never throws.
 */
export function parseWorkflowCommand(args: string): WorkflowCommand {
	const trimmed = args.trim();
	const words = trimmed.split(/\s+/).filter((word) => word !== "");
	const [head, second, ...rest] = words;
	const unknown = (): WorkflowCommand => ({ kind: "unknown", args: trimmed });
	switch (head) {
		case undefined:
			return { kind: "usage" };
		case "help":
			return second === undefined ? { kind: "usage" } : unknown();
		case "new":
			return second !== undefined && rest.length === 0 ? { kind: "new", name: second } : unknown();
		case "list":
			return second === undefined ? { kind: "list" } : unknown();
		case "monitor":
		case "status":
		case "stop":
		case "resume":
		case "pause":
		case "discard":
		case "steer":
		case "save":
		case "run":
		case "widget":
		case "doctor":
		case "agent":
			return unknown();
		default:
			return { kind: "goal", goal: trimmed };
	}
}

/**
 * Registers `/workflow`, which makes a workflow: a goal the model of the session authors with the
 * `workflow` tool, a scaffold to edit, and the listing of what is stored. It never manages runs:
 * those are `/subflow`. The lines are printed through `output`, as the other command prints; the
 * goal is handed to the model with `sendUserMessage`, where the session can take one.
 */
export function registerWorkflowCommand(pi: ExtensionAPI, engine: Engine, output: CommandOutput = commandOutputFor): void {
	pi.registerCommand("workflow", {
		description: "Workflow creation: /workflow <goal text>, /workflow new <name>, /workflow list",
		handler: async (args, ctx) => {
			try {
				const lines = await authorLines(engine, parseWorkflowCommand(args), ctx.mode, (text) => pi.sendUserMessage(text));
				if (lines !== undefined) output(pi, lines, ctx.mode);
			} catch (error) {
				output(pi, [`✗ /workflow failed: ${messageOf(error)}`], ctx.mode);
			}
		},
	});
}

/** The lines one invocation of `/workflow` prints, or `undefined` when it has nothing to say. */
async function authorLines(
	engine: Engine,
	command: WorkflowCommand,
	mode: Mode,
	send: (text: string) => void,
): Promise<string[] | undefined> {
	switch (command.kind) {
		case "usage":
			return creationUsage("");
		case "goal":
			if (mode === "print" || mode === "json") {
				return [
					"✗ /workflow <goal> needs an interactive session: open pi in the terminal, or ask for the workflow in a normal message.",
				];
			}
			send(authorMessage(command.goal));
			return [
				"Sent to the model: it authors the workflow with the `workflow` tool, and asks for your approval before anything runs.",
			];
		case "new": {
			const answer = await engine.save({
				name: command.name,
				scope: "project",
				description: TEMPLATE_DESCRIPTION,
				script: NEW_WORKFLOW_TEMPLATE,
			});
			if (!answer.ok) return [`✗ ${answer.code}: ${answer.message}`];
			const workflow = answer.data;
			return [
				`✓ Saved workflow ${workflow.name} at ${workflow.path}.`,
				`Edit the file, then start it with /subflow run ${workflow.name}.`,
			];
		}
		case "list":
			return storedLines(engine);
		default:
			return creationUsage(command.args);
	}
}

/** The usage of `/workflow`, and where the management of a run went. */
function creationUsage(args: string): string[] {
	const lines = [args === "" ? "Usage:" : `✗ /workflow takes no "${args}". Usage:`];
	lines.push("/workflow <goal text>   ask the model of the session to author a workflow for this goal");
	lines.push("/workflow new <name>    write a scaffold of a saved workflow, for you to edit");
	lines.push("/workflow list          the saved workflows, and the drafts of recent runs");
	lines.push("/workflow help          this usage");
	lines.push("The runs of a workflow are managed with /subflow: /subflow list, /subflow stop <id>, /subflow doctor, and more.");
	return lines;
}

/** The lines of `list`: what is stored, then the drafts of the recent runs of the workspace. */
function storedLines(engine: Engine): string[] {
	const listing = engine.listSaved();
	const lines = [
		listing.workflows.length === 0 ? "No saved workflow is stored." : `${listing.workflows.length} saved workflows:`,
	];
	for (const workflow of listing.workflows) {
		const description = cleanLine(workflow.description);
		lines.push(
			`${workflow.name} (${workflow.scope}) · ${description === "" ? "no description" : description} · ${workflow.path}`,
		);
	}
	for (const damaged of listing.damaged) {
		lines.push(`! ${damaged.name} (${damaged.scope}) cannot be used: ${damaged.reason} · ${damaged.path}`);
	}
	if (listing.workflows.length === 0) {
		lines.push("Make one with /workflow new <name>, or save the script of a run with /subflow save <id> <name>.");
	}
	const drafts = draftsOf(engine.runs());
	if (drafts.length === 0) return lines;
	lines.push("Recent drafts, newest first:");
	for (const draft of drafts) lines.push(`${draft.name} · ${draft.path}`);
	return lines;
}

/** The drafts of the runs of the workspace, newest first, without a file that two runs share. */
function draftsOf(records: readonly RunRecord[]): { name: string; path: string }[] {
	const drafts = new Map<string, string>();
	for (const record of records) {
		if (record.source.kind !== "script" || record.scriptPath === "") continue;
		if (!drafts.has(record.scriptPath)) drafts.set(record.scriptPath, record.createdAt);
	}
	return [...drafts.entries()]
		.sort((left, right) => timeOf(right[1]) - timeOf(left[1]))
		.slice(0, DRAFTS_SHOWN)
		.map(([path]) => ({ name: basename(path).replace(/\.workflow\.ts$/, ""), path }));
}
