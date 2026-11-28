/**
 * The event surface: the payload of every `pi-subflow` event and of every RPC answer, and the
 * publisher that puts the events on `pi.events`.
 *
 * An event is a hint that something changed; `status` and `cost` are the snapshots a consumer can
 * trust. So activity is folded rather than forwarded: a run event is delivered at most once per run
 * and window, a child event at most once per ask and window, and `jobs-changed` at most once per
 * 250 ms. The first event of a window goes out at once and the one that waits carries the latest
 * state. An event that settles a run or an ask never waits, a usage event is never folded, and the
 * last activity of an ask is delivered before the usage event that ends it, so nothing a consumer
 * reads about one ask is out of order. Nothing is published after `dispose`.
 *
 * The publisher only emits and imports nothing from pi at run time, so a test hands it a bus of its
 * own. It takes the clock and the timers as options, so no test ever waits.
 */

import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { HoleRecord, PhaseNode, QuestionRecord, RunRecord, RunStatus, StepState, UsageTotals } from "../types.ts";

/** The version of the whole surface: events and RPC alike. Only a breaking change bumps it. */
const VERSION = 1;

/** How long the run and child events of one key are folded for: the window of the driver's own change batch. */
const COALESCE_MS = 100;

/** How long `jobs-changed` is folded for. */
const JOBS_CHANGED_MS = 250;

/** Every `pi-subflow` event channel. */
export const EVENT_CHANNELS = {
	ready: "pi-subflow:ready",
	run: "pi-subflow:run",
	child: "pi-subflow:child",
	usage: "pi-subflow:usage",
	waiting: "pi-subflow:waiting",
	jobsChanged: "pi-subflow:jobs-changed",
} as const;

/** What this version of the surface can do. A consumer checks the capability it needs instead of guessing from a version. */
export interface Capabilities {
	version: 1;
	/** Whether each event is published. */
	events: { run: boolean; child: boolean; usage: boolean; waiting: boolean; jobsChanged: boolean };
	accounting: {
		/** Usage is what the provider reported, never an estimate. */
		exact: boolean;
		/** Cache reads and writes are counted apart from the other input. */
		cacheSplit: boolean;
		/** A replayed or cached ask is told apart from a billed one. */
		replayAware: boolean;
		/** Usage is reported for each phase. */
		perPhase: boolean;
	};
}

/** The capabilities of this version. */
export const CAPABILITIES: Capabilities = {
	version: 1,
	events: { run: true, child: true, usage: true, waiting: true, jobsChanged: true },
	accounting: { exact: true, cacheSplit: true, replayAware: true, perPhase: true },
};

/** `pi-subflow:ready`: the surface of a session is up, at `session_start` and again after a reload. A consumer then reads `status` and `cost` once. */
export interface ReadyEvent {
	version: 1;
	sessionId: string;
	capabilities: Capabilities;
}

/** `pi-subflow:run`: a run started, changed its status or its phase, or settled. */
export interface RunEvent {
	version: 1;
	sessionId: string;
	runId: string;
	/** The label of the run in the user's language. */
	name: string;
	/** Where the run came from: the kind of its source, then `:` and its name when it has one, such as `saved:pr-review`. */
	source: string;
	status: RunStatus;
	/** The name of the phase that is active, or an empty string when none is. */
	phase: string;
	/** Of the whole run so far. */
	usage: UsageTotals;
	spawns: number;
	/** When the change was reported to the publisher, in ms since the epoch. */
	at: number;
}

/** `pi-subflow:child`: an ask started, changed its state or its activity, or finished. */
export interface ChildEvent {
	version: 1;
	sessionId: string;
	runId: string;
	askId: string;
	agentKey: string;
	/** The display name of the subagent. */
	agent: string;
	phase: string;
	model?: string;
	provider?: string;
	state: StepState;
	/** The tool call the subagent is on, such as `bash npm test`. */
	activity?: string;
	/** Of the ask so far. */
	usage: UsageTotals;
	/** When the change was reported to the publisher, in ms since the epoch. */
	at: number;
}

/** `pi-subflow:usage`: after every child assistant turn and once at finish. The last one for an ask is never folded away. */
export interface UsageEvent {
	version: 1;
	sessionId: string;
	runId: string;
	askId: string;
	agentKey: string;
	/** The display name of the subagent. */
	agent: string;
	phase: string;
	model?: string;
	provider?: string;
	usage: UsageTotals;
	state: StepState;
	/** True only when the ask consumed new provider tokens: false for a replayed or cached ask. */
	billed: boolean;
	/** When the usage was reported to the publisher, in ms since the epoch. */
	at: number;
}

/** `pi-subflow:waiting`: a run waits on the main agent. One event per waiting set: the questions not answered and the holes not filled. */
export interface WaitingEvent {
	version: 1;
	sessionId: string;
	runId: string;
	questions: QuestionRecord[];
	holes: HoleRecord[];
}

/** `pi-subflow:jobs-changed`: the active set, a phase, or a step graph changed. An invalidation hint that carries no data. */
export interface JobsChangedEvent {
	version: 1;
	sessionId: string;
}

/** What is reported about an ask while it goes on: the child event without what the publisher adds. */
export type ChildActivity = Omit<ChildEvent, "version" | "sessionId" | "at">;

/** What is reported about the usage of an ask: the usage event without what the publisher adds. */
export type UsageUpdate = Omit<UsageEvent, "version" | "sessionId" | "at">;

/** One run of `status`. `runSummaryOf` computes it from a `RunRecord`. */
export interface RunSummary {
	runId: string;
	name: string;
	/** Where the run came from, as the run event reports it. */
	source: string;
	status: RunStatus;
	stopReason?: string;
	/** The name of the phase that is active, or an empty string when none is. */
	phase: string;
	/** The phase graph of the script. */
	phases: PhaseNode[];
	/** Of the whole run so far. */
	usage: UsageTotals;
	/** The child asks the run started; cached and replayed asks are not counted. */
	spawns: number;
	/** The limit of this run; never above `limits.maxConcurrentAsks`. */
	maxConcurrency: number;
	/** The questions not answered and the holes not filled. */
	waiting: { questions: QuestionRecord[]; holes: HoleRecord[] };
}

/** One ask in flight. The fleet lists active asks, never run aggregates. */
export interface FleetEntry {
	/** The agent key. */
	key: string;
	/** The agent's display name. */
	agent: string;
	/** The name of its agent definition, when it reads one. */
	role?: string;
	/** The model id of the ask. */
	model?: string;
	/** The thinking level of the ask. */
	effort?: string;
	/** The label of the ask's step, at most 200 characters. */
	goal?: string;
	/** When the ask started, in ms since the epoch. */
	startedAt?: number;
	tokens: { input: number; output: number; total: number };
}

/** What the session allows at this moment. A spawn limit of `0` is unlimited, and `remaining` is then `null`. */
export interface SessionLimits {
	/** The most child asks every run of the session may have in flight together; halved while a provider back-off is in effect. */
	maxConcurrentAsks: number;
	/** Asks in flight, of every run. */
	activeAsks: number;
	maxActiveRuns: number;
	activeRuns: number;
	maxSpawnsPerRun: number;
	maxSpawnsPerSession: number;
	/** The asks this session started. */
	usedSpawns: number;
	/** What the session may still start. */
	remainingSpawns: number | null;
}

/** What `status` returns with no target. */
export interface StatusSnapshot {
	version: 1;
	sessionId: string;
	runs: RunSummary[];
	/** The values in force: a consumer never computes them and never sees a limit that is not enforced. */
	limits: SessionLimits;
	fleet: { version: 1; entries: FleetEntry[]; totalActive: number; omitted: number };
	asyncSnapshot: { version: 1; runs: { id: string; kind: "workflow" | "delegate"; state: string }[] };
}

/** One settled ask of `cost`. */
export interface ChildUsage {
	runId: string;
	askId: string;
	/** The instructions of the ask, at most 200 characters. */
	label: string;
	/** The display name of the subagent. */
	agent: string;
	phase: string;
	model?: string;
	provider?: string;
	/** What this settlement consumed: nothing for a replayed or cached ask, which was billed where it first ran. */
	usage: UsageTotals;
	sessionFile?: string;
	state: string;
	billed: boolean;
}

/** What `cost` returns: the accounting of a session. */
export interface CostReport {
	version: 1;
	sessionId: string;
	/** Of the parent session's own assistant turns. */
	parent: UsageTotals;
	/** Every ask this session settled whose usage is known, and every replayed or cached one. */
	children: ChildUsage[];
	/** The sum of `children[].usage`: a lower bound while `unresolvedAsyncChildren` is not `0`. */
	childTotal: UsageTotals;
	/** `parent` and `childTotal` together. */
	total: UsageTotals;
	/** Asks of this session that ended without a usage report. */
	unresolvedAsyncChildren: number;
}

/** Whether nothing more is reported for an ask in this state: it succeeded, failed, was cancelled, or was answered from the journal or the cache. */
export function isSettledAsk(state: StepState): boolean {
	return SETTLED_ASK_STATES.has(state);
}

/** The states an ask settles in. */
const SETTLED_ASK_STATES: ReadonlySet<StepState> = new Set<StepState>(["done", "failed", "cancelled", "replayed", "cached"]);

/** The statuses a run settles in. */
const SETTLED_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>(["completed", "errored", "stopped", "superseded"]);

/** Where a run came from as one text: its kind, and after a colon its name when it has one. */
function sourceOf(source: RunRecord["source"]): string {
	return source.name === undefined || source.name === "" ? source.kind : `${source.kind}:${source.name}`;
}

/** The name of the phase that is active, or an empty string when none is. */
function activePhaseOf(run: RunRecord): string {
	const active = run.phaseStates.find((phase) => phase.state === "active");
	return active === undefined ? "" : (run.phases[active.index]?.name ?? "");
}

/** Whether the main agent has not answered a question yet. */
function isPending(question: QuestionRecord): boolean {
	return question.answeredAt === undefined && question.answer === undefined;
}

/** The questions not answered and the holes not filled, as copies that share nothing with the record. */
function waitingOf(run: RunRecord): { questions: QuestionRecord[]; holes: HoleRecord[] } {
	return {
		questions: run.questions.filter(isPending).map((question) => ({ ...question })),
		holes: run.holes
			.filter((hole) => hole.status === "waiting")
			.map((hole) => ({ ...hole, bindings: hole.bindings.map((binding) => ({ ...binding })) })),
	};
}

/** The sorted ids of a waiting set, as one text: two sets with the same questions and holes read the same. */
function waitingKey(waiting: { questions: QuestionRecord[]; holes: HoleRecord[] }): string {
	return JSON.stringify([waiting.questions.map((question) => question.id).sort(), waiting.holes.map((hole) => hole.id).sort()]);
}

/**
 * The row `status` holds for a run, computed from its record and sharing nothing with it. `status`
 * builds its `runs` with it, so a summary and a run event never disagree on a run.
 */
export function runSummaryOf(run: RunRecord): RunSummary {
	return {
		runId: run.id,
		name: run.name,
		source: sourceOf(run.source),
		status: run.status,
		...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
		phase: activePhaseOf(run),
		phases: run.phases.map((phase) => ({ ...phase, successors: [...phase.successors] })),
		usage: { ...run.usage },
		spawns: run.spawns,
		maxConcurrency: run.options.maxConcurrency,
		waiting: waitingOf(run),
	};
}

/** What a publisher needs besides the bus. Every clock and timer can be replaced, so no test ever waits. */
export interface EventPublisherOptions {
	/** The session every event is stamped with. */
	sessionId: string;
	/** What the surface can do; `CAPABILITIES` by default. */
	capabilities?: Capabilities;
	/** Milliseconds since the epoch; `Date.now` by default. */
	now?: () => number;
	/**
	 * The timers a folded event waits on: `set` runs a callback once `ms` from now and returns what
	 * `clear` stops. Unref'd `setTimeout` and `clearTimeout` by default, so a folded event never keeps
	 * the process alive.
	 */
	timers?: { set(callback: () => void, ms: number): unknown; clear(timer: unknown): void };
	/** The window of the run and child events, in ms; `100` by default. */
	coalesceMs?: number;
	/** The window of `jobs-changed`, in ms; `250` by default. */
	jobsChangedMs?: number;
}

/** Publishes the events of one session on `pi.events`. */
export interface EventPublisher {
	/** Emits `ready`. Call it at `session_start` and after a reload; a consumer then reads `status` and `cost` once. */
	ready(): void;
	/** Reports a change of a run: its start, a change of status or phase, or its settle. Folded per run. */
	run(run: RunRecord): void;
	/** Reports the state or the activity of an ask. Folded per ask; an ask that settles goes out at once. */
	child(child: ChildActivity): void;
	/** Reports the usage of an ask. Never folded; the one that settles the ask delivers its waiting activity first. */
	usage(usage: UsageUpdate): void;
	/** Reports that the active set, a phase, or a step graph changed. At most once per 250 ms. */
	jobsChanged(): void;
	/** Stops the publisher: nothing is published after it, and no folded event is delivered later. */
	dispose(): void;
}

/** One key of a fold: the event that waits, when the last one went out, and the timer that delivers the waiting one. */
interface Slot<T> {
	pending?: T;
	lastAt?: number;
	timer?: unknown;
}

/** Folds the events of one channel: at most one delivery per key and window. */
interface Fold<T> {
	/** Reports an event of a key. A final one goes out at once and ends the key. */
	push(key: string, event: T, final: boolean): void;
	/** Delivers at once the event of a key that waits for its window and forgets the key: what it reports on is over. */
	finish(key: string): void;
	/** Forgets every waiting event and timer. */
	clear(): void;
}

/** The clock and the timers a fold reads. */
interface FoldClock {
	now(): number;
	set(callback: () => void, ms: number): unknown;
	clear(timer: unknown): void;
}

/** Stops the timer of a slot, when it has one. */
function stopTimer<T>(slot: Slot<T>, clock: FoldClock): void {
	if (slot.timer !== undefined) clock.clear(slot.timer);
	slot.timer = undefined;
}

/**
 * Makes a fold with a window of `windowMs`. The first event of a key goes out at once; one that
 * comes inside the window of the last delivery replaces what waits, and one timer per key delivers
 * it when the window is over. So a burst costs one event, and the last state is never lost.
 */
function createFold<T>(windowMs: number, clock: FoldClock, deliver: (event: T) => void): Fold<T> {
	const slots = new Map<string, Slot<T>>();

	/** Delivers what waits for a key once its window is over; waits the rest when the timer ran early. */
	const fire = (key: string): void => {
		const slot = slots.get(key);
		if (slot === undefined) return;
		slot.timer = undefined;
		const remaining = windowMs - (clock.now() - (slot.lastAt ?? 0));
		if (remaining > 0) {
			slot.timer = clock.set(() => fire(key), remaining);
			return;
		}
		const event = slot.pending;
		slot.pending = undefined;
		slot.lastAt = clock.now();
		if (event !== undefined) deliver(event);
	};

	return {
		push(key, event, final) {
			let slot = slots.get(key);
			if (slot === undefined) {
				slot = {};
				slots.set(key, slot);
			}
			stopTimer(slot, clock);
			const at = clock.now();
			const lastAt = slot.lastAt;
			if (final || lastAt === undefined || at - lastAt >= windowMs) {
				// What waited is replaced: the event carries the newer state.
				if (final) slots.delete(key);
				else {
					slot.pending = undefined;
					slot.lastAt = at;
				}
				deliver(event);
				return;
			}
			slot.pending = event;
			slot.timer = clock.set(() => fire(key), windowMs - (at - lastAt));
		},
		finish(key) {
			const slot = slots.get(key);
			if (slot === undefined) return;
			slots.delete(key);
			stopTimer(slot, clock);
			if (slot.pending !== undefined) deliver(slot.pending);
		},
		clear() {
			for (const slot of slots.values()) stopTimer(slot, clock);
			slots.clear();
		},
	};
}

/** The timers by default: an unref'd `setTimeout`, so a folded event never keeps the process alive. */
function unrefTimers(): { set(callback: () => void, ms: number): unknown; clear(timer: unknown): void } {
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
 * Makes the publisher of one session. It emits on `bus` and subscribes to nothing, so the caller
 * keeps no subscription to release: `dispose` is all there is to call when the runtime goes away.
 */
export function createEventPublisher(bus: EventBus, options: EventPublisherOptions): EventPublisher {
	const sessionId = options.sessionId;
	const capabilities = options.capabilities ?? CAPABILITIES;
	const timers = options.timers ?? unrefTimers();
	const clock: FoldClock = { now: options.now ?? Date.now, set: timers.set, clear: timers.clear };
	const windowMs = options.coalesceMs ?? COALESCE_MS;
	let disposed = false;

	const runs = createFold<RunEvent>(windowMs, clock, (event) => bus.emit(EVENT_CHANNELS.run, event));
	const children = createFold<ChildEvent>(windowMs, clock, (event) => bus.emit(EVENT_CHANNELS.child, event));
	const jobs = createFold<JobsChangedEvent>(options.jobsChangedMs ?? JOBS_CHANGED_MS, clock, (event) =>
		bus.emit(EVENT_CHANNELS.jobsChanged, event),
	);
	/** The waiting set each run last reported, so that one set is reported once. */
	const waitingSets = new Map<string, string>();

	/** The key of an ask in a fold: its run and its id, which no separator of theirs can blur. */
	const askKey = (runId: string, askId: string): string => JSON.stringify([runId, askId]);

	/** Reports that a run waits, once per waiting set, unless it has settled. */
	const trackWaiting = (run: RunRecord): void => {
		if (SETTLED_RUN_STATUSES.has(run.status)) {
			waitingSets.delete(run.id);
			return;
		}
		const waiting = waitingOf(run);
		const key = waitingKey(waiting);
		if (waiting.questions.length === 0 && waiting.holes.length === 0) {
			waitingSets.delete(run.id);
			return;
		}
		if (waitingSets.get(run.id) === key) return;
		waitingSets.set(run.id, key);
		bus.emit(EVENT_CHANNELS.waiting, { version: VERSION, sessionId, runId: run.id, ...waiting });
	};

	return {
		ready() {
			if (disposed) return;
			// What waits belongs to the runtime that was there before, which a reload replaces.
			runs.clear();
			children.clear();
			jobs.clear();
			waitingSets.clear();
			bus.emit(EVENT_CHANNELS.ready, {
				version: VERSION,
				sessionId,
				capabilities: structuredClone(capabilities),
			});
		},
		run(run) {
			if (disposed) return;
			trackWaiting(run);
			runs.push(
				run.id,
				{
					version: VERSION,
					sessionId,
					runId: run.id,
					name: run.name,
					source: sourceOf(run.source),
					status: run.status,
					phase: activePhaseOf(run),
					usage: { ...run.usage },
					spawns: run.spawns,
					at: clock.now(),
				},
				SETTLED_RUN_STATUSES.has(run.status),
			);
		},
		child(child) {
			if (disposed) return;
			children.push(
				askKey(child.runId, child.askId),
				{
					version: VERSION,
					sessionId,
					runId: child.runId,
					askId: child.askId,
					agentKey: child.agentKey,
					agent: child.agent,
					phase: child.phase,
					...(child.model === undefined ? {} : { model: child.model }),
					...(child.provider === undefined ? {} : { provider: child.provider }),
					state: child.state,
					...(child.activity === undefined ? {} : { activity: child.activity }),
					usage: { ...child.usage },
					at: clock.now(),
				},
				isSettledAsk(child.state),
			);
		},
		usage(usage) {
			if (disposed) return;
			// The activity that waited is the last of the ask: it goes out before the usage that ends it.
			if (isSettledAsk(usage.state)) children.finish(askKey(usage.runId, usage.askId));
			bus.emit(EVENT_CHANNELS.usage, {
				version: VERSION,
				sessionId,
				runId: usage.runId,
				askId: usage.askId,
				agentKey: usage.agentKey,
				agent: usage.agent,
				phase: usage.phase,
				...(usage.model === undefined ? {} : { model: usage.model }),
				...(usage.provider === undefined ? {} : { provider: usage.provider }),
				usage: { ...usage.usage },
				state: usage.state,
				billed: usage.billed,
				at: clock.now(),
			});
		},
		jobsChanged() {
			if (disposed) return;
			jobs.push("", { version: VERSION, sessionId }, false);
		},
		dispose() {
			disposed = true;
			// A fold that is empty has nothing to deliver, so a timer that was already running when
			// dispose came finds no event to publish.
			runs.clear();
			children.clear();
			jobs.clear();
			waitingSets.clear();
		},
	};
}
