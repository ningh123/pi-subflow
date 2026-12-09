/**
 * Fakes for the tests of the engine (`index.ts`): the `pi` object an extension receives, the UI of a
 * session, and the event bus. Everything is recorded, and nothing reaches a terminal or starts a child:
 * the runs go through the real driver and sandbox with the fake runner of `driver-harness.ts`.
 */

import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Api,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { type EventBus, type ExtensionAPI, type ExtensionContext, initTheme, Theme } from "@earendil-works/pi-coding-agent";
import {
	createEngine,
	type Engine,
	type EngineContext,
	type EngineOptions,
	type EnginePi,
	type EngineResult,
	type EngineUi,
	type RenderSource,
	type Surface,
} from "../index.ts";
import type { DriverTimers } from "../runtime/driver.ts";
import type { KeySource } from "../tui/confirm.ts";
import { FakeClock, FakeRunner } from "./fixtures/driver-harness.ts";

/** The timers of a test: real ones that keep the process alive until every wait is over. */
export const refTimers: DriverTimers = {
	set: (callback, ms) => setTimeout(callback, ms),
	clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

/** A workflow of one subagent and one ask, which the fake runner answers at once. */
export const ONE_ASK = [
	'phase("Review")',
	'const reviewer = agent("reviewer", "You review code.");',
	'const answer = await reviewer.ask("Review the change.");',
	"return answer;",
].join("\n");

/** A workflow whose one subagent works in a worktree: its first ask makes a file there, and its second stays in the ask. */
export const IN_A_WORKTREE = [
	'phase("Build")',
	'const builder = agent("builder", { system: "You build.", worktree: true });',
	'const made = await builder.ask("make a file");',
	'return await builder.ask("hold");',
].join("\n");

/** The fake runner for `IN_A_WORKTREE`: the ask that makes a file writes one where the ask works, and the other ask stays. */
export function buildInWorktree(made: Pick<World, "runner">): void {
	made.runner.onAsk = (ask) => {
		if (ask.request.instructions !== "make a file") return;
		void (async () => {
			await writeFile(join(ask.request.cwd, "made.txt"), "made\n");
			ask.touchedWith("write");
			ask.say("made a file");
		})();
	};
}

/** Runs `git` in a directory and returns what it printed, trimmed. */
export function gitIn(directory: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Makes the workspace of a session a git repository with a committed file, as a worktree needs one. */
export function makeRepository(made: Pick<World, "cwd">): void {
	gitIn(made.cwd, "init", "-q");
	gitIn(made.cwd, "config", "user.email", "test@example.com");
	gitIn(made.cwd, "config", "user.name", "A Test");
	writeFileSync(join(made.cwd, "base.txt"), "base\n");
	gitIn(made.cwd, "add", "-A");
	gitIn(made.cwd, "commit", "-qm", "base");
}

/** The reason the tests that end a process group are skipped: process groups exist on POSIX only. */
export const POSIX_ONLY = process.platform === "win32" ? "process groups exist on POSIX only" : false;

/** Whether a process is still there. */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Ends a process group a test started, whatever it still holds, so that a failed test leaves nothing behind. */
export function endGroup(pgid: number): void {
	try {
		process.kill(-pgid, "SIGKILL");
	} catch {
		// It ended already.
	}
}

/**
 * A process that goes on until something ends it, on its own, with the entry a host that was lost
 * leaves on record for it in `commands.json` of its run: the pid, and when it started.
 */
export function strayCommand(): { pid: number; entry: { pid: number; command: string; startedAt: string } } {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { detached: true, stdio: "ignore" });
	const pid = child.pid;
	if (pid === undefined) {
		child.kill("SIGKILL");
		throw new Error("the stray command was not started");
	}
	child.unref();
	return { pid, entry: { pid, command: "node", startedAt: new Date().toISOString() } };
}

/** A custom component the fake UI has open, with what closes it. */
interface OpenSurface {
	component: Surface;
	done: (result: unknown) => void;
}

/** The dark theme of pi, read from the package: the theme a dialog is really handed. */
function piDarkTheme(): Theme {
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const json = JSON.parse(readFileSync(join(dirname(entry), "modes/interactive/theme/dark.json"), "utf8")) as {
		vars: Record<string, string>;
		colors: Record<string, string>;
	};
	const colors = Object.fromEntries(Object.entries(json.colors).map(([token, value]) => [token, json.vars[value] ?? value]));
	return new Theme(
		colors as ConstructorParameters<typeof Theme>[0],
		colors as ConstructorParameters<typeof Theme>[1],
		"truecolor",
		{
			name: "dark",
		},
	);
}

/** The theme the dialogs of the tests are painted with, initialised as the terminal UI of pi does before the first one. */
const THEME = piDarkTheme();
initTheme("dark", false);

/** The key bindings of the fake UI: none, so no key approves a dialog by itself. */
const NO_KEYS: KeySource = { matches: () => false, getKeys: () => [] };

/** The UI of a session: every question it is asked, every widget it is told to show, and every note. */
export class FakeUi {
	readonly notes: Array<{ message: string; type: string }> = [];
	readonly confirmations: Array<{ title: string; message: string }> = [];
	readonly selections: Array<{ title: string; options: string[] }> = [];
	readonly widgets: Array<{ key: string; removed: boolean; placement?: string }> = [];
	readonly editor: string[] = [];
	/** The custom components that are open, the last one on top. */
	readonly open: OpenSurface[] = [];
	/** How many custom components were asked for. */
	customs = 0;
	/** Whether a dialog stays open until the test closes it; one is left as approved while this is off. */
	hold = false;
	/** The keys the custom components read, as pi hands them its keybindings; none while a test binds none. */
	keys: KeySource = NO_KEYS;
	/** Whether pi shows the tool output of its transcript expanded; `ctrl+o` flips it, and the live panel follows. */
	toolsExpanded = false;

	/** Whether pi shows its tool output expanded; `ctx.ui.getToolsExpanded` of pi. */
	getToolsExpanded(): boolean {
		return this.toolsExpanded;
	}
	/** What `confirm` answers, in order; approved when nothing is left. */
	readonly answers: boolean[] = [];
	/** What `select` answers, in order; nothing when the list is empty. */
	readonly choices: Array<string | undefined> = [];
	/** How each component is left, in order; one is left as approved while nothing is queued and it is not held. */
	readonly exits: Array<{ value: unknown }> = [];
	readonly tui = {
		terminal: { rows: 24 },
		renders: 0,
		requestRender: (): void => {
			this.tui.renders += 1;
		},
	};
	private readonly mounted = new Map<string, (tui: RenderSource, theme: Theme) => Surface>();

	confirm(title: string, message: string): Promise<boolean> {
		this.confirmations.push({ title, message });
		return Promise.resolve(this.answers.shift() ?? true);
	}

	select(title: string, options: string[]): Promise<string | undefined> {
		this.selections.push({ title, options });
		return Promise.resolve(this.choices.shift());
	}

	notify(message: string, type = "info"): void {
		this.notes.push({ message, type });
	}

	/** Mounts what a factory makes and waits until it is closed: by a queued exit or by `close`. */
	custom<T>(factory: (tui: RenderSource, theme: Theme, keys: KeySource, done: (result: T) => void) => Surface): Promise<T> {
		this.customs += 1;
		return new Promise<T>((resolve) => {
			// pi disposes of a component when it closes, as it does after `done`.
			const leave = (result: T): void => {
				const at = this.open.indexOf(entry);
				if (at >= 0) this.open.splice(at, 1);
				entry.component.invalidate?.();
				(entry.component as { dispose?(): void }).dispose?.();
				resolve(result);
			};
			const entry: OpenSurface = {
				component: factory(this.tui, THEME, this.keys, leave),
				done: () => undefined,
			};
			entry.done = (result) => leave(result as T);
			this.open.push(entry);
			const next = this.exits.shift() ?? (this.hold ? undefined : { value: "approved" });
			if (next !== undefined) void Promise.resolve().then(() => entry.done(next.value));
		});
	}

	setWidget(key: string, content?: (tui: RenderSource, theme: Theme) => Surface, options?: { placement?: string }): void {
		this.widgets.push({
			key,
			removed: content === undefined,
			...(options?.placement === undefined ? {} : { placement: options.placement }),
		});
		// pi mounts what the factory makes as soon as the widget is set, and paints that component afterwards.
		this.mounted.delete(key);
		if (content !== undefined) {
			const component = content(this.tui, THEME);
			this.mounted.set(key, () => component);
		}
	}

	setEditorText(text: string): void {
		this.editor.push(text);
	}

	/** Whether a widget is shown now. */
	shown(key: string): boolean {
		return this.mounted.has(key);
	}

	/** The lines a widget paints, or nothing when none is shown. */
	renderWidget(key: string, width = 80): readonly string[] {
		const factory = this.mounted.get(key);
		return factory === undefined ? [] : factory(this.tui, THEME).render(width);
	}

	/** The lines of the custom component that is on top. */
	renderTop(width = 100): readonly string[] {
		return this.open.at(-1)?.component.render(width) ?? [];
	}

	/** Leaves the custom component that is on top with `result`. */
	close(result: unknown): void {
		this.open.at(-1)?.done(result);
	}
}

/** The UI as the engine reads it when a test makes the engine itself. */
export function engineUiOf(ui: FakeUi): EngineUi {
	return {
		custom: (factory) => ui.custom(factory),
		confirm: (title, message) => ui.confirm(title, message),
		select: (title, options) => ui.select(title, options),
		notify: (message, type) => ui.notify(message, type),
		setWidget: (key, content) => ui.setWidget(key, content),
		setEditorText: (text) => ui.setEditorText(text),
		getToolsExpanded: () => ui.toolsExpanded,
	};
}

/** What a context of a session says. */
export interface SessionFacts {
	sessionId: string;
	cwd: string;
	mode?: "tui" | "rpc" | "print" | "json";
	trusted?: boolean;
	/** `provider/model`, or omitted for a session without a model. */
	model?: string;
	/** The thinking level of the main agent, when the session has one. */
	thinking?: string;
	/** The models the session is scoped to, as `provider/model`; omitted is a session pi scopes to none. */
	offered?: string[];
	/**
	 * The thinking levels the registry knows for the models a test names, by `provider/model`, the empty id being the model
	 * of the session; omitted is a session without a registry, which offers no levels. Every model named is in the registry.
	 */
	levels?: Readonly<Record<string, readonly string[]>>;
}

/** The ladder of pi, which every model supports that has no narrower list. */
export const LADDER: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * A model of the registry as pi-ai reads the thinking levels from it: `reasoning` false keeps `off` alone; a level of the
 * ladder the list leaves out maps to null, and `xhigh` and `max` count only when they are mapped.
 */
function modelSupporting(levels: readonly string[]): Model<Api> {
	const map: Record<string, string | null> = {};
	for (const level of ["minimal", "low", "medium", "high"]) if (!levels.includes(level)) map[level] = null;
	if (levels.includes("xhigh")) map.xhigh = "xhigh";
	if (levels.includes("max")) map.max = "max";
	return { provider: "acme", id: "model", reasoning: levels.length > 1, thinkingLevelMap: map } as unknown as Model<Api>;
}

/**
 * How pi decides the thinking levels of the models a test names, over the models of the registry: the same
 * `getSupportedThinkingLevels` and `clampThinkingLevel` the extension reads, so a test clamps as a run does.
 */
export function thinkingLevelsOf(
	levels: Readonly<Record<string, readonly string[]>>,
	sessionModel: string | undefined,
): NonNullable<EngineContext["thinkingLevels"]> {
	const byId = new Map<string, Model<Api>>(Object.entries(levels).map(([id, supported]) => [id, modelSupporting(supported)]));
	const known = (id: string): Model<Api> | undefined => byId.get(id === "" ? (sessionModel ?? "") : id);
	return {
		levels: (id) => {
			const model = known(id);
			return model === undefined ? LADDER : getSupportedThinkingLevels(model);
		},
		clamp: (id, level) => {
			const model = known(id);
			return model === undefined ? level : clampThinkingLevel(model, level as ModelThinkingLevel);
		},
	};
}

/** The context a test hands to `createEngine`. */
export function engineContextOf(ui: FakeUi, facts: SessionFacts): EngineContext {
	return {
		mode: facts.mode ?? "tui",
		ui: engineUiOf(ui),
		sessionId: facts.sessionId,
		cwd: facts.cwd,
		trusted: facts.trusted === true,
		...(facts.model === undefined ? {} : { model: facts.model }),
		...(facts.thinking === undefined ? {} : { thinking: facts.thinking }),
		...(facts.offered === undefined ? {} : { models: facts.offered }),
		...(facts.levels === undefined ? {} : { thinkingLevels: thinkingLevelsOf(facts.levels, facts.model) }),
	};
}

/** The context pi hands an event handler, as far as the extension reads it. */
export function sessionContextOf(ui: FakeUi, facts: SessionFacts): ExtensionContext {
	const [provider, id] = facts.model === undefined ? [] : facts.model.split("/");
	return {
		mode: facts.mode ?? "tui",
		hasUI: true,
		cwd: facts.cwd,
		ui,
		sessionManager: { getSessionId: () => facts.sessionId },
		isProjectTrusted: () => facts.trusted === true,
		model: id === undefined ? undefined : { provider, id },
		...(facts.thinking === undefined ? {} : { thinkingLevel: facts.thinking }),
		...(facts.offered === undefined
			? {}
			: {
					scopedModels: facts.offered.map((offered) => ({
						model: { provider: offered.split("/")[0], id: offered.split("/")[1] },
					})),
				}),
		...(facts.levels === undefined
			? {}
			: {
					// The registry of a session lists every model a test names; the model of the session is among them.
					modelRegistry: {
						getAvailable: () =>
							Object.entries(facts.levels ?? {})
								.filter(([id]) => id !== "")
								.map(([id, supported]) => {
									const [provider, modelId] = id.split("/");
									return { ...modelSupporting(supported), provider, id: modelId };
								}),
					},
				}),
	} as unknown as ExtensionContext;
}

/** The event bus of a session: everything emitted, and what was subscribed. */
export class FakeBus implements EventBus {
	readonly emitted: Array<{ channel: string; data: unknown }> = [];
	readonly listeners = new Map<string, Set<(data: unknown) => void>>();

	emit(channel: string, data: unknown): void {
		this.emitted.push({ channel, data });
		for (const listener of this.listeners.get(channel) ?? []) listener(data);
	}

	on(channel: string, handler: (data: unknown) => void): () => void {
		const set = this.listeners.get(channel) ?? new Set<(data: unknown) => void>();
		set.add(handler);
		this.listeners.set(channel, set);
		return () => {
			set.delete(handler);
		};
	}

	/** Everything emitted on a channel, in order. */
	onChannel(channel: string): unknown[] {
		return this.emitted.filter((event) => event.channel === channel).map((event) => event.data);
	}
}

/** What pi's loader answers to an action method while an extension is being loaded. */
export const UNBOUND_RUNTIME = "Extension runtime not initialized. Action methods cannot be called during extension loading.";

/** The methods of pi an extension may call only once it is loaded; while it is loaded it may only register. */
const ACTION_METHODS: ReadonlySet<string> = new Set([
	"sendMessage",
	"sendUserMessage",
	"appendEntry",
	"setSessionName",
	"getSessionName",
	"setLabel",
	"getActiveTools",
	"getAllTools",
	"getSettings",
	"setActiveTools",
	"getCommands",
	"setModel",
	"getThinkingLevel",
	"setThinkingLevel",
	"createContext",
]);

/**
 * The `pi` object an extension receives: it records what is registered and what was sent. As in pi,
 * its runtime is bound only once the session has started: until `fire("session_start", …)` every
 * action method throws, and `calls` names every method that was called, in order.
 */
export class FakePi implements EnginePi {
	readonly tools = new Map<string, { name: string }>();
	readonly commands = new Map<string, { description?: string }>();
	readonly shortcuts = new Map<string, { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }>();
	readonly renderers = new Map<string, unknown>();
	readonly entries: Array<{ customType: string; data: unknown }> = [];
	readonly messages: Array<{
		customType: string;
		content: string;
		display: boolean;
		details?: Record<string, unknown>;
		triggerTurn?: boolean;
		deliverAs?: string;
	}> = [];
	readonly handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	/** What `trackEventBusSubscription` was asked to keep, and whether it was released. */
	readonly kept: Array<{ unsubscribe: () => void; released: boolean }> = [];
	readonly bus = new FakeBus();
	/** The name of every method that was called, in order. */
	readonly calls: string[] = [];
	settings: { subflow?: unknown } = {};
	agentDir = "";
	/** Whether the session has started, which binds the runtime. */
	private started = false;

	get events(): EventBus {
		return this.bus;
	}

	/** Records a call, and refuses an action method as the loader of pi does until the session starts. */
	private called(name: string): void {
		this.calls.push(name);
		if (!this.started && ACTION_METHODS.has(name)) throw new Error(UNBOUND_RUNTIME);
	}

	/** The methods of pi the fake does not implement: a call is recorded and refused like an unbound one. */
	private unimplemented(name: string): never {
		this.called(name);
		throw new Error(`the fake pi does not implement ${name}`);
	}

	sendUserMessage(): never {
		return this.unimplemented("sendUserMessage");
	}

	setSessionName(): never {
		return this.unimplemented("setSessionName");
	}

	getSessionName(): never {
		return this.unimplemented("getSessionName");
	}

	setLabel(): never {
		return this.unimplemented("setLabel");
	}

	getActiveTools(): never {
		return this.unimplemented("getActiveTools");
	}

	getAllTools(): never {
		return this.unimplemented("getAllTools");
	}

	setActiveTools(): never {
		return this.unimplemented("setActiveTools");
	}

	getCommands(): never {
		return this.unimplemented("getCommands");
	}

	setModel(): never {
		return this.unimplemented("setModel");
	}

	getThinkingLevel(): never {
		return this.unimplemented("getThinkingLevel");
	}

	setThinkingLevel(): never {
		return this.unimplemented("setThinkingLevel");
	}

	createContext(): never {
		return this.unimplemented("createContext");
	}

	sendMessage(
		message: { customType: string; content: string; display: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: string },
	): void {
		this.called("sendMessage");
		this.messages.push({ ...message, details: message.details as Record<string, unknown> | undefined, ...(options ?? {}) });
	}

	appendEntry(customType: string, data?: unknown): void {
		this.called("appendEntry");
		this.entries.push({ customType, data });
	}

	getSettings(): unknown {
		this.called("getSettings");
		return this.settings;
	}

	getAgentDir(): string {
		this.called("getAgentDir");
		return this.agentDir;
	}

	registerTool(tool: { name: string }): void {
		this.called("registerTool");
		this.tools.set(tool.name, tool);
	}

	registerCommand(name: string, options: { description?: string }): void {
		this.called("registerCommand");
		this.commands.set(name, options);
	}

	registerShortcut(
		shortcut: string,
		options: { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void },
	): void {
		this.called("registerShortcut");
		this.shortcuts.set(shortcut, options);
	}

	registerEntryRenderer(customType: string, renderer: unknown): void {
		this.called("registerEntryRenderer");
		this.renderers.set(customType, renderer);
	}

	on(event: string, handler: (event: unknown, ctx: unknown) => unknown): () => void {
		this.called("on");
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
		return () => {
			this.handlers.set(
				event,
				list.filter((one) => one !== handler),
			);
		};
	}

	trackEventBusSubscription(unsubscribe: () => void): () => void {
		this.called("trackEventBusSubscription");
		const kept = { unsubscribe, released: false };
		this.kept.push(kept);
		return () => {
			kept.released = true;
			unsubscribe();
		};
	}

	/** The fake as the `ExtensionAPI` the default export takes. */
	api(): ExtensionAPI {
		return this as unknown as ExtensionAPI;
	}

	/** Fires an event as pi does, and waits for every handler. `session_start` binds the runtime first. */
	async fire(event: string, payload: unknown, ctx: unknown): Promise<void> {
		if (event === "session_start") this.started = true;
		for (const handler of this.handlers.get(event) ?? []) await handler(payload, ctx);
	}

	/** The entries of one custom type. */
	entriesOf(customType: string): Array<Record<string, unknown>> {
		return this.entries
			.filter((entry) => entry.customType === customType)
			.map((entry) => (entry.data ?? {}) as Record<string, unknown>);
	}
}

/** A session of a test: its directories, its fake pi, its fake UI, and its fake runner. */
export interface World {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly pi: FakePi;
	readonly ui: FakeUi;
	readonly runner: FakeRunner;
	/** The directory the run data of the test is kept in. */
	readonly storageDir: string;
	/** The facts of the session, for a context. */
	readonly facts: SessionFacts;
	/** The engines made for the session; `cleanup` shuts each down. */
	readonly engines: Engine[];
	/** The event bus of the session, where the integration events go out. */
	readonly bus: FakeBus;
	cleanup(): Promise<void>;
}

/** Makes the directories and the fakes of one session. `settings` is the `subflow` object the user wrote. */
export async function makeWorld(settings: Record<string, unknown> = {}, sessionId = "session-1"): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "subflow-engine-"));
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	const storageDir = join(root, "data");
	await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agentDir, { recursive: true })]);
	const pi = new FakePi();
	pi.agentDir = agentDir;
	pi.settings = { subflow: settings };
	const ui = new FakeUi();
	// The engines a test makes directly are made as the handler of `session_start` makes them: the session has started.
	await pi.fire("session_start", { type: "session_start", reason: "startup" }, {});
	const engines: Engine[] = [];
	return {
		root,
		cwd,
		agentDir,
		pi,
		ui,
		engines,
		bus: pi.bus,
		runner: new FakeRunner(new FakeClock()),
		storageDir,
		facts: { sessionId, cwd },
		cleanup: async () => {
			// A run a failed test left going is stopped, so that no timer keeps the process alive.
			for (const engine of engines.splice(0)) {
				await (engine as unknown as { shutdown(): Promise<void> }).shutdown().catch(() => undefined);
			}
			// Retries ride out macOS/APFS directory-entry staleness: right after many awaited git children
			// churned the tree, a recursive rm can still hit ENOTEMPTY/EBUSY on entries the kernel has not
			// yet settled, so without retries cleanup races and flakes the test.
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		},
	};
}

/** What a test may change about an engine besides the session. */
export type EngineOverrides = Partial<
	Pick<EngineOptions, "rawSettings" | "now" | "timers" | "context" | "highlight" | "bus" | "trusted" | "runner" | "sessionId">
>;

/** The engine of a session, with the fake runner and in the directories of the test. */
export function engineOf(world: World, overrides: EngineOverrides = {}): Engine {
	const engine = makeEngine(world, overrides);
	world.engines.push(engine);
	return engine;
}

/** An engine of the session that `cleanup` does not know about. */
export function makeEngine(world: World, overrides: EngineOverrides = {}): Engine {
	return createEngine(world.pi, {
		runner: world.runner,
		cwd: world.facts.cwd,
		sessionId: world.facts.sessionId,
		agentDir: world.agentDir,
		storageDir: world.storageDir,
		rawSettings: world.pi.settings.subflow,
		timers: refTimers,
		// A session in the terminal UI with a user who is there, unless a test says otherwise.
		context: engineContextOf(world.ui, world.facts),
		...overrides,
	});
}

/** The options the default export of a test gets: the same fakes as `engineOf`. */
export function extensionOptions(world: World, overrides: EngineOverrides = {}): EngineOptions {
	return {
		runner: world.runner,
		cwd: world.facts.cwd,
		sessionId: world.facts.sessionId,
		agentDir: world.agentDir,
		storageDir: world.storageDir,
		rawSettings: world.pi.settings.subflow,
		timers: refTimers,
		context: engineContextOf(world.ui, world.facts),
		...overrides,
	};
}

/** The data of a result, or the failure of the test with what the engine answered. */
export function dataOf<T>(result: EngineResult<T>): T {
	if (!result.ok) throw new Error(`the engine refused: ${result.code}: ${result.message}`);
	return result.data;
}

/** Waits until `what` is true, or fails the test. */
export async function untilThat(what: () => boolean, description: string, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!what() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
	if (!what()) throw new Error(`the test never saw ${description}`);
}

/**
 * Resolves with the record of a run once the engine is done with its settle, as `waitFor` does, but
 * without waiting on the run: a waiter is a tool call (`workflow_run wait`, a blocking delegation),
 * and the settle a tool call waits for sends no notice and no card.
 */
export function settledWithoutWaiting(engine: Engine, runId: string): Promise<NonNullable<ReturnType<Engine["run"]>>> {
	return new Promise((resolve, reject) => {
		const giveUp = setTimeout(() => {
			off();
			reject(new Error(`the test never saw run ${runId} settle`));
		}, 10_000);
		const off = engine.onChange((run) => {
			if (run.id !== runId || run.status === "running" || run.status === "paused") return;
			clearTimeout(giveUp);
			off();
			resolve(run);
		});
	});
}
