/**
 * Support shared by the tests of `runtime/driver.ts`.
 *
 * The driver runs against the real compiler and the real sandbox; what a test replaces is
 * everything outside the repository: the subagent runner, the clock, and the timers. `FakeRunner`
 * is a `SubagentRunner` whose asks a test answers, fails, stalls, or holds by hand, `FakeClock`
 * is a clock whose timers run only when the test moves it forward, and `startRun` compiles a
 * script and starts it in a temporary directory with a record, a journal, and a driver wired
 * together. No test waits for a timer of the driver: it advances the clock instead.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as pause, setImmediate as turn } from "node:timers/promises";

import { compileScript } from "../../compiler/index.ts";
import type { CompiledScript } from "../../compiler/types.ts";
import type {
	AgentDefinitionSource,
	AskEvent,
	AskFailureCode,
	AskOutcome,
	AskRequest,
	DriverSession,
	DriverTimers,
	RunOutcome,
	SettledAsk,
	StallNotice,
	SubagentRunner,
} from "../../runtime/driver.ts";
import { createDriverSession, RunDriver } from "../../runtime/driver.ts";
import { type CacheIndex, Journal } from "../../runtime/journal.ts";
import { DEFAULT_SETTINGS, type WorkflowSettings } from "../../settings.ts";
import type { Limits, PhaseNode, RunRecord, UsageTotals } from "../../types.ts";

/** Where the clock of every test starts, in ms since the epoch. */
export const START = 1_700_000_000_000;

/** How many runs were started, so that each gets an id of its own. */
let started = 0;

/** A new id for a run: `wf-` and twelve hex characters, never one another run had. */
export function nextRunId(): string {
	return `wf-${(++started).toString(16).padStart(12, "0")}`;
}

/** No test should wait longer than this for a condition, in ms: what a broken driver never does is reported by an assertion, not by the time limit of the test. */
const TIMEOUT = 8_000;

/** How long a run of a test may go on in real time before the harness stops it, so that nothing keeps the suite alive, in ms. */
const RUN_TIME_LIMIT_MS = 30_000;

/** The usage of an ask that consumed nothing. */
export const NO_USAGE: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

/** Every driver a test started, so that a failed assertion leaves no sandbox behind. */
const drivers: RunDriver[] = [];

/** Stops every driver a test started and has not settled. Call it from `after`. */
export async function stopEverything(): Promise<void> {
	await Promise.all(drivers.splice(0).map((driver) => driver.stop("user")));
}

/** Waits until `condition` holds, looking a few milliseconds apart. */
export async function until(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + TIMEOUT;
	while (!condition() && Date.now() < deadline) await pause(2);
	assert.ok(condition(), `the test never saw ${what}`);
}

/**
 * Waits until `condition` holds, for as long as a run of a test may go on. `until` is for what a
 * driver does in a moment; this one is for what takes real seconds no test moves, like the journal
 * of a flood of lines, which is written one serialized line at a time and under load outlasts the
 * wait `until` allows. What the condition waits for is still reported by an assertion, never by a
 * time limit of the test.
 */
export async function eventually(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + RUN_TIME_LIMIT_MS;
	while (!condition() && Date.now() < deadline) await pause(2);
	assert.ok(condition(), `the test never saw ${what}`);
}

/** Lets the event loop turn for a moment, so that nothing more is on its way. */
export async function breathe(ms = 30): Promise<void> {
	await pause(ms);
}

/**
 * Resolves with what `run` settles with, and fails once the time a run of a test may go on is past.
 * A settling run still takes real time no clock of a test moves: the sandbox has to confirm its end,
 * and the journal writes what the script queued before the run was said to be over, which under load
 * takes seconds.
 */
export async function settledOutcome(run: Promise<RunOutcome>, what: string): Promise<RunOutcome> {
	let limit: ReturnType<typeof setTimeout> | undefined;
	const answer = await Promise.race([
		run,
		new Promise<never>((_, reject) => {
			limit = setTimeout(() => reject(new Error(`the test never saw ${what}`)), RUN_TIME_LIMIT_MS);
			limit.unref();
		}),
	]);
	clearTimeout(limit);
	return answer;
}

/** The statuses of a run that goes on: what it started may still reach its sandbox. */
const GOING: ReadonlySet<RunRecord["status"]> = new Set(["running", "paused"]);

/**
 * How many results are with the sandbox of a run that it has not reported idle for, as the driver
 * counts them: its watchdog is armed while there are any. The count is the driver's own, so the
 * harness reads it where the driver keeps it; a driver that keeps it under another name fails every
 * test that moves the clock, at once.
 */
function resultsWithSandbox(driver: RunDriver): number {
	const count = (driver as unknown as { computing?: unknown }).computing;
	assert.ok(typeof count === "number", "the driver no longer counts the results with its sandbox as `computing`");
	return count;
}

/** A clock that stands still, with timers that run when the test moves the clock past them. */
export class FakeClock {
	private time = START;
	private nextId = 1;
	private readonly timers = new Map<number, { at: number; callback: () => void }>();

	/** The timers a driver waits on. */
	readonly driverTimers: DriverTimers = {
		set: (callback, ms) => {
			const id = this.nextId++;
			this.timers.set(id, { at: this.time + Math.max(0, ms), callback });
			// A timer set for no delay is due now: it runs on the next turn of the event loop, as a real one would.
			if (ms <= 0) void turn().then(() => this.runIfDue(id));
			return id;
		},
		clear: (timer) => {
			this.timers.delete(timer as number);
		},
	};

	/** Runs the timer `id` when it is still set and due at the time the clock reads. */
	private runIfDue(id: number): void {
		const timer = this.timers.get(id);
		if (timer === undefined || timer.at > this.time) return;
		this.timers.delete(id);
		timer.callback();
	}

	readonly now = (): number => this.time;

	/** The timers that are set and have not run. */
	get pending(): number {
		return this.timers.size;
	}

	/** The run the clock keeps time for, with how many of its results the journal is still writing. */
	private run: { driver: RunDriver; record: RunRecord; appending: () => number } | undefined;

	/** Says which run the clock keeps time for: `advance` waits for its sandbox. */
	keepsTimeOf(driver: RunDriver, record: RunRecord, appending: () => number): void {
		this.run = { driver, record, appending };
	}

	/**
	 * Moves the clock forward by `ms`, running every timer that comes due on the way, in order.
	 *
	 * First the run must have handed the sandbox every result, and the sandbox must have reported that
	 * it has nothing to run, unless the script computes on purpose (`computing`): the watchdog of the
	 * driver is armed from a result the sandbox has not reported idle for, and a clock moved past it
	 * first reads as a script that computes without end.
	 */
	async advance(ms: number, computing = false): Promise<void> {
		if (!computing) await this.quiet();
		const target = this.time + ms;
		for (;;) {
			const due = [...this.timers.entries()]
				.filter(([, timer]) => timer.at <= target)
				.sort((left, right) => left[1].at - right[1].at)[0];
			if (due === undefined) break;
			this.timers.delete(due[0]);
			this.time = Math.max(this.time, due[1].at);
			due[1].callback();
			// What the callback started sees the sandbox answer before the next timer runs.
			await pause(5);
		}
		this.time = target;
		await pause(5);
	}

	/** Runs the timers that are due now, without moving the clock. */
	async flush(): Promise<void> {
		await this.advance(0);
	}

	/** Waits until the run has handed the sandbox every result and the sandbox has reported that it has nothing to run. */
	private async quiet(): Promise<void> {
		const run = this.run;
		if (run === undefined) return;
		await until(
			() => !GOING.has(run.record.status) || (run.appending() === 0 && resultsWithSandbox(run.driver) === 0),
			"the sandbox to have every result and to report that it has nothing to run",
		);
	}
}

/** One ask the fake runner was given, in the hand of the test until it is answered. */
export class FakeAsk {
	readonly request: AskRequest;
	readonly finished: Promise<AskOutcome>;
	private readonly report: (event: AskEvent) => void;
	private readonly clock: FakeClock;
	/** Names the next question of the ask, as a child names each question of its own. */
	private readonly nextQuestionId: () => string;
	private settle: (outcome: AskOutcome) => void = () => undefined;
	private done = false;
	private touched: "none" | "read" | "write" = "none";

	constructor(
		request: AskRequest,
		report: (event: AskEvent) => void,
		signal: AbortSignal,
		clock: FakeClock,
		nextQuestionId: () => string,
	) {
		this.request = request;
		this.report = report;
		this.clock = clock;
		this.nextQuestionId = nextQuestionId;
		this.finished = new Promise<AskOutcome>((settle) => {
			this.settle = settle;
		});
		// A stop or a pause aborts the child, which answers `Cancelled`.
		signal.addEventListener("abort", () => this.fail("Cancelled", "The ask was aborted."), { once: true });
	}

	/** Whether the ask ended. */
	get isDone(): boolean {
		return this.done;
	}

	private end(outcome: AskOutcome): void {
		if (this.done) return;
		this.done = true;
		this.settle(outcome);
	}

	/** Answers with `text`, the final reply of the subagent. */
	say(text: string, usage: UsageTotals = NO_USAGE, toolCalls = 0): void {
		this.end({
			ok: true,
			value: text,
			text,
			usage: { ...usage, toolCalls },
			touched: this.touched,
			sessionFile: `sessions/${this.request.agentKey}.jsonl`,
		});
	}

	/** Answers a typed ask with a value. */
	json(value: unknown, usage: UsageTotals = NO_USAGE, toolCalls = 0): void {
		this.end({
			ok: true,
			value,
			text: JSON.stringify(value),
			usage: { ...usage, toolCalls },
			touched: this.touched,
			sessionFile: `sessions/${this.request.agentKey}.jsonl`,
		});
	}

	/** Fails the way the runner names it. */
	fail(code: AskFailureCode, message: string, usage: UsageTotals = NO_USAGE, toolCalls = 0): void {
		this.end({ ok: false, code, message, usage: { ...usage, toolCalls }, touched: this.touched });
	}

	/** Reports a tool call, which puts the subagent on its turn. */
	activity(tool: string): void {
		this.report({ type: "activity", activity: tool });
	}

	/** Reports a tool call that read or wrote. */
	touchedWith(touched: "read" | "write"): void {
		this.touched = touched;
		this.report({ type: "touched", touched });
	}

	/** Reports text of the subagent. */
	text(delta: string): void {
		this.report({ type: "text", delta });
	}

	/** Reports the tail of what the subagent writes, as the runner does once it makes no tool call. */
	writing(kind: "thinking" | "text", tail: string): void {
		this.report({ type: "writing", kind, tail });
	}

	/** Reports what the ask consumed so far. */
	usage(usage: Partial<UsageTotals> & { toolCalls?: number }): void {
		const { toolCalls = 0, ...totals } = usage;
		this.report({ type: "usage", usage: { ...NO_USAGE, ...totals, toolCalls } });
	}

	/** Says that the child is retrying by itself. */
	waitingProvider(): void {
		this.report({ type: "waiting-provider" });
	}

	/** Leaves a note for the log, which wakes nobody. */
	note(message: string): void {
		this.report({ type: "note", agent: this.request.name, message });
	}

	/** Asks the main agent a blocking question and returns the id of the question. */
	question(question: string, evidence = ""): string {
		const id = this.nextQuestionId();
		this.report({
			type: "question",
			question: { id, askId: this.request.askId, agent: this.request.name, question, evidence, askedAt: this.clock.now() },
		});
		return id;
	}
}

/** A `SubagentRunner` whose asks do what the test says. */
export class FakeRunner implements SubagentRunner {
	/** Every ask the driver gave the runner, in order. */
	readonly asks: FakeAsk[] = [];
	readonly steers: Array<{ askId: string; message: string; mode: "steer" | "follow_up" }> = [];
	readonly answers: Array<{ askId: string; questionId: string; message: string }> = [];
	/** Whether `steer` finds the ask running. */
	acceptsSteer = true;
	/** What an ask does once it starts. By default it answers at once. */
	onAsk: (ask: FakeAsk) => void = (ask) => {
		ask.say(`done: ${ask.request.instructions}`);
	};
	private readonly clock: FakeClock;
	private readonly starting: Array<(ask: FakeAsk) => void> = [];
	private live = 0;
	private peak = 0;
	/** How many questions the subagents asked, so that each gets an id of its own. */
	private questions = 0;

	constructor(clock: FakeClock) {
		this.clock = clock;
	}

	async ask(request: AskRequest, onEvent: (event: AskEvent) => void, signal: AbortSignal): Promise<AskOutcome> {
		const ask = new FakeAsk(request, onEvent, signal, this.clock, () => `q-${request.askId}-${++this.questions}`);
		this.asks.push(ask);
		this.live++;
		this.peak = Math.max(this.peak, this.live);
		void ask.finished.then(() => {
			this.live--;
		});
		this.onAsk(ask);
		// One ask starts one waiter: the next ask starts the next one.
		this.starting.shift()?.(ask);
		return ask.finished;
	}

	async steer(askId: string, message: string, mode: "steer" | "follow_up"): Promise<boolean> {
		this.steers.push({ askId, message, mode });
		return this.acceptsSteer;
	}

	async answer(askId: string, questionId: string, message: string): Promise<boolean> {
		this.answers.push({ askId, questionId, message });
		return true;
	}

	/** The asks that are going on. */
	get inFlight(): number {
		return this.live;
	}

	/** The most asks that went on at the same time. */
	get mostInFlight(): number {
		return this.peak;
	}

	/** The requests of every ask so far, in order. */
	get requests(): AskRequest[] {
		return this.asks.map((ask) => ask.request);
	}

	/** The instructions of every ask so far, in order. */
	get asked(): string[] {
		return this.requests.map((request) => request.instructions);
	}

	/** Resolves with the next ask that starts. */
	next(): Promise<FakeAsk> {
		return new Promise<FakeAsk>((resolve) => {
			this.starting.push(resolve);
		});
	}

	/** Resolves once `count` asks have started, with the first `count` of them. */
	async started(count: number): Promise<FakeAsk[]> {
		await until(() => this.asks.length >= count, `${count} asks to start`);
		return this.asks.slice(0, count);
	}
}

/** Makes the record of a run for a compiled script. */
export function makeRun(script: CompiledScript, at: { dir: string; cwd: string }, overrides: Partial<RunRecord> = {}): RunRecord {
	const phases: PhaseNode[] = script.phases.map((phase) => ({
		index: phase.index,
		name: phase.name,
		successors: [...phase.successors],
		asks: phase.asks,
		commands: phase.commands,
		loop: phase.loop,
	}));
	const run: RunRecord = {
		version: 1,
		id: nextRunId(),
		name: "a test run",
		status: "running",
		createdAt: new Date(START).toISOString(),
		cwd: at.cwd,
		sessionId: "session-1",
		ownerPid: process.pid,
		scriptPath: join(at.dir, "draft.workflow.ts"),
		originalPath: join(at.dir, "original.ts"),
		effectivePath: join(at.dir, "effective.ts"),
		scriptHash: script.scriptHash,
		source: { kind: "script" },
		options: { maxConcurrency: DEFAULT_SETTINGS.maxConcurrentSubagentsPerRun, mcp: false },
		limits: {},
		worktreeAgents: [],
		spawns: 0,
		pausedMs: 0,
		phases,
		phaseStates: phases.map((phase) => ({ index: phase.index, state: "pending", entered: 0 })),
		steps: [],
		agents: [],
		logs: [],
		reports: [],
		artifacts: [],
		holes: [],
		questions: [],
		usage: { ...NO_USAGE },
		notified: [],
	};
	return Object.assign(run, overrides);
}

/** What `startRun` takes over a script. */
export interface StartOptions {
	settings?: Partial<WorkflowSettings>;
	limits?: Limits;
	maxConcurrency?: number;
	replay?: boolean;
	cache?: CacheIndex;
	definitions?: AgentDefinitionSource;
	/** What the runs of a session share; made from the settings when omitted. */
	session?: DriverSession;
	/** The record of a run that is resumed: its directory, its journal, and its script are used again. */
	run?: RunRecord;
	/** A workspace of its own, for a test that needs a repository. */
	cwd?: string;
	/** Changes over the record of a new run, as a crash or another process would have left it. */
	record?: Partial<RunRecord>;
	/** The clock the run is given; made by the harness when omitted. One clock lets a test run several attempts of a run on the same time line. */
	clock?: FakeClock;
	/**
	 * Changes the compiled script before the driver gets it. A test uses it for what compiling cannot
	 * produce: a plan that names other commands than the script, or JavaScript of its own ahead of the body.
	 */
	plan?: (script: CompiledScript) => CompiledScript;
	random?: () => number;
}

/** A run a test started. */
export interface Harness {
	/** The directory of the run. */
	readonly dir: string;
	/** The workspace the script reads and runs in. */
	readonly cwd: string;
	readonly script: CompiledScript;
	readonly source: { text: string; path: string };
	readonly settings: WorkflowSettings;
	readonly run: RunRecord;
	readonly driver: RunDriver;
	readonly runner: FakeRunner;
	readonly clock: FakeClock;
	readonly journal: Journal;
	readonly session: DriverSession;
	/** Resolves with the outcome of the run. */
	readonly done: Promise<RunOutcome>;
	/** Every ask that settled, in order. */
	readonly settled: SettledAsk[];
	/** Every subagent that was flagged as silent. */
	readonly stalls: StallNotice[];
	/** How often the record was persisted. */
	readonly persisted: number;
}

/** Compiles `text`, makes a run of it in a temporary directory, and starts it. */
export async function startRun(text: string, options: StartOptions = {}): Promise<Harness> {
	const clock = options.clock ?? new FakeClock();
	const settings: WorkflowSettings = { ...DEFAULT_SETTINGS, ...options.settings };
	const session = options.session ?? createDriverSession(settings, { now: clock.now });
	const runner = new FakeRunner(clock);
	const resumed = options.run;
	const dir = resumed === undefined ? await mkdtemp(join(tmpdir(), "subflow-driver-")) : dirname(resumed.effectivePath);
	const cwd = options.cwd ?? join(dir, "workspace");
	await mkdir(cwd, { recursive: true });
	const source = { text, path: join(dir, "draft.workflow.ts") };
	const compiled = await compileScript(source, "run");
	assert.ok(compiled.ok, `the script of the test does not compile: ${JSON.stringify(compiled.ok ? [] : compiled.diagnostics)}`);
	const script = options.plan?.(compiled.script) ?? compiled.script;
	const journal = await Journal.open(join(dir, "journal.jsonl"));
	const run = resumed ?? makeRun(script, { dir, cwd }, options.record);
	// Every result the run hands its sandbox comes through the journal first: the clock waits until none is being
	// written, so that none reaches the sandbox once the clock moved on (see `FakeClock.advance`).
	let appending = 0;
	const append = journal.append.bind(journal);
	journal.append = (entry) => {
		appending++;
		return append(entry).finally(() => {
			appending--;
		});
	};
	const settled: SettledAsk[] = [];
	const stalls: StallNotice[] = [];
	let persisted = 0;
	const driver = new RunDriver({
		run,
		script,
		cwd,
		sessionId: run.sessionId,
		runDir: dir,
		runner,
		journal,
		limits: options.limits,
		options: { maxConcurrency: options.maxConcurrency ?? run.options.maxConcurrency, mcp: run.options.mcp },
		replay: options.replay === true,
		cache: options.cache,
		now: clock.now,
		timers: clock.driverTimers,
		persist: () => {
			persisted++;
		},
		settings,
		session,
		random: options.random ?? (() => 0),
		definitions: options.definitions,
		onAskSettled: (ask) => {
			settled.push(ask);
		},
		onStall: (stall) => {
			stalls.push(stall);
		},
	});
	drivers.push(driver);
	clock.keepsTimeOf(driver, run, () => appending);
	// A run must never keep the suite alive. A script that computes without ending is stopped by the
	// watchdog of the driver, on the clock of the test; when a test moves that clock before the watchdog
	// is armed, the sandbox would spin for ever. So after this long in real time the run is stopped.
	const safety = setTimeout(() => void driver.stop("user"), RUN_TIME_LIMIT_MS);
	safety.unref();
	const harness: Harness = {
		dir,
		cwd,
		script,
		source,
		settings,
		run,
		driver,
		runner,
		clock,
		journal,
		session,
		done: driver.start(),
		settled,
		stalls,
		get persisted() {
			return persisted;
		},
	};
	return harness;
}
