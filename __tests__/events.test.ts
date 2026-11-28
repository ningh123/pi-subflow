import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import {
	CAPABILITIES,
	type ChildEvent,
	createEventPublisher,
	EVENT_CHANNELS,
	isSettledAsk,
	type JobsChangedEvent,
	type ReadyEvent,
	type RunEvent,
	runSummaryOf,
	type UsageEvent,
	type WaitingEvent,
} from "../integration/events.ts";
import type { HoleRecord, QuestionRecord, RunRecord, UsageTotals } from "../types.ts";

const SESSION = "session-1";

const USAGE: UsageTotals = { input: 120, output: 30, cacheRead: 800, cacheWrite: 64, cost: 0.012, turns: 3 };

const NOTHING: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

/** The event bus of a test: a few lines that record what is emitted and hand it to the listeners. */
interface FakeBus extends EventBus {
	emitted: { channel: string; data: unknown }[];
}

function fakeBus(): FakeBus {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const bus: FakeBus = {
		emitted: [],
		emit(channel, data) {
			bus.emitted.push({ channel, data });
			for (const listener of [...(listeners.get(channel) ?? [])]) listener(data);
		},
		on(channel, listener) {
			const set = listeners.get(channel) ?? new Set();
			set.add(listener);
			listeners.set(channel, set);
			return () => {
				set.delete(listener);
			};
		},
	};
	return bus;
}

interface FakeTimer {
	at: number;
	run: () => void;
}

/** The clock and the timers of a test: time moves only when the test moves it, so no test waits. */
function fakeClock(start = 1_000) {
	let time = start;
	const timers: FakeTimer[] = [];
	return {
		now: () => time,
		timers: {
			set: (callback: () => void, ms: number): unknown => {
				const timer = { at: time + ms, run: callback };
				timers.push(timer);
				return timer;
			},
			clear: (timer: unknown) => {
				const at = timers.indexOf(timer as FakeTimer);
				if (at !== -1) timers.splice(at, 1);
			},
		},
		advance: (ms: number) => {
			time += ms;
		},
		/** Takes a timer out of the clock, so that a later fire cannot reach it, and returns its callback. */
		take: (timer: unknown): (() => void) => {
			const at = timers.indexOf(timer as FakeTimer);
			if (at !== -1) timers.splice(at, 1);
			return (timer as FakeTimer).run;
		},
		/** Runs every timer that is due, in the order it was set, and those a run arms anew. */
		fire: (): number => {
			let ran = 0;
			for (const timer of [...timers]) {
				if (timer.at > time || !timers.includes(timer)) continue;
				timers.splice(timers.indexOf(timer), 1);
				timer.run();
				ran++;
			}
			return ran;
		},
		/** Runs every timer there is, due or not. */
		fireEarly: (): number => {
			const late = [...timers];
			timers.length = 0;
			for (const timer of late) timer.run();
			return late.length;
		},
		/** The timers the clock holds right now. */
		held: (): unknown[] => [...timers],
		pending: (): number => timers.length,
	};
}

/** A clock and the options a publisher takes from it. */
function clockOptions(clock: ReturnType<typeof fakeClock>) {
	return { now: clock.now, timers: clock.timers };
}

function eventsOf<T>(bus: FakeBus, channel: string): T[] {
	return bus.emitted.filter((entry) => entry.channel === channel).map((entry) => entry.data as T);
}

function channelsOf(bus: FakeBus): string[] {
	return bus.emitted.map((entry) => entry.channel);
}

function run(overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id: "wf-0123456789ab",
		name: "PR review",
		status: "running",
		createdAt: "2026-11-24T00:00:00.000Z",
		cwd: "/work/proj",
		sessionId: SESSION,
		ownerPid: 1,
		scriptPath: "/runs/wf-0123456789ab/original.ts",
		originalPath: "/runs/wf-0123456789ab/original.ts",
		effectivePath: "/runs/wf-0123456789ab/effective.ts",
		scriptHash: "abc123",
		source: { kind: "script" },
		options: { maxConcurrency: 4, mcp: false },
		limits: {},
		worktreeAgents: [],
		spawns: 0,
		pausedMs: 0,
		phases: [
			{ index: 0, name: "Plan", successors: [1], asks: 0, commands: 0, loop: false },
			{ index: 1, name: "Review", successors: [2], asks: 2, commands: 0, loop: false },
			{ index: 2, name: "Report", successors: [], asks: 0, commands: 1, loop: false },
		],
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "active", entered: 1 },
			{ index: 2, state: "pending", entered: 0 },
		],
		steps: [],
		agents: [],
		logs: [],
		reports: [],
		artifacts: [],
		holes: [],
		questions: [],
		usage: { ...USAGE },
		notified: [],
		...overrides,
	};
}

function activity(overrides: Partial<ChildEvent> = {}): ChildEvent {
	return {
		version: 1,
		sessionId: SESSION,
		runId: "wf-0123456789ab",
		askId: "ask-1",
		agentKey: "n-reviewer-2d70999a",
		agent: "reviewer",
		phase: "Review",
		state: "running",
		usage: NOTHING,
		at: 0,
		...overrides,
	};
}

function usage(overrides: Partial<UsageEvent> = {}): UsageEvent {
	return {
		version: 1,
		sessionId: SESSION,
		runId: "wf-0123456789ab",
		askId: "ask-1",
		agentKey: "n-reviewer-2d70999a",
		agent: "reviewer",
		phase: "Review",
		usage: USAGE,
		state: "done",
		billed: true,
		at: 0,
		...overrides,
	};
}

function question(id: string, answered = false): QuestionRecord {
	return {
		id,
		askId: "ask-1",
		agent: "reviewer",
		question: `Question ${id}`,
		evidence: "",
		askedAt: 5,
		...(answered ? { answeredAt: 9, answer: "yes" } : {}),
	};
}

function hole(id: string, status: HoleRecord["status"] = "waiting"): HoleRecord {
	return {
		id,
		site: "L12C7",
		name: "fix",
		typeName: "string",
		prompt: "Fix it",
		line: 12,
		column: 7,
		bindings: [{ name: "count", type: "number" }],
		status,
		reaches: 1,
	};
}

describe("EVENT_CHANNELS and CAPABILITIES", () => {
	it("names the six event channels", () => {
		assert.deepEqual(
			{ ...EVENT_CHANNELS },
			{
				ready: "pi-subflow:ready",
				run: "pi-subflow:run",
				child: "pi-subflow:child",
				usage: "pi-subflow:usage",
				waiting: "pi-subflow:waiting",
				jobsChanged: "pi-subflow:jobs-changed",
			},
		);
	});

	it("declares every event and every accounting capability of this version", () => {
		assert.deepEqual(CAPABILITIES, {
			version: 1,
			events: { run: true, child: true, usage: true, waiting: true, jobsChanged: true },
			accounting: { exact: true, cacheSplit: true, replayAware: true, perPhase: true },
		});
	});
});

describe("isSettledAsk", () => {
	it("is true for an ask that succeeded, failed, was cancelled, or was answered from the journal or the cache", () => {
		for (const state of ["done", "failed", "cancelled", "replayed", "cached"] as const) {
			assert.equal(isSettledAsk(state), true, state);
		}
	});

	it("is false for an ask that is still going on", () => {
		for (const state of ["queued", "running", "paused", "waiting-provider", "waiting-answer"] as const) {
			assert.equal(isSettledAsk(state), false, state);
		}
	});
});

describe("runSummaryOf", () => {
	it("computes the row of a run from its record", () => {
		const summary = runSummaryOf(run({ stopReason: "budget", spawns: 3 }));
		assert.deepEqual(summary, {
			runId: "wf-0123456789ab",
			name: "PR review",
			source: "script",
			status: "running",
			stopReason: "budget",
			phase: "Review",
			phases: run().phases,
			usage: USAGE,
			spawns: 3,
			maxConcurrency: 4,
			waiting: { questions: [], holes: [] },
		});
	});

	it("leaves stopReason out when the run has none", () => {
		assert.equal("stopReason" in runSummaryOf(run()), false);
	});

	it("names the phase that is active, and none when no phase is", () => {
		assert.equal(runSummaryOf(run()).phase, "Review");
		const idle = run();
		for (const state of idle.phaseStates) state.state = "pending";
		assert.equal(runSummaryOf(idle).phase, "");
	});

	it("names the source by its kind and by its name when it has one", () => {
		assert.equal(runSummaryOf(run({ source: { kind: "delegate" } })).source, "delegate");
		assert.equal(runSummaryOf(run({ source: { kind: "saved", name: "pr-review" } })).source, "saved:pr-review");
		assert.equal(runSummaryOf(run({ source: { kind: "path", name: "" } })).source, "path");
	});

	it("holds only the questions not answered and the holes not filled", () => {
		const summary = runSummaryOf(
			run({
				questions: [question("q-1"), question("q-2", true)],
				holes: [hole("hole#1"), hole("hole#2", "filled"), hole("hole#3", "cancelled")],
			}),
		);
		assert.deepEqual(
			summary.waiting.questions.map((pending) => pending.id),
			["q-1"],
		);
		assert.deepEqual(
			summary.waiting.holes.map((pending) => pending.id),
			["hole#1"],
		);
	});

	it("shares nothing with the record it reads", () => {
		const record = run({ phases: [...run().phases], holes: [hole("hole#1")] });
		const summary = runSummaryOf(record);
		record.phases[0]?.successors.push(9);
		record.usage.input = 9999;
		record.holes[0]?.bindings.push({ name: "other", type: "string" });
		record.name = "changed";
		assert.deepEqual(summary.phases[0]?.successors, [1]);
		assert.equal(summary.usage.input, 120);
		assert.equal(summary.name, "PR review");
		assert.equal(summary.waiting.holes[0]?.bindings.length, 1);
	});
});

describe("ready", () => {
	it("carries the version, the session, and the capabilities", () => {
		const bus = fakeBus();
		createEventPublisher(bus, { sessionId: SESSION }).ready();
		assert.deepEqual(bus.emitted, [
			{ channel: "pi-subflow:ready", data: { version: 1, sessionId: SESSION, capabilities: CAPABILITIES } },
		]);
	});

	it("is emitted again after a reload, with the same session, and drops what waited before", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.ready();
		publisher.run(run());
		publisher.run(run({ status: "paused" }));
		publisher.jobsChanged();
		publisher.jobsChanged();
		assert.equal(clock.pending(), 2);
		publisher.ready();
		assert.deepEqual(channelsOf(bus), ["pi-subflow:ready", "pi-subflow:run", "pi-subflow:jobs-changed", "pi-subflow:ready"]);
		clock.advance(1_000);
		clock.fireEarly();
		assert.equal(bus.emitted.length, 4, "nothing of the runtime that was replaced is published later");
		assert.equal(clock.pending(), 0);
	});

	it("gives each event its own copy of the capabilities", () => {
		const bus = fakeBus();
		const publisher = createEventPublisher(bus, { sessionId: SESSION });
		publisher.ready();
		publisher.ready();
		const events = eventsOf<ReadyEvent>(bus, "pi-subflow:ready");
		assert.notEqual(events[0], events[1]);
		const first = events[0];
		assert.ok(first);
		first.capabilities.events.run = false;
		assert.equal(events[1]?.capabilities.events.run, true);
		assert.equal(CAPABILITIES.events.run, true);
	});
});

describe("run", () => {
	it("carries what a run event lists, stamped with when it was reported", () => {
		const bus = fakeBus();
		const clock = fakeClock(5_000);
		createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) }).run(
			run({ source: { kind: "saved", name: "pr-review" }, spawns: 2 }),
		);
		assert.deepEqual(eventsOf<RunEvent>(bus, "pi-subflow:run"), [
			{
				version: 1,
				sessionId: SESSION,
				runId: "wf-0123456789ab",
				name: "PR review",
				source: "saved:pr-review",
				status: "running",
				phase: "Review",
				usage: USAGE,
				spawns: 2,
				at: 5_000,
			},
		]);
	});

	it("shares nothing with the record, which the driver goes on changing", () => {
		const bus = fakeBus();
		const record = run();
		createEventPublisher(bus, { sessionId: SESSION }).run(record);
		record.usage.input = 9999;
		record.name = "changed";
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run")[0]?.usage.input, 120);
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run")[0]?.name, "PR review");
	});

	it("delivers the first change of a run at once and folds the changes inside the window into one", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.run(run());
		publisher.run(run({ status: "paused" }));
		publisher.run(run({ spawns: 7 }));
		assert.deepEqual(
			eventsOf<RunEvent>(bus, "pi-subflow:run").map((event) => [event.status, event.spawns, event.at]),
			[["running", 0, 1_000]],
			"the changes inside the window wait",
		);
		assert.equal(clock.pending(), 1, "one timer carries the latest change");
		clock.advance(100);
		clock.fire();
		assert.deepEqual(
			eventsOf<RunEvent>(bus, "pi-subflow:run").map((event) => [event.status, event.spawns, event.at]),
			[
				["running", 0, 1_000],
				["running", 7, 1_000],
			],
			"the event that waits is the latest one, stamped with when it was reported",
		);
		assert.equal(clock.pending(), 0);
	});

	it("delivers at once a change that comes once the window is over, and not one before", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.run(run());
		clock.advance(99);
		publisher.run(run({ spawns: 1 }));
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 1, "99 ms after a delivery is inside its window");
		clock.advance(1);
		clock.fire();
		publisher.run(run({ spawns: 2 }));
		clock.advance(99);
		publisher.run(run({ spawns: 3 }));
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 2, "a delivery starts a window of its own");
		clock.advance(1);
		clock.fire();
		assert.equal(clock.pending(), 0);
		clock.advance(100);
		publisher.run(run({ spawns: 5 }));
		assert.deepEqual(
			eventsOf<RunEvent>(bus, "pi-subflow:run").map((event) => event.spawns),
			[0, 1, 3, 5],
			"a change that comes once the window is over goes out at once",
		);
		assert.equal(clock.pending(), 0);
	});

	it("waits the rest of the window when its timer runs early", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.run(run());
		publisher.run(run({ spawns: 1 }));
		clock.advance(40);
		clock.fireEarly();
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 1, "40 ms into the window nothing is due");
		assert.equal(clock.pending(), 1, "the timer is armed again for the rest of the window");
		clock.advance(59);
		clock.fire();
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 1);
		clock.advance(1);
		clock.fire();
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 2);
	});

	it("folds each run apart", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.run(run({ id: "wf-aaaaaaaaaaaa" }));
		publisher.run(run({ id: "wf-aaaaaaaaaaaa" }));
		publisher.run(run({ id: "wf-bbbbbbbbbbbb" }));
		assert.deepEqual(
			eventsOf<RunEvent>(bus, "pi-subflow:run").map((event) => event.runId),
			["wf-aaaaaaaaaaaa", "wf-bbbbbbbbbbbb"],
		);
		assert.equal(clock.pending(), 1);
	});

	it("delivers the settle of a run at once, whatever the window, and nothing trails after it", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.run(run({ status: "running", spawns: 1 }));
		publisher.run(run({ status: "running", spawns: 2 }));
		publisher.run(run({ status: "completed", spawns: 3 }));
		assert.deepEqual(
			eventsOf<RunEvent>(bus, "pi-subflow:run").map((event) => [event.status, event.spawns]),
			[
				["running", 1],
				["completed", 3],
			],
			"the settle replaces the change that waited",
		);
		assert.equal(clock.pending(), 0, "no timer is left to deliver the change the settle replaced");
		clock.advance(1_000);
		clock.fireEarly();
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 2);
	});

	it("delivers a run that starts again after its settle at once", () => {
		const bus = fakeBus();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(fakeClock()) });
		publisher.run(run({ status: "stopped", stopReason: "user" }));
		publisher.run(run({ status: "running" }));
		assert.deepEqual(
			eventsOf<RunEvent>(bus, "pi-subflow:run").map((event) => event.status),
			["stopped", "running"],
		);
	});
});

describe("child", () => {
	it("carries what a child event lists of an ask", () => {
		const bus = fakeBus();
		const clock = fakeClock(7_000);
		createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) }).child(
			activity({ model: "anthropic/claude-sonnet-4-5", provider: "anthropic", activity: "bash npm test", usage: USAGE }),
		);
		assert.deepEqual(eventsOf<ChildEvent>(bus, "pi-subflow:child"), [
			{
				version: 1,
				sessionId: SESSION,
				runId: "wf-0123456789ab",
				askId: "ask-1",
				agentKey: "n-reviewer-2d70999a",
				agent: "reviewer",
				phase: "Review",
				model: "anthropic/claude-sonnet-4-5",
				provider: "anthropic",
				state: "running",
				activity: "bash npm test",
				usage: USAGE,
				at: 7_000,
			},
		]);
	});

	it("leaves out a model, a provider, and an activity the ask does not have", () => {
		const bus = fakeBus();
		createEventPublisher(bus, { sessionId: SESSION }).child(activity());
		const event = eventsOf<ChildEvent>(bus, "pi-subflow:child")[0];
		assert.deepEqual(Object.keys(event ?? {}), [
			"version",
			"sessionId",
			"runId",
			"askId",
			"agentKey",
			"agent",
			"phase",
			"state",
			"usage",
			"at",
		]);
	});

	it("shares nothing with what the caller passed, which the driver goes on using", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		const report = activity({ usage: { ...USAGE } });
		publisher.child(report);
		report.usage.input = 9999;
		report.activity = "bash test";
		const first = eventsOf<ChildEvent>(bus, "pi-subflow:child")[0];
		assert.equal(first?.usage.input, 120);
		assert.equal(first?.activity, undefined);
		// The event that waits is a copy taken when it was reported, not when it goes out.
		const later = activity({ activity: "read a.ts", usage: { ...USAGE } });
		publisher.child(later);
		later.usage.input = 9999;
		later.activity = "changed";
		clock.advance(100);
		clock.fire();
		const last = eventsOf<ChildEvent>(bus, "pi-subflow:child").at(-1);
		assert.equal(last?.usage.input, 120);
		assert.equal(last?.activity, "read a.ts");
	});

	it("folds the activity of one ask and keeps two asks apart", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.child(activity({ state: "running" }));
		publisher.child(activity({ activity: "read src/index.ts" }));
		publisher.child(activity({ activity: "bash npm test", usage: USAGE }));
		publisher.child(activity({ askId: "ask-2", agentKey: "n-writer-11111111", agent: "writer", state: "queued" }));
		assert.deepEqual(
			bus.emitted.map((entry) => {
				const event = entry.data as ChildEvent;
				return [entry.channel, event.askId, event.activity ?? null];
			}),
			[
				["pi-subflow:child", "ask-1", null],
				["pi-subflow:child", "ask-2", null],
			],
		);
		clock.advance(100);
		clock.fire();
		const last = eventsOf<ChildEvent>(bus, "pi-subflow:child").at(-1);
		assert.equal(last?.askId, "ask-1");
		assert.equal(last?.activity, "bash npm test");
		assert.deepEqual(last?.usage, USAGE);
	});

	it("delivers the finish of an ask at once, whatever the window, and nothing trails after it", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.child(activity({ state: "running" }));
		publisher.child(activity({ activity: "bash npm test" }));
		publisher.child(activity({ state: "cancelled" }));
		assert.deepEqual(
			eventsOf<ChildEvent>(bus, "pi-subflow:child").map((event) => event.state),
			["running", "cancelled"],
		);
		assert.equal(clock.pending(), 0);
		for (const state of ["done", "failed", "replayed", "cached"] as const) {
			publisher.child(activity({ askId: `ask-${state}`, state: "running" }));
			publisher.child(activity({ askId: `ask-${state}`, state }));
		}
		assert.equal(clock.pending(), 0, "every state an ask settles in goes out at once");
		clock.advance(1_000);
		clock.fireEarly();
		assert.equal(eventsOf<ChildEvent>(bus, "pi-subflow:child").length, 10);
	});
});

describe("usage", () => {
	it("carries what a usage event lists, with the state and whether the ask was billed", () => {
		const bus = fakeBus();
		const clock = fakeClock(9_000);
		createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) }).usage(
			usage({ state: "replayed", billed: false, usage: NOTHING }),
		);
		assert.deepEqual(eventsOf<UsageEvent>(bus, "pi-subflow:usage"), [
			{
				version: 1,
				sessionId: SESSION,
				runId: "wf-0123456789ab",
				askId: "ask-1",
				agentKey: "n-reviewer-2d70999a",
				agent: "reviewer",
				phase: "Review",
				usage: NOTHING,
				state: "replayed",
				billed: false,
				at: 9_000,
			},
		]);
	});

	it("shares nothing with the usage the caller passed", () => {
		const bus = fakeBus();
		const report = usage({ usage: { ...USAGE } });
		createEventPublisher(bus, { sessionId: SESSION }).usage(report);
		report.usage.input = 9999;
		report.state = "failed";
		assert.equal(eventsOf<UsageEvent>(bus, "pi-subflow:usage")[0]?.usage.input, 120);
		assert.equal(eventsOf<UsageEvent>(bus, "pi-subflow:usage")[0]?.state, "done");
	});

	it("delivers every usage event, even two inside one window", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.usage(usage({ state: "running", usage: NOTHING }));
		publisher.usage(usage({ state: "running" }));
		publisher.usage(usage({ state: "done" }));
		assert.deepEqual(
			eventsOf<UsageEvent>(bus, "pi-subflow:usage").map((event) => event.state),
			["running", "running", "done"],
		);
		assert.equal(clock.pending(), 0, "no usage event ever waits");
	});

	it("delivers the activity that waits for an ask before the usage that ends the ask", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.child(activity({ state: "running" }));
		publisher.child(activity({ activity: "bash npm test" }));
		publisher.usage(usage({ state: "running", usage: NOTHING }));
		assert.deepEqual(
			channelsOf(bus),
			["pi-subflow:child", "pi-subflow:usage"],
			"a usage event that does not end the ask leaves the fold alone",
		);
		publisher.usage(usage({ state: "done" }));
		assert.deepEqual(
			bus.emitted.map((entry) => {
				const event = entry.data as ChildEvent;
				return [entry.channel, event.state, event.activity ?? null, event.at];
			}),
			[
				["pi-subflow:child", "running", null, 1_000],
				["pi-subflow:usage", "running", null, 1_000],
				["pi-subflow:child", "running", "bash npm test", 1_000],
				["pi-subflow:usage", "done", null, 1_000],
			],
			"the last activity goes out first, so a consumer never reads running after done",
		);
		assert.equal(clock.pending(), 0, "the ask is over: its fold is gone");
		clock.advance(1_000);
		clock.fireEarly();
		assert.equal(bus.emitted.length, 4);
	});
});

describe("waiting", () => {
	it("reports the questions not answered and the holes not filled, before the run event of the same change", () => {
		const bus = fakeBus();
		createEventPublisher(bus, { sessionId: SESSION }).run(
			run({ questions: [question("q-1"), question("q-2", true)], holes: [hole("hole#1"), hole("hole#2", "filled")] }),
		);
		assert.deepEqual(channelsOf(bus), ["pi-subflow:waiting", "pi-subflow:run"]);
		assert.deepEqual(eventsOf<WaitingEvent>(bus, "pi-subflow:waiting"), [
			{ version: 1, sessionId: SESSION, runId: "wf-0123456789ab", questions: [question("q-1")], holes: [hole("hole#1")] },
		]);
	});

	it("reports one waiting set once, however often the run changes", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		const waiting = run({ questions: [question("q-1")] });
		publisher.run(waiting);
		publisher.run(waiting);
		publisher.run(waiting);
		clock.advance(100);
		clock.fire();
		assert.equal(eventsOf<WaitingEvent>(bus, "pi-subflow:waiting").length, 1);
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 2, "the run events are folded as usual");
	});

	it("reports a set that changed, whatever was added, answered, or reordered", () => {
		const bus = fakeBus();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(fakeClock()) });
		publisher.run(run({ questions: [question("q-1"), question("q-2")] }));
		publisher.run(run({ questions: [question("q-2"), question("q-1")] }));
		publisher.run(run({ questions: [question("q-2")] }));
		publisher.run(run({ holes: [hole("hole#1")] }));
		assert.deepEqual(
			eventsOf<WaitingEvent>(bus, "pi-subflow:waiting").map((event) => [
				event.questions.map((pending) => pending.id),
				event.holes.map((pending) => pending.id),
			]),
			[
				[["q-1", "q-2"], []],
				[["q-2"], []],
				[[], ["hole#1"]],
			],
		);
	});

	it("reports nothing for a run that waits on nothing, and the same set again once the run stopped waiting", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.run(run());
		publisher.run(run({ questions: [question("q-1", true)] }));
		assert.equal(eventsOf<WaitingEvent>(bus, "pi-subflow:waiting").length, 0, "an answered question waits on nobody");
		publisher.run(run({ questions: [question("q-1")] }));
		publisher.run(run({ questions: [question("q-1", true)] }));
		publisher.run(run());
		publisher.run(run({ questions: [question("q-1")] }));
		assert.equal(eventsOf<WaitingEvent>(bus, "pi-subflow:waiting").length, 2);
		clock.advance(100);
		clock.fire();
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 2, "the run events are folded as usual");
	});

	it("reports nothing for a run that settled, and forgets the set it waited on", () => {
		const bus = fakeBus();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(fakeClock()) });
		const questions = [question("q-1")];
		publisher.run(run({ status: "stopped", stopReason: "user", questions }));
		assert.equal(eventsOf<WaitingEvent>(bus, "pi-subflow:waiting").length, 0, "a run that settled waits on nobody");
		publisher.run(run({ status: "running", questions }));
		assert.equal(eventsOf<WaitingEvent>(bus, "pi-subflow:waiting").length, 1, "the run that runs again waits");
	});

	it("gives the consumer copies that share nothing with the record", () => {
		const bus = fakeBus();
		const record = run({ questions: [question("q-1")], holes: [hole("hole#1")] });
		createEventPublisher(bus, { sessionId: SESSION }).run(record);
		const event = eventsOf<WaitingEvent>(bus, "pi-subflow:waiting")[0];
		const asked = record.questions[0];
		assert.ok(asked);
		asked.question = "changed";
		record.holes[0]?.bindings.push({ name: "other", type: "string" });
		assert.equal(event?.questions[0]?.question, "Question q-1");
		assert.equal(event?.holes[0]?.bindings.length, 1);
	});
});

describe("jobs-changed", () => {
	it("carries the version and the session and nothing else", () => {
		const bus = fakeBus();
		createEventPublisher(bus, { sessionId: SESSION }).jobsChanged();
		assert.deepEqual(bus.emitted, [{ channel: "pi-subflow:jobs-changed", data: { version: 1, sessionId: SESSION } }]);
	});

	it("goes out at most once per 250 ms", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.jobsChanged();
		publisher.jobsChanged();
		publisher.jobsChanged();
		assert.equal(eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length, 1, "the first goes out at once");
		assert.equal(clock.pending(), 1);
		clock.advance(249);
		clock.fire();
		assert.equal(eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length, 1);
		clock.advance(1);
		clock.fire();
		assert.equal(
			eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length,
			2,
			"the changes inside the window cost one more event",
		);
		assert.equal(clock.pending(), 0);
		publisher.jobsChanged();
		assert.equal(eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length, 2, "a delivery starts a window of its own");
		clock.advance(250);
		clock.fire();
		assert.equal(eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length, 3);
		assert.equal(clock.pending(), 0);
		clock.advance(250);
		publisher.jobsChanged();
		assert.equal(
			eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length,
			4,
			"the window over, the next goes out at once",
		);
		assert.equal(clock.pending(), 0);
	});

	it("folds a change that comes inside a window into one event at its end", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.jobsChanged();
		clock.advance(100);
		publisher.jobsChanged();
		publisher.jobsChanged();
		clock.advance(149);
		clock.fire();
		assert.equal(eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length, 1);
		clock.advance(1);
		clock.fire();
		assert.equal(eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length, 2);
	});
});

describe("dispose", () => {
	it("publishes nothing after dispose, whatever is called", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.ready();
		publisher.run(run());
		publisher.run(run({ spawns: 1 }));
		publisher.child(activity({ activity: "read a.ts" }));
		publisher.child(activity({ activity: "bash test" }));
		publisher.jobsChanged();
		publisher.jobsChanged();
		publisher.usage(usage());
		publisher.dispose();
		const before = bus.emitted.length;
		// Twice each: a first call that slipped through would only open a fold, a second would arm a timer.
		for (let attempt = 0; attempt < 2; attempt++) {
			publisher.ready();
			publisher.run(run({ questions: [question("q-1")] }));
			publisher.child(activity({ state: "running" }));
			publisher.usage(usage());
			publisher.jobsChanged();
		}
		assert.equal(bus.emitted.length, before);
		assert.equal(clock.pending(), 0, "and nothing that is called arms a timer");
		clock.advance(10_000);
		clock.fireEarly();
		assert.equal(bus.emitted.length, before);
		assert.equal(clock.pending(), 0, "every timer is gone");
	});

	it("publishes nothing from a timer that was already running when dispose came", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.run(run());
		publisher.run(run({ spawns: 1 }));
		publisher.child(activity({ state: "running" }));
		publisher.child(activity({ activity: "bash test" }));
		publisher.jobsChanged();
		publisher.jobsChanged();
		const late = clock.held();
		assert.equal(late.length, 3, "a run change, an ask activity, and a jobs change wait");
		publisher.dispose();
		for (const timer of late) clock.take(timer)();
		assert.equal(clock.pending(), 0);
		assert.equal(eventsOf<RunEvent>(bus, "pi-subflow:run").length, 1);
		assert.equal(eventsOf<ChildEvent>(bus, "pi-subflow:child").length, 1);
		assert.equal(eventsOf<JobsChangedEvent>(bus, "pi-subflow:jobs-changed").length, 1);
	});

	it("keeps a listener from hearing a run that was folded before dispose", () => {
		const bus = fakeBus();
		const clock = fakeClock();
		let heard = 0;
		bus.on("pi-subflow:run", () => {
			heard++;
		});
		const publisher = createEventPublisher(bus, { sessionId: SESSION, ...clockOptions(clock) });
		publisher.run(run());
		publisher.run(run({ spawns: 1 }));
		publisher.dispose();
		clock.advance(100);
		clock.fireEarly();
		assert.equal(heard, 1);
	});
});

describe("the timers by default", () => {
	it("are unref'd, so a folded event never keeps the process alive", () => {
		const realSet = globalThis.setTimeout;
		const realClear = globalThis.clearTimeout;
		const made: NodeJS.Timeout[] = [];
		const cleared: NodeJS.Timeout[] = [];
		globalThis.setTimeout = ((callback: () => void, ms?: number) => {
			const timer = realSet(callback, ms);
			made.push(timer);
			return timer;
		}) as typeof globalThis.setTimeout;
		globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
			cleared.push(timer);
			realClear(timer);
		}) as typeof globalThis.clearTimeout;
		try {
			const publisher = createEventPublisher(fakeBus(), { sessionId: SESSION });
			publisher.jobsChanged();
			publisher.jobsChanged();
			assert.equal(made.length, 1, "one timer for the change that waits");
			assert.equal(made[0]?.hasRef(), false);
			publisher.dispose();
			assert.deepEqual(cleared, made, "dispose clears the timer it made");
		} finally {
			globalThis.setTimeout = realSet;
			globalThis.clearTimeout = realClear;
		}
	});
});
