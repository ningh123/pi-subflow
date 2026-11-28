/**
 * The authoring of agent definitions: `/agent create` and
 * `/agent edit` open one authoring, the model drafts through the temporary `workflow_agent` tool,
 * and the user alone saves. The module owns the whole state of an authoring: the target path and
 * its safety, the limits (eight proposals, three test runs, ten idle minutes), the review, the
 * atomic write with a `.bak` of the previous text, and the removal into `.trash`.
 *
 * What is saved is what was shown: the review screen shows the serialized file, and the save
 * writes exactly that text through `validateAgentDefinition`, the function the loader reads with.
 * Without a screen that can be answered (print, json) nothing is written: a proposal comes back
 * as text for the user to save by hand. A test run is a real delegation of one ask through the
 * engine, the same path `workflow_delegate` takes.
 */

import { mkdirSync, realpathSync } from "node:fs";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import { getAgentDir, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

import { agentDefinitionNotFoundMessage } from "./delegate.ts";
import { commandOutput, type TranscriptApi } from "./notify.ts";
import { ensureDir, pathExists, readText, writeFileAtomic } from "./store/fs.ts";
import {
	AGENT_NAME_PATTERN,
	type AgentDefinition,
	type AgentDefinitionScope,
	DEFINITION_EXTENSION,
	definitionDirectories,
	isInvalidAgentDefinition,
	parseAgentDefinition,
	validateAgentDefinition,
} from "./subagent/agents.ts";
import {
	arrowText,
	clampHeight,
	hintsLine,
	type KeySource,
	keyHintSpans,
	keyText,
	markerLine,
	painterOf,
	paintLine,
	ruleLine,
	scriptBody,
	scrollWindow,
	type TuiSource,
} from "./tui/confirm.ts";
import type { Painter } from "./tui/format.ts";
import { cleanLine, span } from "./tui/format.ts";

// ---------- The shape of a draft ----------

/** A definition as the model proposes it and the review shows it. Every field is plain JSON. */
export interface AgentDraft {
	name: string;
	description: string;
	whenToUse?: string;
	/** A comma list of tool names, a list of names, or the empty list, which is an agent without a tool. */
	tools?: string | readonly string[];
	model?: string;
	thinking?: string;
	mcp?: boolean;
	maxToolCalls?: number;
	context?: "fresh" | "fork";
	label?: string;
	/** False marks the definition disabled from the start. Absent is true. */
	enabled?: boolean;
	/** The system prompt, the body of the file. */
	system: string;
}

/** The draft of a definition as a loaded one reads, for serializing and for enabling and disabling. */
export function draftOfDefinition(definition: AgentDefinition, enabled?: boolean): AgentDraft {
	return {
		name: definition.name,
		description: definition.description,
		...(definition.whenToUse === undefined ? {} : { whenToUse: definition.whenToUse }),
		...(definition.tools === undefined ? {} : { tools: definition.tools }),
		...(definition.model === undefined ? {} : { model: definition.model }),
		...(definition.thinking === undefined ? {} : { thinking: definition.thinking }),
		...(definition.mcp === undefined ? {} : { mcp: definition.mcp }),
		...(definition.maxToolCalls === undefined ? {} : { maxToolCalls: definition.maxToolCalls }),
		...(definition.context === undefined ? {} : { context: definition.context }),
		...(definition.label === undefined ? {} : { label: definition.label }),
		...(enabled === undefined ? {} : { enabled }),
		system: definition.systemPrompt,
	};
}

/** The tools of a draft as the frontmatter holds them: a comma list, or the empty list, which is no tool. */
function toolText(tools: string | readonly string[] | undefined): string | readonly string[] | undefined {
	if (tools === undefined || typeof tools === "string") return tools;
	return tools.length === 0 ? [] : [...tools].join(", ");
}

/** The frontmatter fields of a draft, as `validateAgentDefinition` reads them. */
function fieldsOf(draft: AgentDraft): Record<string, unknown> {
	const tools = toolText(draft.tools);
	return {
		version: 1,
		name: draft.name,
		description: draft.description,
		...(draft.whenToUse === undefined || draft.whenToUse.trim() === "" ? {} : { whenToUse: draft.whenToUse }),
		...(tools === undefined ? {} : { tools }),
		...(draft.model === undefined || draft.model.trim() === "" ? {} : { model: draft.model }),
		...(draft.thinking === undefined || draft.thinking.trim() === "" ? {} : { thinking: draft.thinking }),
		...(draft.mcp === undefined ? {} : { mcp: draft.mcp }),
		...(draft.maxToolCalls === undefined ? {} : { maxToolCalls: draft.maxToolCalls }),
		...(draft.context === undefined ? {} : { context: draft.context }),
		...(draft.label === undefined || draft.label.trim() === "" ? {} : { label: draft.label }),
		...(draft.enabled === undefined || draft.enabled ? {} : { enabled: false }),
	};
}

/** A text as a double-quoted YAML scalar, which the loader reads back as the same string. */
function quoted(text: string): string {
	return JSON.stringify(text);
}

/**
 * The complete file text of a draft: the frontmatter keys in the order of the definition fields and
 * the system prompt as the body. What this writes loads, which the tests check both ways.
 */
export function serializeAgentDefinition(draft: AgentDraft): string {
	const lines = [`---`, `version: 1`, `name: ${draft.name}`, `description: ${quoted(cleanLine(draft.description))}`];
	if (draft.whenToUse !== undefined && draft.whenToUse.trim() !== "") lines.push(`whenToUse: ${quoted(draft.whenToUse.trim())}`);
	const tools = toolText(draft.tools);
	if (tools !== undefined) lines.push(typeof tools === "string" ? `tools: ${quoted(tools)}` : `tools: []`);
	if (draft.model !== undefined && draft.model.trim() !== "") lines.push(`model: ${quoted(draft.model.trim())}`);
	if (draft.thinking !== undefined && draft.thinking.trim() !== "") lines.push(`thinking: ${quoted(draft.thinking.trim())}`);
	if (draft.mcp !== undefined) lines.push(`mcp: ${draft.mcp}`);
	if (draft.maxToolCalls !== undefined) lines.push(`maxToolCalls: ${draft.maxToolCalls}`);
	if (draft.context !== undefined) lines.push(`context: ${draft.context}`);
	if (draft.label !== undefined && draft.label.trim() !== "") lines.push(`label: ${quoted(draft.label.trim())}`);
	if (draft.enabled === false) lines.push(`enabled: false`);
	return `${lines.join("\n")}\n---\n\n${draft.system}\n`;
}

// ---------- Paths and their safety ----------

/** The name a call gave is refused unless it is a safe file name of the two definitions directories. */
export function agentNameProblem(name: string): string | undefined {
	if (typeof name !== "string" || isAbsolute(name) || /[/\\\0]/.test(name)) {
		return `"${String(name)}" is not a safe file name: a name carries no path.`;
	}
	if (!AGENT_NAME_PATTERN.test(name)) {
		return `"${name}" is not a name of an agent: a lower-case letter or a digit first, then lower-case letters, digits, ".", "_", "-", at most 64 characters.`;
	}
	return undefined;
}

/**
 * Where a definition of `name` and `scope` is written: the directory is made, resolved through the
 * file system so a symbolic link cannot lead elsewhere, and the target is checked to lie inside
 * it. The name alone can never carry a separator, so this is a second lock, not the only one.
 */
export function targetPathOf(cwd: string, scope: AgentDefinitionScope, name: string): string {
	const directory = scope === "project" ? join(cwd, ".pi", "agents") : join(getAgentDir(), "agents");
	mkdirSync(directory, { recursive: true });
	const real = realpathSync(directory);
	const target = resolve(real, `${name}${DEFINITION_EXTENSION}`);
	if (!target.startsWith(`${real}${sep}`)) {
		throw new Error(`The path of the definition, ${target}, leads out of ${real}.`);
	}
	return target;
}

/** The directories of the definitions, project first, each with its scope. */
export function directoriesOf(cwd: string, trusted: boolean): Array<[string, AgentDefinitionScope]> {
	return definitionDirectories(cwd, trusted);
}

/** The file of a name, wherever it is defined: its path and scope, or `undefined` when none is there. */
export async function locateDefinition(
	cwd: string,
	trusted: boolean,
	name: string,
): Promise<{ path: string; scope: AgentDefinitionScope } | undefined> {
	if (agentNameProblem(name) !== undefined) return undefined;
	for (const [directory, scope] of directoriesOf(cwd, trusted)) {
		const path = join(directory, `${name}${DEFINITION_EXTENSION}`);
		if (await pathExists(path)) return { path, scope };
	}
	return undefined;
}

/**
 * Writes a definition file in one step: the text goes to a temporary name in the same directory
 * and is renamed into place, and the previous text, when there is one, is kept beside it as
 * `<name>.md.bak` until the next successful write.
 */
export async function writeDefinition(path: string, text: string): Promise<void> {
	await ensureDir(dirname(path));
	const previous = await readText(path);
	if (previous !== undefined) await writeFileAtomic(`${path}.bak`, previous);
	await writeFileAtomic(path, text);
}

/** How long a removed definition stays in `.trash` before the sweep deletes it. */
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** The folder a removed definition is moved into, beside the definitions. */
const TRASH_DIRECTORY = ".trash";

/**
 * Moves a definition file into the `.trash` of its directory, named `<name>.<epoch seconds>.md`,
 * and deletes from that folder every file the retention of thirty days has past. Throws when the
 * file or its directory cannot be touched, which the caller reports.
 */
export async function trashDefinition(path: string, name: string, now: number): Promise<string> {
	const trash = join(dirname(path), TRASH_DIRECTORY);
	await ensureDir(trash);
	await sweepTrash(trash, now);
	const destination = join(trash, `${name}.${Math.floor(now / 1000)}${DEFINITION_EXTENSION}`);
	await rename(path, destination);
	return destination;
}

/** Deletes every entry of the trash that is older than the retention, whatever of it fails. */
async function sweepTrash(trash: string, now: number): Promise<void> {
	let entries: string[];
	try {
		entries = await readdir(trash);
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = join(trash, entry);
		try {
			const age = now - (await stat(full)).mtimeMs;
			if (age > TRASH_RETENTION_MS) await rm(full, { force: true });
		} catch {
			// One file that cannot be judged keeps its place; the sweep tries the rest.
		}
	}
}

// ---------- Enable and disable ----------

/** What a delegation the engine started is known by. */
export type StartedRun = { ok: true; data: { runId: string; status: string } };

/** A run the engine has waited to a stop: the answer of one ask is the return value of its script. */
export interface SettledRun {
	ok: true;
	data: {
		run: {
			status: string;
			usage?: { input?: number; output?: number; costUsd?: number };
			error?: { name?: string; message?: string };
		};
		returnValue?: unknown;
	};
}

/** A failure with its code, the way the engine answers what it refuses. */
export interface EngineFailure {
	ok: false;
	code: string;
	message: string;
}

/** What the authoring module needs of the engine: the facts of the session, and the delegation a test run takes. */
export interface AuthoringEngine {
	readonly cwd: string;
	readonly trusted: boolean;
	createDelegation(
		input: {
			tasks: readonly {
				task: string;
				name?: string;
				persona?: string;
				model?: string;
				context?: "fresh" | "fork";
				label?: string;
			}[];
			name?: string;
		},
		options?: { signal?: AbortSignal },
	): Promise<StartedRun | EngineFailure>;
	/** Resolves when the run settles; the answer of one ask is the return value of its script. */
	waitFor(runId: string, timeoutMs: number, signal?: AbortSignal): Promise<SettledRun | EngineFailure>;
}

/** What the authoring module needs of the `pi` object: the transcript, and the active tools. */
export interface AuthoringPi extends TranscriptApi {
	getActiveTools(): string[];
	setActiveTools(names: string[]): void;
}

/** The temporary tool an authoring activates, by its name. */
export const AUTHORING_TOOL = "workflow_agent";

/** The custom message an open authoring sends the model, by its type. */
export const AUTHORING_MESSAGE_TYPE = "pi-subflow-authoring";

/** Flips the `enabled` flag of a definition file, through the same write as an edit. */
export async function setAgentEnabled(engine: AuthoringEngine, name: string, on: boolean): Promise<string[]> {
	const problem = agentNameProblem(name);
	if (problem !== undefined) return [`✗ /agent ${on ? "enable" : "disable"}: ${problem}`];
	const located = await locateDefinition(engine.cwd, engine.trusted, name);
	if (located === undefined) {
		return agentDefinitionNotFoundMessage({ name, cwd: engine.cwd, trusted: engine.trusted, agentDir: getAgentDir() })
			.split("\n")
			.map((line) => `✗ ${line}`);
	}
	let definition: AgentDefinition;
	let text: string;
	try {
		const read = await readText(located.path);
		if (read === undefined) return [`✗ ${located.path} cannot be read.`];
		text = read;
		const entry = parseAgentDefinition(text, name, located.path, located.scope);
		if (isInvalidAgentDefinition(entry)) return [`✗ ${located.path} cannot be used: ${entry.reason}`];
		definition = entry;
	} catch (error) {
		return [`✗ ${located.path} cannot be read: ${messageOf(error)}`];
	}
	if ((definition.enabled ?? true) === on) {
		return [`Agent ${name} is ${on ? "enabled" : "disabled"} already.`];
	}
	// The key is patched in the text as it stands: reserializing the definition would drop what a
	// hand that edited the file left in it, as an unknown frontmatter key or a comment is.
	let patched: string;
	try {
		patched = withEnabledKey(text, on);
	} catch (error) {
		return [`✗ ${located.path} could not be changed: ${messageOf(error)}`];
	}
	try {
		await writeDefinition(located.path, patched);
	} catch (error) {
		return [`✗ ${located.path} could not be written: ${messageOf(error)}`];
	}
	return on
		? [`✓ Agent ${name} is enabled again: delegations may use it. The previous text is kept as ${located.path}.bak.`]
		: [
				`✓ Agent ${name} is disabled: nothing spawns it until /agent enable ${name}. The previous text is kept as ${located.path}.bak.`,
			];
}

/**
 * The text of a definition with the `enabled` key of its frontmatter set to `on`, and every other
 * byte of it as it was: the line of the key is replaced when it is there, and added at the end of
 * the frontmatter when it is not. Throws when the text holds no frontmatter block to patch, which
 * a file the loader reads always has.
 */
function withEnabledKey(text: string, on: boolean): string {
	const lines = text.split("\n");
	if ((lines[0] ?? "").trim() !== "---") {
		throw new Error("the file does not start with a frontmatter block, so there is no enabled key to patch.");
	}
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (end === -1) {
		throw new Error("the frontmatter block of the file never ends, so there is no enabled key to patch.");
	}
	const line = `enabled: ${on ? "true" : "false"}`;
	for (let index = 1; index < end; index++) {
		if (/^enabled\s*:/.test((lines[index] ?? "").trim())) {
			lines[index] = line;
			return lines.join("\n");
		}
	}
	lines.splice(end, 0, line);
	return lines.join("\n");
}

/** The message of an error, whatever it is. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// ---------- The UI of a session, as the authoring reads it ----------

/** What an authoring asks of the screen of a session, whatever command or tool context it came from. */
export interface AuthoringUi {
	readonly mode: "tui" | "rpc" | "print" | "json";
	readonly hasUI: boolean;
	/** A yes-or-no question, where a dialog can be shown; the fallback of RPC. */
	confirm?(title: string, message: string): Promise<boolean>;
	/** A one-line text field, where one can be shown; the task of a test run is asked with it. */
	input?(title: string, placeholder?: string): Promise<string | undefined>;
	/** A component with the keyboard focus, where the terminal UI has one; the review screen. */
	custom?<T>(factory: (tui: TuiSource, theme: Theme, keys: KeySource, done: (result: T) => void) => Component): Promise<T>;
}

/** Reads what an authoring needs out of the context of a command or of a tool call. Never throws. */
export function authoringUiOf(ctx: unknown): AuthoringUi {
	const source = (ctx ?? {}) as { mode?: unknown; hasUI?: unknown; ui?: Record<string, unknown> };
	const ui = source.ui;
	const mode = source.mode === "rpc" || source.mode === "print" || source.mode === "json" ? source.mode : "tui";
	const has = (name: string): boolean => typeof (ui as Record<string, unknown> | undefined)?.[name] === "function";
	return {
		mode,
		hasUI: source.hasUI === true,
		...(has("confirm")
			? { confirm: (title: string, message: string) => (ui as { confirm: Call2<boolean> }).confirm(title, message) }
			: {}),
		...(has("input")
			? { input: (title: string, placeholder?: string) => (ui as { input: Call2<string | undefined> }).input(title, placeholder) }
			: {}),
		...(has("custom")
			? {
					custom: <T>(factory: (tui: TuiSource, theme: Theme, keys: KeySource, done: (result: T) => void) => Component) =>
						(ui as { custom: (made: unknown) => Promise<T> }).custom(factory),
				}
			: {}),
	};
}

/** A two-argument UI method, as pi hands it over. */
type Call2<R> = (first: string, second?: string) => Promise<R>;

// ---------- The review screen ----------

/** What the review answers: the user picks one of three, and cancel discards. */
export type ReviewDecision = "saved" | "test-run" | "discarded";

/** The options of the review, in the order the marker moves through them. */
const REVIEW_OPTIONS = ["Save", "Test run", "Discard"] as const;

/** The lines of the review that are not its body: two rules, a title, a summary, the options, a blank line, and the hints. */
const REVIEW_FRAME_LINES = 8;

/** The height of the review is never less than this. */
const REVIEW_MINIMUM_HEIGHT = 10;

/** The review of a proposal: the file as it would be written, behind a gutter, and the three options under it. */
class ReviewDialog implements Component {
	private readonly painter: Painter;
	private readonly title: string;
	private readonly scope: string;
	private readonly summary: string;
	private readonly body: readonly string[];
	private readonly keys: KeySource;
	private readonly deps: { rows(): number; requestRender(): void };
	private readonly answer: (decision: ReviewDecision) => void;
	private readonly signal: AbortSignal | undefined;
	private selected = 0;
	private closed = false;
	private readonly onAbort = (): void => this.close("discarded");

	constructor(
		painter: Painter,
		title: string,
		scope: string,
		summary: string,
		body: readonly string[],
		keys: KeySource,
		deps: { rows(): number; requestRender(): void },
		done: (decision: ReviewDecision) => void,
		signal?: AbortSignal,
	) {
		this.painter = painter;
		this.title = title;
		this.scope = scope;
		this.summary = summary;
		this.body = body;
		this.keys = keys;
		this.deps = deps;
		this.answer = done;
		this.signal = signal;
		signal?.addEventListener("abort", this.onAbort);
		if (signal?.aborted === true) this.close("discarded");
	}

	dispose(): void {
		this.signal?.removeEventListener("abort", this.onAbort);
	}

	/** The review shows one proposal only, so nothing a theme change asks for is kept. */
	invalidate(): void {}

	render(width: number): readonly string[] {
		const painter = this.painter;
		const height = clampHeight(REVIEW_FRAME_LINES + this.body.length, REVIEW_MINIMUM_HEIGHT, this.deps.rows());
		const spare = Math.max(1, height - REVIEW_FRAME_LINES);
		const body = scriptBody(painter, this.body, width);
		const window = scrollWindow(body.length, 0, spare);
		const lines = [
			ruleLine(painter, width),
			paintLine([span("text", " "), span("accent", this.title, true), span("muted", `  ${this.scope} scope`)], painter, width),
		];
		if (this.summary !== "") lines.push(paintLine([span("text", " "), span("muted", this.summary)], painter, width));
		if (window.above > 0) lines.push(paintLine(markerLine("↑", window.above, "above"), painter, width));
		lines.push(...body.slice(window.start, window.end));
		if (window.below > 0) lines.push(paintLine(markerLine("↓", window.below, "more"), painter, width));
		while (lines.length < REVIEW_FRAME_LINES - 2) lines.push("");
		for (const [index, option] of REVIEW_OPTIONS.entries()) {
			lines.push(
				paintLine(
					index === this.selected ? [span("text", " "), span("accent", `▸ ${option}`)] : [span("text", `  ${option}`)],
					painter,
					width,
				),
			);
		}
		lines.push("");
		lines.push(
			paintLine(
				hintsLine(
					[
						keyHintSpans(arrowText(this.keys, "tui.select.up", "tui.select.down"), "navigate"),
						keyHintSpans(keyText(this.keys, "tui.select.confirm"), "choose"),
						keyHintSpans(keyText(this.keys, "tui.select.cancel"), "discard"),
					],
					{ width },
				),
				painter,
				width,
			),
		);
		lines.push(ruleLine(painter, width));
		return lines.slice(0, Math.max(1, height));
	}

	handleInput(data: string): void {
		if (this.closed) return;
		if (this.keys.matches(data, "tui.select.up")) {
			this.selected = Math.max(0, this.selected - 1);
		} else if (this.keys.matches(data, "tui.select.down")) {
			this.selected = Math.min(REVIEW_OPTIONS.length - 1, this.selected + 1);
		} else if (this.keys.matches(data, "tui.select.cancel")) {
			this.close("discarded");
			return;
		} else if (this.keys.matches(data, "tui.select.confirm")) {
			this.close((["saved", "test-run", "discarded"] as const)[this.selected]);
			return;
		} else {
			return;
		}
		this.deps.requestRender();
	}

	private close(decision: ReviewDecision): void {
		if (this.closed) return;
		this.closed = true;
		this.answer(decision);
	}
}

/** The factory pi hands to `ctx.ui.custom<ReviewDecision>`. */
export function reviewDialogFactory(deps: {
	title: string;
	scope: string;
	summary: string;
	body: readonly string[];
	signal?: AbortSignal;
}): (tui: TuiSource, theme: Theme, keys: KeySource, done: (decision: ReviewDecision) => void) => ReviewDialog {
	return (tui, theme, keys, done) =>
		new ReviewDialog(
			painterOf(theme),
			deps.title,
			deps.scope,
			deps.summary,
			deps.body,
			keys,
			{
				rows: () => tui.terminal.rows,
				requestRender: () => tui.requestRender(),
			},
			done,
			deps.signal,
		);
}

// ---------- The authoring session ----------

/** At most this many proposals an authoring takes; the eighth ends it. */
export const PROPOSAL_LIMIT = 8;

/** At most this many test runs an authoring takes; each spends tokens. */
export const TEST_RUN_LIMIT = 3;

/** How long an authoring stays open without a call to the tool. */
export const IDLE_TIMEOUT_MS = 10 * 60_000;

/** How long the wait on a test run is bounded: the run alone, as a blocking delegation waits. */
const TEST_WAIT_MS = 2_147_483_647;

/** The timers an authoring waits on, as the driver does; unref'd ones by default. */
export interface AuthoringTimers {
	set(callback: () => void, ms: number): unknown;
	clear(timer: unknown): void;
}

const defaultTimers: AuthoringTimers = {
	set(callback, ms) {
		const timer = setTimeout(callback, ms);
		timer.unref?.();
		return timer;
	},
	clear(timer) {
		clearTimeout(timer as NodeJS.Timeout);
	},
};

/** What an open authoring holds. */
interface AuthoringSession {
	action: "create" | "edit";
	name: string;
	scope: AgentDefinitionScope;
	path: string;
	/** The proposal the review shows; the one a test run would run. */
	draft: AgentDraft;
	proposals: number;
	testRuns: number;
	/** The last test run, whose answer the review shows under the prompt. */
	test?: { runId: string; answer: string };
	/** The task the last test ran with, which the field for the next one is filled with. */
	lastTask?: string;
	timers: AuthoringTimers;
	idle: unknown;
}

/** The one open authoring of an engine, if there is one. */
const sessions = new WeakMap<object, AuthoringSession>();

/** What `/agent create` and `/agent edit` ask the authoring to open. */
export interface AuthoringRequest {
	action: "create" | "edit";
	name: string;
	/** `project` needs a trusted project; the default is the project when it is trusted, the user otherwise. */
	scope?: AgentDefinitionScope;
	/** Seeds the draft of a create, as `--from` would; the commands do not set it today. */
	seed?: AgentDraft;
}

/** What an open authoring may be tuned with; the tests shorten the idle timeout and trade the timers. */
export interface AuthoringOptions {
	idleTimeoutMs?: number;
	timers?: AuthoringTimers;
}

/** Declares the temporary tool to the model, which sees it only while an authoring is open. */
function activate(pi: AuthoringPi): void {
	const active = pi.getActiveTools();
	if (!active.includes(AUTHORING_TOOL)) pi.setActiveTools([...active, AUTHORING_TOOL]);
}

/** Takes the temporary tool out of the active tools in the same update a close is. */
function deactivate(pi: AuthoringPi): void {
	try {
		const active = pi.getActiveTools();
		if (active.includes(AUTHORING_TOOL)) pi.setActiveTools(active.filter((name) => name !== AUTHORING_TOOL));
	} catch {
		// A runtime pi has unbound refuses everything; the close itself has happened already.
	}
}

function closeSession(pi: AuthoringPi, engine: AuthoringEngine, session: AuthoringSession): void {
	if (session.idle !== undefined) session.timers.clear(session.idle);
	if (sessions.get(engine) === session) sessions.delete(engine);
	deactivate(pi);
}

function armIdle(pi: AuthoringPi, engine: AuthoringEngine, session: AuthoringSession, options: AuthoringOptions): void {
	session.timers = options.timers ?? defaultTimers;
	session.idle = session.timers.set(() => closeSession(pi, engine, session), options.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
}

function rewindIdle(pi: AuthoringPi, engine: AuthoringEngine, session: AuthoringSession): void {
	session.timers.clear(session.idle);
	session.idle = session.timers.set(() => closeSession(pi, engine, session), IDLE_TIMEOUT_MS);
}

/**
 * Opens an authoring: it resolves the target with its safety checks, makes `workflow_agent` active,
 * and sends the model the order to draft, which the transcript does not show. Nothing is written.
 */
export async function openAuthoring(
	pi: AuthoringPi,
	engine: AuthoringEngine,
	request: AuthoringRequest,
	options: AuthoringOptions = {},
): Promise<string[]> {
	const problem = agentNameProblem(request.name);
	if (problem !== undefined) return [`✗ /agent ${request.action}: ${problem}`];
	if (sessions.has(engine)) {
		const open = sessions.get(engine);
		return [`✗ An authoring of ${open?.name} is open already. Close it with /agent cancel first.`];
	}
	const scope = request.scope ?? (engine.trusted ? "project" : "user");
	if (request.scope === "project" && !engine.trusted) {
		return [
			"✗ Project scope needs a trusted project: its definitions are read only then.",
			"Open the authoring with /agent create --scope user, or trust the project first.",
		];
	}
	let path: string;
	let existing: AgentDefinition | undefined;
	try {
		path = targetPathOf(engine.cwd, scope, request.name);
	} catch (error) {
		return [`✗ /agent ${request.action}: ${messageOf(error)}`];
	}
	if (request.action === "create") {
		if (await pathExists(path)) {
			return [
				`✗ ${path} exists already. Edit it with /agent edit ${request.name}, or remove it first with /agent remove ${request.name}.`,
			];
		}
	} else {
		const located = await locateDefinition(engine.cwd, engine.trusted, request.name);
		if (located === undefined) {
			return agentDefinitionNotFoundMessage({
				name: request.name,
				cwd: engine.cwd,
				trusted: engine.trusted,
				agentDir: getAgentDir(),
			})
				.split("\n")
				.map((line) => `✗ ${line}`);
		}
		path = located.path;
		try {
			const text = await readText(path);
			if (text === undefined) return [`✗ ${path} cannot be read.`];
			const entry = parseAgentDefinition(text, request.name, path, scope);
			if (isInvalidAgentDefinition(entry)) {
				return [`✗ ${path} cannot be used: ${entry.reason}`, "Fix the file by hand, or remove it with /agent remove."];
			}
			existing = entry;
		} catch (error) {
			return [`✗ ${path} cannot be read: ${messageOf(error)}`];
		}
	}
	const session: AuthoringSession = {
		action: request.action,
		name: request.name,
		scope,
		path,
		draft:
			existing === undefined
				? (request.seed ?? { name: request.name, description: "", system: "" })
				: draftOfDefinition(existing),
		proposals: 0,
		testRuns: 0,
		timers: defaultTimers,
		idle: undefined,
	};
	sessions.set(engine, session);
	armIdle(pi, engine, session, options);
	activate(pi);
	pi.sendMessage(
		{
			customType: AUTHORING_MESSAGE_TYPE,
			content:
				`Author the ${request.action === "create" ? "new" : "revised"} agent definition "${request.name}" with the workflow_agent tool.` +
				` Read what you need with your normal read-only tools, ask the user at most two questions when the role or the tools stay unclear,` +
				` and call workflow_agent with action "propose" and the complete draft.` +
				` You cannot write the file yourself: the user saves it from the review screen.` +
				` Revise the proposal as the user asks, and stop once it is saved or discarded.`,
			display: false,
			details: {
				action: request.action,
				name: request.name,
				scope,
				targetPath: path,
				...(existing === undefined ? {} : { existing: serializeAgentDefinition(draftOfDefinition(existing)) }),
				projectTrusted: engine.trusted,
			},
		},
		{ triggerTurn: true },
	);
	return [
		`✓ ${request.action === "create" ? "New agent" : "Edit agent"} ${request.name} · ${scope} scope · ${path}`,
		"The model drafts the definition with the workflow_agent tool, and you choose Save, Test run, or Discard.",
		"A test run is a real delegation; it spends tokens. /agent cancel ends the authoring, writing nothing.",
	];
}

/** `/agent cancel`: ends an open authoring, writing nothing that was not saved already. */
export function cancelAuthoring(pi: AuthoringPi, engine: AuthoringEngine): string[] {
	const session = sessions.get(engine);
	if (session === undefined) return ["No authoring is open."];
	closeSession(pi, engine, session);
	return [`The authoring of ${session.name} is closed; nothing was written.`];
}

/** The answer of a remove needs this question asked, where a dialog can be shown. */
export type RemoveConfirm = (title: string, message: string) => Promise<boolean>;

/**
 * `/agent remove <name>`: no model is involved. The file moves into the `.trash` of its directory,
 * named with the epoch seconds, where retention keeps it for thirty days.
 */
export async function removeAgentDefinition(
	engine: AuthoringEngine,
	name: string,
	confirm?: RemoveConfirm,
	now: () => number = Date.now,
): Promise<string[]> {
	const problem = agentNameProblem(name);
	if (problem !== undefined) return [`✗ /agent remove: ${problem}`];
	const located = await locateDefinition(engine.cwd, engine.trusted, name);
	if (located === undefined) {
		return agentDefinitionNotFoundMessage({ name, cwd: engine.cwd, trusted: engine.trusted, agentDir: getAgentDir() })
			.split("\n")
			.map((line) => `✗ ${line}`);
	}
	if (confirm === undefined) {
		return [
			"✗ Removing an agent needs your answer, and no dialog can be shown here.",
			`Nothing was removed. Move ${located.path} aside by hand, or run /agent remove ${name} where a dialog can be shown.`,
		];
	}
	const yes = await confirm(
		`Remove agent ${name}?`,
		`${located.path} (${located.scope}) moves to ${join(dirname(located.path), TRASH_DIRECTORY)} and stays there for 30 days.`,
	);
	if (!yes) return [`Nothing was removed: agent ${name} stays where it is.`];
	try {
		const destination = await trashDefinition(located.path, name, now());
		return [`✓ Agent ${name} moved to ${destination}.`, "It stays there for 30 days, then retention deletes it."];
	} catch (error) {
		return [`✗ ${located.path} could not be moved: ${messageOf(error)}`];
	}
}

// ---------- The temporary tool `workflow_agent` ----------

/** What a proposal ends in: saved, corrected, test-run, discarded, or, without a screen, a proposal as text. */
export type ProposalDecision = "saved" | "edited" | "test-run" | "discarded" | "proposal";

/** The parameters of `workflow_agent`. */
export interface WorkflowAgentCall {
	/** `propose` is the default; `test_run` runs one ask on the current proposal. */
	action?: "propose" | "test_run";
	/** The complete definition, for `propose`. */
	draft?: AgentDraft;
	/** The instructions of the one ask, for `test_run`. */
	task?: string;
	/** One sentence for the user on what changed since the previous proposal. */
	summary?: string;
}

/** What a call answers the model with. */
export interface WorkflowAgentAnswer {
	ok: true;
	decision: ProposalDecision;
	/** What the model reads. */
	text: string;
	/** Where the definition was written, once it is. */
	path?: string;
	/** What does not load, when the draft does not. */
	validation?: { field: string; message: string }[];
	/** The run a test run started. */
	runId?: string;
	/** The answer the test run came back with. */
	answer?: string;
}

/** A call ends in an answer, or fails with a code before anything is asked of anyone. */
export type WorkflowAgentOutcome = { ok: false; code: string; message: string } | WorkflowAgentAnswer;

const NO_AUTHORING = "No authoring is open. /agent create or /agent edit opens one; the tool exists for it alone.";

/** The one entry point of the temporary tool: propose, or a test run. */
export async function handleWorkflowAgentCall(
	pi: AuthoringPi,
	engine: AuthoringEngine,
	call: WorkflowAgentCall,
	ui: AuthoringUi,
	signal?: AbortSignal,
): Promise<WorkflowAgentOutcome> {
	const session = sessions.get(engine);
	if (session === undefined) return { ok: false, code: "authoring_closed", message: NO_AUTHORING };
	rewindIdle(pi, engine, session);
	if ((call.action ?? "propose") === "test_run") return runTestAsk(session, call, engine, signal);
	return propose(pi, engine, session, call, ui, signal);
}

/** A proposal: validated, then reviewed the way the session can. */
async function propose(
	pi: AuthoringPi,
	engine: AuthoringEngine,
	session: AuthoringSession,
	call: WorkflowAgentCall,
	ui: AuthoringUi,
	signal?: AbortSignal,
): Promise<WorkflowAgentOutcome> {
	if (session.proposals >= PROPOSAL_LIMIT) {
		closeSession(pi, engine, session);
		return {
			ok: false,
			code: "authoring_closed",
			message: `The authoring of ${session.name} is closed: ${PROPOSAL_LIMIT} proposals is the most an authoring takes.`,
		};
	}
	const draft = call.draft;
	if (draft === undefined || typeof draft !== "object") {
		return {
			ok: false,
			code: "invalid_params",
			message: 'propose needs "draft": the complete definition, with name, description, and system.',
		};
	}
	session.proposals += 1;
	const validation = validateDraft(draft, session);
	if (validation !== undefined) {
		return finishProposal(pi, engine, session, {
			ok: true,
			decision: "edited",
			validation,
			text: `The draft does not load: ${validation[0]?.message ?? ""} Nothing was shown to the user; correct the draft and propose again.`,
		});
	}
	session.draft = { ...draft, name: session.name };
	const summary = cleanLine(call.summary ?? "");
	if (ui.confirm === undefined && ui.custom === undefined) {
		// No screen that can answer: the proposal is the answer, and saving it is the user's doing.
		return finishProposal(pi, engine, session, {
			ok: true,
			decision: "proposal",
			text: [
				`A proposal for ${session.path} (${session.scope} scope) — nothing was written:`,
				serializeAgentDefinition(session.draft),
				"Review it and save it yourself; this session has no screen that can confirm a save.",
			].join("\n"),
		});
	}
	if (ui.custom !== undefined && ui.mode === "tui") {
		return finishProposal(pi, engine, session, await reviewLoop(pi, engine, session, summary, call.task, ui.custom, ui, signal));
	}
	// RPC and the like: the fallback of the proposal, one confirm. No answer reads as discarded.
	const yes = (await ui.confirm?.(savedTitle(session), confirmMessage(session, summary))) === true;
	if (!yes) {
		closeSession(pi, engine, session);
		return finishProposal(pi, engine, session, {
			ok: true,
			decision: "discarded",
			text: `${session.name}: the proposal was discarded, and nothing was written. The authoring is closed.`,
		});
	}
	const saved = await saveDraft(pi, session);
	if (saved.decision === "saved") closeSession(pi, engine, session);
	return finishProposal(pi, engine, session, saved);
}

/** The authoring ends once eight proposals have been made, whatever the last one ended in. */
function finishProposal(
	pi: AuthoringPi,
	engine: AuthoringEngine,
	session: AuthoringSession,
	answer: WorkflowAgentAnswer,
): WorkflowAgentAnswer {
	if (sessions.get(engine) === session && session.proposals >= PROPOSAL_LIMIT) {
		closeSession(pi, engine, session);
		return {
			...answer,
			text: `${answer.text}\nThe authoring is closed: ${PROPOSAL_LIMIT} proposals were made, which is the most an authoring takes.`,
		};
	}
	return answer;
}

/** The draft is checked before the user sees anything: the name first, then the fields the loader reads. */
function validateDraft(draft: AgentDraft, session: AuthoringSession): { field: string; message: string }[] | undefined {
	if (typeof draft.name !== "string" || draft.name !== session.name) {
		return [{ field: "name", message: `it must name "${session.name}", the agent this authoring was opened for.` }];
	}
	const reason = validateAgentDefinition(fieldsOf(draft), draft.name);
	if (reason !== undefined) return [{ field: "definition", message: reason }];
	return undefined;
}

/** The review of the terminal UI: Save, Test run, Discard, in a loop that shows each answer under the prompt. */
async function reviewLoop(
	pi: AuthoringPi,
	engine: AuthoringEngine,
	session: AuthoringSession,
	summary: string,
	proposedTask: string | undefined,
	custom: NonNullable<AuthoringUi["custom"]>,
	ui: AuthoringUi,
	signal?: AbortSignal,
): Promise<WorkflowAgentAnswer> {
	for (;;) {
		const decision = await custom<ReviewDecision>(
			reviewDialogFactory({
				title: `${session.action === "create" ? "New agent" : "Edit agent"}: ${session.name}`,
				scope: session.scope,
				summary,
				body: reviewBody(session),
				signal,
			}),
		);
		if (decision === "saved") {
			const saved = await saveDraft(pi, session);
			// A write that fails keeps the authoring open, as its answer says: the model can propose again.
			if (saved.decision === "saved") closeSession(pi, engine, session);
			return saved;
		}
		if (decision !== "test-run") {
			closeSession(pi, engine, session);
			return { ok: true, decision: "discarded", text: `${session.name}: the proposal was discarded, and nothing was written.` };
		}
		if (session.testRuns >= TEST_RUN_LIMIT) {
			session.test = {
				runId: session.test?.runId ?? "",
				answer: `the limit of ${TEST_RUN_LIMIT} test runs is spent; each one spends tokens.`,
			};
			continue;
		}
		const placeholder = session.lastTask ?? proposedTask ?? `Do one small piece of what ${session.name} is for.`;
		const task = (await ui.input?.(`Task for the test run of ${session.name}`, placeholder)) ?? placeholder;
		const test = await runTest(session, task, engine, signal);
		session.test = { runId: test.runId, answer: test.answer };
	}
}

/** One ask on the engine, the path `workflow_delegate` takes: a delegation of one task, awaited. */
async function runTest(
	session: AuthoringSession,
	task: string,
	engine: AuthoringEngine,
	signal?: AbortSignal,
): Promise<{ runId: string; answer: string }> {
	session.testRuns += 1;
	session.lastTask = task;
	const draft = session.draft;
	const started = await engine.createDelegation(
		{
			tasks: [
				{
					name: session.name,
					persona: draft.system,
					task,
					...(draft.model === undefined ? {} : { model: draft.model }),
					...(draft.context === undefined ? {} : { context: draft.context }),
					...(draft.label === undefined ? {} : { label: draft.label }),
				},
			],
			name: `agent test: ${session.name}`,
		},
		{ signal },
	);
	if (!started.ok) return { runId: "", answer: `the delegation did not start: ${started.code}: ${started.message}` };
	const settled = await engine.waitFor(started.data.runId, TEST_WAIT_MS, signal);
	const answer = answerOf(settled);
	const note = uncarriedNote(draft);
	return { runId: started.data.runId, answer: note === undefined ? answer : `${note}\n\n${answer}` };
}

/**
 * What a test run says about the fields of the draft that a delegation task cannot take: the
 * task of `workflow_delegate` has no field for the tools, the tool-call limit, or the thinking
 * level, so the run would quietly work without them if the answer did not say so. `undefined`
 * when the draft sets none of them.
 */
function uncarriedNote(draft: AgentDraft): string | undefined {
	const fields = [
		draft.tools === undefined ? undefined : "tools",
		draft.maxToolCalls === undefined ? undefined : "maxToolCalls",
		draft.thinking === undefined ? undefined : "thinking",
	].filter((field): field is string => field !== undefined);
	if (fields.length === 0) return undefined;
	const one = fields.length === 1;
	const list = one ? (fields[0] as string) : `${fields.slice(0, -1).join(", ")} and ${fields[fields.length - 1]}`;
	return `A delegation task has no field for ${list}, so this test run goes without ${one ? "it" : "them"}.`;
}

/** The `test_run` action the model calls itself: the ask is the task of the call, and no screen opens. */
async function runTestAsk(
	session: AuthoringSession,
	call: WorkflowAgentCall,
	engine: AuthoringEngine,
	signal?: AbortSignal,
): Promise<WorkflowAgentOutcome> {
	const task = call.task;
	if (typeof task !== "string" || task.trim() === "") {
		return { ok: false, code: "invalid_params", message: 'test_run needs "task": the instructions of the one ask.' };
	}
	if (session.proposals === 0) {
		return {
			ok: false,
			code: "invalid_params",
			message: 'test_run runs a proposal: call workflow_agent with action "propose" first.',
		};
	}
	if (session.testRuns >= TEST_RUN_LIMIT) {
		return {
			ok: false,
			code: "test_run_limit",
			message: `At most ${TEST_RUN_LIMIT} test runs an authoring takes, and this one has spent them.`,
		};
	}
	const test = await runTest(session, task, engine, signal);
	session.test = { runId: test.runId, answer: test.answer };
	return {
		ok: true,
		decision: "test-run",
		...(test.runId === "" ? {} : { runId: test.runId }),
		answer: test.answer,
		text: `The test run of ${session.name} is over. Its answer:\n${test.answer}\nThe review carries it under the prompt; propose again to revise, or ask the user to save.`,
	};
}

/** What a settled test run says: its answer, or what went wrong instead. */
function answerOf(settled: SettledRun | EngineFailure): string {
	if (!settled.ok) return `the wait on the run failed: ${settled.code}: ${settled.message}`;
	const { run, returnValue } = settled.data;
	if (run.status === "errored" || run.status === "stopped") {
		const why = run.error === undefined ? "" : `: ${run.error.name ?? "error"}: ${run.error.message ?? ""}`;
		return `the run ${run.status}${why}`;
	}
	const answer =
		returnValue === undefined
			? "(the run returned nothing)"
			: typeof returnValue === "string"
				? returnValue
				: (JSON.stringify(returnValue) ?? String(returnValue));
	return answer.length > 4_000 ? `${answer.slice(0, 4_000)}…` : answer;
}

/** Writes the shown text, atomically, keeping the previous file as `.bak`. */
async function saveDraft(pi: AuthoringPi, session: AuthoringSession): Promise<WorkflowAgentAnswer> {
	const text = serializeAgentDefinition(session.draft);
	try {
		await writeDefinition(session.path, text);
	} catch (error) {
		return {
			ok: true,
			decision: "edited",
			text: `${session.path} could not be written: ${messageOf(error)} The authoring stays open; propose again, or discard.`,
		};
	}
	commandOutput(pi, [`Agent saved · ${session.name} · ${session.path}`]);
	return {
		ok: true,
		decision: "saved",
		path: session.path,
		text: `Saved ${session.path}. The agent is usable by name in delegations and scripts now.`,
	};
}

/** The body of the review: the file as it would be written, and the answer of a test run under it. */
function reviewBody(session: AuthoringSession): string[] {
	const lines = serializeAgentDefinition(session.draft).split("\n");
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	if (session.test !== undefined) {
		lines.push("", `Test run answer${session.test.runId === "" ? "" : ` (${session.test.runId})`}:`);
		for (const line of session.test.answer.split("\n")) lines.push(`  ${line}`);
	}
	return lines.length > 0 ? lines : ["(the definition is empty)"];
}

/** The title of the RPC fallback, which asks once. */
function savedTitle(session: AuthoringSession): string {
	return `Save agent ${session.name}?`;
}

/** The message of the RPC fallback: the summary, one line per field, and the prompt. */
function confirmMessage(session: AuthoringSession, summary: string): string {
	const draft = session.draft;
	const lines = [
		...(summary === "" ? [] : [summary]),
		`description: ${draft.description}`,
		...(draft.whenToUse === undefined ? [] : [`whenToUse: ${draft.whenToUse}`]),
		...(draft.model === undefined ? [] : [`model: ${draft.model}`]),
		...(draft.thinking === undefined ? [] : [`thinking: ${draft.thinking}`]),
		...(draft.tools === undefined ? [] : [`tools: ${typeof draft.tools === "string" ? draft.tools : draft.tools.join(", ")}`]),
		...(draft.enabled === false ? ["enabled: false"] : []),
		"",
		draft.system,
	];
	return lines.join("\n");
}
