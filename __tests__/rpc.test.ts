import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import {
	CAPABILITIES,
	type ChildActivity,
	type CostReport,
	createEventPublisher,
	EVENT_CHANNELS,
	type ReadyEvent,
	type RunEvent,
	runSummaryOf,
	type StatusSnapshot,
	type UsageEvent,
	type WaitingEvent,
} from "../integration/events.ts";
import {
	type CoreResult,
	createRpcServer,
	RPC_CHANNELS,
	type RpcReply,
	type RpcRequest,
	type RunDetails,
	type SubflowCore,
	type TranscriptView,
} from "../integration/rpc.ts";
import { sumUsage } from "../integration/usage.ts";
import type { ArtifactRecord, RunRecord, UsageTotals } from "../types.ts";

const SESSION = "session-1";
const OTHER_SESSION = "session-2";
const RUN = "wf-0123456789ab";
const OTHER_RUN = "wf-bbbbbbbbbbbb";
const SPAWNED_RUN = "wf-cccccccccccc";
const AUTO_APPROVE_ENV = "PI_SUBFLOW_AUTO_APPROVE";

const USAGE: UsageTotals = { input: 120, output: 30, cacheRead: 800, cacheWrite: 64, cost: 0.012, turns: 3 };

const NOTHING: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

type ControlMethod = Exclude<RpcRequest["method"], "ping" | "status" | "cost">;

const CONTROL_METHODS: ControlMethod[] = ["update", "steer", "stop", "pause", "resume", "discard"];

/** Every control method with params that a core accepts. */
const VALID: Record<ControlMethod, Record<string, unknown>> = {
	spawn: { kind: "script", script: 'phase("A")' },
	update: { runId: RUN, path: "/work/proj/plan.workflow.ts", settings: { max_concurrency: 4 } },
	steer: { runId: RUN, agent: "reviewer", message: "Look at the tests", mode: "steer" },
	stop: { runId: RUN },
	pause: { runId: RUN, agent: "reviewer" },
	resume: { runId: RUN },
	discard: { runId: RUN },
};

/** Params that no core should ever see. */
const INVALID: Record<ControlMethod, unknown[]> = {
	spawn: [undefined, {}, { kind: "workflow" }, { kind: 7 }, { kind: ["script"] }, [], "script"],
	update: [
		{},
		{ runId: "" },
		{ runId: RUN, script: 7 },
		{ runId: RUN, path: 7 },
		{ runId: RUN, settings: [] },
		{ runId: RUN, settings: "4" },
	],
	steer: [
		{ runId: RUN },
		{ runId: RUN, message: "" },
		{ runId: RUN, message: 7 },
		{ runId: RUN, message: "m", mode: "shout" },
		{ runId: RUN, message: "m", agent: 7 },
		{ runId: RUN, message: "m", askId: 7 },
	],
	stop: [{ runId: RUN, askId: 7 }],
	pause: [{}, { runId: RUN, agent: 7 }, { runId: RUN, askId: 7 }],
	resume: [{}, { runId: RUN, agent: 7 }, { runId: RUN, message: 7 }],
	discard: [undefined, {}, { runId: "" }, { runId: 7 }],
};

/** What the data of a control method is for the fake core. */
const DATA: Record<ControlMethod, unknown> = {
	spawn: { runId: SPAWNED_RUN, status: "running" },
	update: { runId: RUN, status: "superseded" },
	steer: { state: "delivered" },
	stop: { runId: RUN, status: "stopped" },
	pause: { runId: RUN, status: "paused" },
	resume: { runId: RUN, status: "running" },
	discard: { runId: RUN, status: "stopped", stopReason: "discard" },
};

/** The event bus of a test: a few lines that record what is emitted and hand it to the listeners. */
interface FakeBus extends EventBus {
	emitted: { channel: string; data: unknown }[];
	/** How many listeners a channel has, which is what a subscription left behind shows. */
	listeners(channel: string): number;
}

function fakeBus(): FakeBus {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const bus: FakeBus = {
		emitted: [],
		listeners: (channel) => listeners.get(channel)?.size ?? 0,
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
		/** Runs every timer that is due, and those a run arms anew. */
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
	};
}

/** A promise a test settles when it chooses. */
function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve: (value: T) => resolve(value) };
}

/** A run record with an ask in flight, a queued ask, a command that ran, and an artifact. */
function record(overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id: RUN,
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
		spawns: 2,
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
		steps: [
			{
				id: 1,
				kind: "ask",
				phase: "Review",
				site: "L4C7",
				agent: "reviewer",
				label: "Review the tests",
				state: "running",
				startedAt: 1_000,
				activity: "bash npm test",
				touched: "read",
				usage: USAGE,
			},
			{ id: 2, kind: "ask", phase: "Review", site: "L5C7", agent: "writer", label: "Fix the tests", state: "queued" },
			{
				id: 3,
				kind: "run",
				phase: "Report",
				site: "L9C3",
				label: "cmd npm test",
				state: "done",
				startedAt: 1_100,
				endedAt: 1_200,
			},
		],
		agents: [
			{
				key: "n-reviewer-2d70999a",
				name: "reviewer",
				asks: 1,
				state: "running",
				activity: "bash npm test",
				sessionFile: "sessions/reviewer.jsonl",
			},
			{ key: "n-writer-11111111", name: "writer", model: "anthropic/claude-sonnet-4-5", asks: 0, state: "idle" },
		],
		logs: [],
		reports: [],
		artifacts: [
			{
				id: "summary",
				kind: "markdown",
				title: "Summary",
				version: 1,
				path: "artifacts/summary.md",
				primary: true,
				items: [{ finding: "two tests are flaky" }],
			} satisfies ArtifactRecord,
		],
		holes: [
			{
				id: "hole#0797e565",
				site: "L12C7",
				name: "fix",
				typeName: "string",
				prompt: "How should it be fixed?",
				line: 12,
				column: 7,
				bindings: [{ name: "count", type: "number" }],
				status: "waiting",
				reaches: 1,
			},
			{
				id: "hole#18caabd8",
				site: "L12C8",
				name: "done",
				typeName: "string",
				prompt: "Already filled",
				line: 12,
				column: 8,
				bindings: [],
				status: "filled",
				reaches: 1,
				filledAt: 1_200,
			},
		],
		questions: [
			{ id: "q-000000000001", askId: "ask-1", agent: "reviewer", question: "Which tests?", evidence: "", askedAt: 1_050 },
			{
				id: "q-000000000002",
				askId: "ask-1",
				agent: "reviewer",
				question: "Why?",
				evidence: "",
				askedAt: 1_060,
				answeredAt: 1_070,
				answer: "Because",
			},
		],
		usage: { ...USAGE },
		notified: [],
		...overrides,
	};
}

const COST: CostReport = {
	version: 1,
	sessionId: SESSION,
	parent: { input: 1_000, output: 200, cacheRead: 9_000, cacheWrite: 500, cost: 0.2, turns: 7 },
	children: [
		{
			runId: RUN,
			askId: "ask-0",
			label: "Plan the review",
			agent: "reviewer",
			phase: "Plan",
			model: "anthropic/claude-sonnet-4-5",
			provider: "anthropic",
			usage: USAGE,
			sessionFile: "sessions/reviewer.jsonl",
			state: "done",
			billed: true,
		},
		{
			runId: RUN,
			askId: "ask-x",
			label: "Plan the review",
			agent: "reviewer",
			phase: "Plan",
			usage: NOTHING,
			state: "replayed",
			billed: false,
		},
	],
	childTotal: { ...USAGE },
	total: { input: 1_120, output: 230, cacheRead: 9_800, cacheWrite: 564, cost: 0.212, turns: 10 },
	unresolvedAsyncChildren: 1,
};

/** A core that answers what a test sets and records what it is asked. */
function fakeCore(overrides: Partial<SubflowCore> = {}) {
	const records = new Map<string, RunRecord>([
		[RUN, record()],
		[OTHER_RUN, record({ id: OTHER_RUN, name: "The run of another session", sessionId: OTHER_SESSION })],
	]);
	// maxConcurrentAsks is 4: the provider back-off halved the configured limit.
	const snapshot: StatusSnapshot = {
		version: 1,
		sessionId: SESSION,
		runs: [runSummaryOf(record())],
		limits: {
			maxConcurrentAsks: 4,
			activeAsks: 3,
			maxActiveRuns: 8,
			activeRuns: 1,
			maxSpawnsPerRun: 128,
			maxSpawnsPerSession: 512,
			usedSpawns: 12,
			remainingSpawns: 500,
		},
		fleet: {
			version: 1,
			entries: [
				{
					key: "n-reviewer-2d70999a",
					agent: "reviewer",
					model: "anthropic/claude-sonnet-4-5",
					goal: "Review the tests",
					startedAt: 1_000,
					tokens: { input: 100, output: 20, total: 120 },
				},
			],
			totalActive: 1,
			omitted: 0,
		},
		asyncSnapshot: { version: 1, runs: [{ id: RUN, kind: "workflow", state: "running" }] },
	};
	/** What each control method was called with, in order. */
	const asked: { method: string; params: unknown }[] = [];
	const confirmations: { method: string; params: unknown }[] = [];
	const approved = { value: true };
	const answers: Record<ControlMethod, CoreResult<unknown> | Error> = {
		spawn: { ok: true, data: DATA.spawn },
		update: { ok: true, data: DATA.update },
		steer: { ok: true, data: DATA.steer },
		stop: { ok: true, data: DATA.stop },
		pause: { ok: true, data: DATA.pause },
		resume: { ok: true, data: DATA.resume },
		discard: { ok: true, data: DATA.discard },
	};
	const transcripts: { runId: string; agent: string | undefined; lines: number }[] = [];

	const control =
		<T>(method: ControlMethod) =>
		async (params: unknown): Promise<CoreResult<T>> => {
			asked.push({ method, params });
			const answer = answers[method];
			if (answer instanceof Error) throw answer;
			return structuredClone(answer) as CoreResult<T>;
		};

	const core: SubflowCore = {
		sessionId: SESSION,
		capabilities: CAPABILITIES,
		status: () => snapshot,
		cost: () => COST,
		run: (runId) => records.get(runId),
		runs: () => [...records.values()].filter((owned) => owned.sessionId === SESSION),
		fleet: () => snapshot.fleet,
		limits: () => snapshot.limits,
		spawn: control("spawn"),
		update: control("update"),
		steer: control("steer"),
		stop: control("stop"),
		pause: control("pause"),
		resume: control("resume"),
		discard: control("discard"),
		confirm: async (request) => {
			confirmations.push(request);
			return approved.value;
		},
		onChange: () => () => {},
		onChild: () => () => {},
		onUsage: () => () => {},
		transcript: (runId, agent, lines) => {
			transcripts.push({ runId, agent, lines });
			return [
				{ role: "assistant", text: "→ bash npm test" },
				{ role: "toolResult", text: "3 tests failed" },
			];
		},
		...overrides,
	};
	return { core, records, snapshot, asked, confirmations, approved, answers, transcripts };
}

let counter = 0;

/** Sends a request as a consumer does and answers with the one reply that comes for it. */
function ask(bus: FakeBus, method: RpcRequest["method"], params?: unknown, requestId = `r-${++counter}`): Promise<RpcReply> {
	return new Promise((resolve, reject) => {
		const watchdog = setTimeout(() => {
			off();
			reject(new Error(`No reply came for the request ${requestId}.`));
		}, 5_000);
		const off = bus.on(RPC_CHANNELS.replyFor(requestId), (data) => {
			clearTimeout(watchdog);
			off();
			resolve(data as RpcReply);
		});
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId, method, params });
	});
}

/** Lets every reply that a request already made arrive. */
async function settle(): Promise<void> {
	await nextTurn();
	await nextTurn();
}

/** The replies that came on any reply channel, in order. */
function repliesOf(bus: FakeBus): RpcReply[] {
	return bus.emitted
		.filter((entry) => entry.channel.startsWith("pi-subflow:rpc:v1:reply:"))
		.map((entry) => entry.data as RpcReply);
}

/** The data of a reply that succeeded. */
function dataOf(reply: RpcReply): unknown {
	assert.equal(reply.success, true, JSON.stringify(reply));
	return reply.success ? reply.data : undefined;
}

/** The error of a reply that failed. */
function failureOf(reply: RpcReply): { code: string; message: string } {
	assert.equal(reply.success, false, JSON.stringify(reply));
	return reply.success ? { code: "unreachable", message: "unreachable" } : reply.error;
}

/** Sets the variable that approves a new run for the length of `body`. */
async function withAutoApproveVariable(value: string | undefined, body: () => Promise<void>): Promise<void> {
	const before = process.env[AUTO_APPROVE_ENV];
	if (value === undefined) delete process.env[AUTO_APPROVE_ENV];
	else process.env[AUTO_APPROVE_ENV] = value;
	try {
		await body();
	} finally {
		if (before === undefined) delete process.env[AUTO_APPROVE_ENV];
		else process.env[AUTO_APPROVE_ENV] = before;
	}
}

describe("RPC_CHANNELS", () => {
	it("names the RPC channels, with one reply channel per request", () => {
		assert.equal(RPC_CHANNELS.ready, "pi-subflow:rpc:v1:ready");
		assert.equal(RPC_CHANNELS.request, "pi-subflow:rpc:v1:request");
		assert.equal(RPC_CHANNELS.replyFor("r-1"), "pi-subflow:rpc:v1:reply:r-1");
		assert.notEqual(RPC_CHANNELS.replyFor("r-1"), RPC_CHANNELS.replyFor("r-2"));
	});
});

describe("the server", () => {
	it("announces on the ready channel that it listens, with the version, the session, and the capabilities", () => {
		const bus = fakeBus();
		createRpcServer(fakeCore().core, bus);
		assert.deepEqual(bus.emitted, [
			{ channel: "pi-subflow:rpc:v1:ready", data: { version: 1, sessionId: SESSION, capabilities: CAPABILITIES } },
		]);
	});

	it("listens before it announces, so a consumer that asks as soon as it hears is answered", async () => {
		const bus = fakeBus();
		let reply: Promise<RpcReply> | undefined;
		bus.on(RPC_CHANNELS.ready, () => {
			reply = ask(bus, "ping", undefined, "r-on-ready");
		});
		createRpcServer(fakeCore().core, bus);
		assert.ok(reply, "the request went out while the announcement was being handled");
		assert.deepEqual(await reply, {
			version: 1,
			requestId: "r-on-ready",
			success: true,
			data: { version: 1, sessionId: SESSION, capabilities: CAPABILITIES },
		});
	});

	it("does not announce at its creation when told not to, listens all the same, and announces when told, with the session the core has then", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		// A session that is not known yet, as when the server is made before the engine adopts the session.
		let session = "";
		Object.defineProperty(core.core, "sessionId", { get: () => session, enumerable: true });
		const server = createRpcServer(core.core, bus, { announce: false });
		assert.equal(bus.emitted.length, 0, `nothing is announced at the creation: ${JSON.stringify(bus.emitted)}`);
		assert.equal(bus.listeners(RPC_CHANNELS.request), 1, "the server listens all the same");
		assert.deepEqual(dataOf(await ask(bus, "ping", undefined, "r-early")), {
			version: 1,
			sessionId: "",
			capabilities: CAPABILITIES,
		});

		session = SESSION;
		server.announce();
		assert.deepEqual(
			bus.emitted.filter((entry) => entry.channel === RPC_CHANNELS.ready),
			[{ channel: RPC_CHANNELS.ready, data: { version: 1, sessionId: SESSION, capabilities: CAPABILITIES } }],
		);
		assert.equal(
			bus.emitted.filter((entry) => entry.channel.startsWith("pi-subflow:rpc:v1:reply:")).length,
			1,
			"the announcement is no reply",
		);

		server.dispose();
		server.announce();
		assert.equal(
			bus.emitted.filter((entry) => entry.channel === RPC_CHANNELS.ready).length,
			1,
			"nothing is announced once disposed",
		);
	});

	it("announces the capabilities of the core, as a copy", () => {
		const bus = fakeBus();
		const capabilities = structuredClone(CAPABILITIES);
		capabilities.events.waiting = false;
		const core = fakeCore({ capabilities });
		createRpcServer(core.core, bus);
		const announcement = bus.emitted[0]?.data as ReadyEvent;
		assert.equal(announcement.capabilities.events.waiting, false);
		assert.notEqual(announcement.capabilities, core.core.capabilities);
	});

	it("stops listening when it is disposed, and emits nothing after", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		const server = createRpcServer(core.core, bus);
		await ask(bus, "ping");
		assert.equal(bus.listeners(RPC_CHANNELS.request), 1, "the server is the one listener");
		server.dispose();
		server.dispose();
		assert.equal(bus.listeners(RPC_CHANNELS.request), 0, "disposing takes the server's listener off the bus");
		bus.on(RPC_CHANNELS.request, () => {});
		const before = repliesOf(bus).length;
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-late", method: "stop", params: VALID.stop });
		await settle();
		assert.equal(repliesOf(bus).length, before);
		assert.deepEqual(core.asked, [], "nothing reaches the core any more");
		assert.equal(bus.listeners(RPC_CHANNELS.request), 1, "the server left no listener behind on the bus");
	});

	it("sends no reply to a request still running when it is disposed", async () => {
		const bus = fakeBus();
		const approval = deferred<boolean>();
		let askedUser = 0;
		const core = fakeCore({
			confirm: () => {
				askedUser++;
				return approval.promise;
			},
		});
		const server = createRpcServer(core.core, bus);
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-slow", method: "spawn", params: VALID.spawn });
		await settle();
		assert.equal(askedUser, 1, "the user is being asked");
		const before = repliesOf(bus).length;
		server.dispose();
		approval.resolve(true);
		await settle();
		assert.equal(repliesOf(bus).length, before, "no reply after dispose");
		assert.deepEqual(core.asked, [], "a disposed server starts nothing");
	});
});

describe("ping", () => {
	it("answers the version, the session, and the capabilities", async () => {
		const bus = fakeBus();
		createRpcServer(fakeCore().core, bus);
		assert.deepEqual(await ask(bus, "ping", undefined, "r-ping"), {
			version: 1,
			requestId: "r-ping",
			success: true,
			data: { version: 1, sessionId: SESSION, capabilities: CAPABILITIES },
		});
	});

	it("leaves params alone", async () => {
		const bus = fakeBus();
		createRpcServer(fakeCore().core, bus);
		const withParams = await ask(bus, "ping", { anything: "goes" });
		const without = await ask(bus, "ping", undefined, "r-2");
		assert.deepEqual(dataOf(withParams), dataOf(without));
	});
});

describe("status", () => {
	it("answers the snapshot of the core when no run is named", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		for (const params of [undefined, null, {}, { other: "field" }]) {
			const reply = await ask(bus, "status", params);
			assert.deepEqual(dataOf(reply), core.snapshot, JSON.stringify(params) ?? "undefined");
			assert.notEqual(dataOf(reply), core.snapshot, "a copy: a consumer cannot change what the core holds");
		}
	});

	it("reports the halved maxConcurrentAsks of a provider back-off as the core holds it", async () => {
		const bus = fakeBus();
		createRpcServer(fakeCore().core, bus);
		const reply = await ask(bus, "status", undefined, "r-halved");
		assert.deepEqual(reply, {
			version: 1,
			requestId: "r-halved",
			success: true,
			data: {
				version: 1,
				sessionId: SESSION,
				runs: [runSummaryOf(record())],
				limits: {
					maxConcurrentAsks: 4,
					activeAsks: 3,
					maxActiveRuns: 8,
					activeRuns: 1,
					maxSpawnsPerRun: 128,
					maxSpawnsPerSession: 512,
					usedSpawns: 12,
					remainingSpawns: 500,
				},
				fleet: {
					version: 1,
					entries: [
						{
							key: "n-reviewer-2d70999a",
							agent: "reviewer",
							model: "anthropic/claude-sonnet-4-5",
							goal: "Review the tests",
							startedAt: 1_000,
							tokens: { input: 100, output: 20, total: 120 },
						},
					],
					totalActive: 1,
					omitted: 0,
				},
				asyncSnapshot: { version: 1, runs: [{ id: RUN, kind: "workflow", state: "running" }] },
			},
		});
	});

	it("follows the limits of the core as they change", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		assert.equal((dataOf(await ask(bus, "status")) as StatusSnapshot).limits.maxConcurrentAsks, 4);
		core.snapshot.limits = { ...core.snapshot.limits, maxConcurrentAsks: 8, activeAsks: 2 };
		const afterBackOff = (dataOf(await ask(bus, "status")) as StatusSnapshot).limits;
		assert.equal(afterBackOff.maxConcurrentAsks, 8, "the back-off is over");
		core.snapshot.limits = { ...core.snapshot.limits, maxSpawnsPerSession: 0, remainingSpawns: null };
		assert.deepEqual(
			(dataOf(await ask(bus, "status")) as StatusSnapshot).limits.remainingSpawns,
			null,
			"a spawn limit of 0 is unlimited",
		);
	});

	it("answers a detailed run from its record, and never the snapshot", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		let snapshots = 0;
		createRpcServer(
			{
				...core.core,
				status: () => {
					snapshots++;
					return core.snapshot;
				},
			},
			bus,
		);
		const held = core.records.get(RUN);
		assert.ok(held);
		const reply = await ask(bus, "status", { runId: RUN }, "r-details");
		assert.deepEqual(reply, {
			version: 1,
			requestId: "r-details",
			success: true,
			data: {
				version: 1,
				runId: RUN,
				details: {
					status: "running",
					phases: held.phases,
					phaseStates: held.phaseStates,
					steps: [
						{ ...held.steps[0], tokens: { input: 120, output: 30, total: 150 } },
						{ ...held.steps[1], tokens: { input: 0, output: 0, total: 0 } },
						{ ...held.steps[2], tokens: { input: 0, output: 0, total: 0 } },
					],
					agents: held.agents,
					usage: USAGE,
					spawns: 2,
					waiting: { questions: [held.questions[0]], holes: [held.holes[0]] },
					artifacts: held.artifacts,
				},
			} satisfies RunDetails,
		});
		assert.equal(snapshots, 0, "a targeted status asks the core for the record only");
		assert.deepEqual(core.asked, []);
	});

	it("names the stop reason and the error of a run that settled", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		const error = { name: "BudgetExceeded", message: "The run spent more than its budget.", location: "L7C3" };
		core.records.set(RUN, record({ status: "errored", stopReason: "budget", error, holes: [], questions: [] }));
		createRpcServer(core.core, bus);
		const details = (dataOf(await ask(bus, "status", { runId: RUN })) as RunDetails).details;
		assert.equal(details.status, "errored");
		assert.equal(details.stopReason, "budget");
		assert.deepEqual(details.error, error);
		assert.deepEqual(details.waiting, { questions: [], holes: [] });
	});

	it("shares nothing with the record the core holds, and nothing between two replies", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		const first = dataOf(await ask(bus, "status", { runId: RUN })) as RunDetails;
		const second = dataOf(await ask(bus, "status", { runId: RUN })) as RunDetails;
		assert.deepEqual(first, second);
		assert.notEqual(first.details.steps, second.details.steps);
		const held = core.records.get(RUN);
		assert.ok(held);
		const step = held.steps[0];
		const agent = held.agents[0];
		assert.ok(step && agent);
		step.label = "changed";
		agent.name = "changed";
		held.artifacts[0]?.items.push({ late: true });
		held.usage.input = 9999;
		assert.equal(first.details.steps[0]?.label, "Review the tests");
		assert.equal(first.details.agents[0]?.name, "reviewer");
		assert.equal(first.details.artifacts[0]?.items.length, 1);
		assert.equal(first.details.usage.input, 120);
	});

	it("refuses the run of another session, and asks the core for nothing else", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		assert.deepEqual(failureOf(await ask(bus, "status", { runId: OTHER_RUN })), {
			code: "NOT_OWNED",
			message: `The run ${OTHER_RUN} belongs to another session.`,
		});
		assert.deepEqual(core.asked, []);
		assert.deepEqual(core.confirmations, []);
	});

	it("answers UNKNOWN_RUN for a run nobody knows", async () => {
		const bus = fakeBus();
		createRpcServer(fakeCore().core, bus);
		assert.deepEqual(failureOf(await ask(bus, "status", { runId: "wf-000000000000" })), {
			code: "UNKNOWN_RUN",
			message: "This session knows no run wf-000000000000.",
		});
	});

	it("answers INVALID_PARAMS for params that name no run well", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		const bad: unknown[] = [
			{ runId: "" },
			{ runId: 7 },
			{ runId: null },
			{ view: "transcript" },
			{ runId: RUN, view: "chart" },
			[],
			"wf-1",
		];
		for (const params of bad) {
			assert.equal(failureOf(await ask(bus, "status", params)).code, "INVALID_PARAMS", JSON.stringify(params));
		}
		assert.deepEqual(core.asked, []);
	});

	it("answers the transcript of one subagent: the last lines of its session", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		const reply = await ask(bus, "status", { runId: RUN, view: "transcript", agent: "n-reviewer-2d70999a", lines: 50 });
		assert.deepEqual(dataOf(reply), {
			version: 1,
			runId: RUN,
			agent: "n-reviewer-2d70999a",
			lines: [
				{ role: "assistant", text: "→ bash npm test" },
				{ role: "toolResult", text: "3 tests failed" },
			],
		} satisfies TranscriptView);
		assert.deepEqual(core.transcripts, [{ runId: RUN, agent: "n-reviewer-2d70999a", lines: 50 }]);
		const unnamed = dataOf(await ask(bus, "status", { runId: RUN, view: "transcript" })) as TranscriptView;
		assert.equal("agent" in unnamed, false);
		assert.deepEqual(core.transcripts.at(-1), { runId: RUN, agent: undefined, lines: 20 }, "20 lines when none is asked for");
	});

	it("answers UNSUPPORTED for a transcript when the core serves none", async () => {
		const bus = fakeBus();
		const { transcript, ...bare } = fakeCore().core;
		assert.ok(transcript, "the fake serves one, so leaving it out is the core that serves none");
		createRpcServer(bare, bus);
		const failure = failureOf(await ask(bus, "status", { runId: RUN, view: "transcript" }));
		assert.equal(failure.code, "UNSUPPORTED");
	});

	it("answers INVALID_PARAMS for a transcript asked for badly, and NOT_OWNED for that of another session", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		const bad: unknown[] = [
			{ runId: RUN, view: "transcript", agent: 7 },
			{ runId: RUN, view: "transcript", lines: 0 },
			{ runId: RUN, view: "transcript", lines: 2.5 },
			{ runId: RUN, view: "transcript", lines: "20" },
		];
		for (const params of bad) {
			assert.equal(failureOf(await ask(bus, "status", params)).code, "INVALID_PARAMS", JSON.stringify(params));
		}
		assert.equal(failureOf(await ask(bus, "status", { runId: OTHER_RUN, view: "transcript" })).code, "NOT_OWNED");
		assert.deepEqual(core.transcripts, []);
	});
});

describe("cost", () => {
	it("answers the accounting of the session as the core holds it, as a copy", async () => {
		const bus = fakeBus();
		createRpcServer(fakeCore().core, bus);
		const data = dataOf(await ask(bus, "cost", { ignored: true }));
		assert.deepEqual(data, COST);
		assert.notEqual(data, COST);
		const children = (data as CostReport).children;
		const first = children[0];
		assert.ok(first);
		first.label = "changed";
		assert.equal(COST.children[0]?.label, "Plan the review");
	});
});

describe("the read-only methods", () => {
	it("never ask the user, and hand nothing to a control method", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		await ask(bus, "ping");
		await ask(bus, "status");
		await ask(bus, "status", { runId: RUN });
		await ask(bus, "status", { runId: RUN, view: "transcript" });
		await ask(bus, "cost");
		assert.deepEqual(core.confirmations, []);
		assert.deepEqual(core.asked, []);
	});

	it("are answered again from scratch when the same request comes again", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		const live: StatusSnapshot = { ...core.snapshot, runs: [] };
		let snapshots = 0;
		createRpcServer(
			{
				...core.core,
				status: () => {
					snapshots++;
					return live;
				},
			},
			bus,
		);
		assert.deepEqual(dataOf(await ask(bus, "status", undefined, "r-same")), live);
		snapshots = 0;
		assert.deepEqual(dataOf(await ask(bus, "status", undefined, "r-same")), live);
		assert.equal(snapshots, 1, "a snapshot is never a remembered reply");
	});
});

describe("spawn", () => {
	it("asks the user through the core, then starts the run", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		const reply = await ask(bus, "spawn", VALID.spawn, "r-spawn");
		assert.deepEqual(reply, {
			version: 1,
			requestId: "r-spawn",
			success: true,
			data: { runId: SPAWNED_RUN, status: "running" },
		});
		assert.deepEqual(core.asked, [{ method: "spawn", params: VALID.spawn }]);
		assert.deepEqual(core.confirmations, [{ method: "spawn", params: VALID.spawn }]);
	});

	it("starts nothing when the user does not approve, and says so", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		core.approved.value = false;
		createRpcServer(core.core, bus);
		assert.deepEqual(failureOf(await ask(bus, "spawn", VALID.spawn)), {
			code: "DECLINED",
			message: "The user did not approve the spawn.",
		});
		assert.deepEqual(core.asked, []);
	});

	it("asks no one when autoApprove applies: the setting or PI_SUBFLOW_AUTO_APPROVE=1", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		let setting = false;
		createRpcServer(core.core, bus, { autoApprove: () => setting });
		await withAutoApproveVariable(undefined, async () => {
			assert.equal((await ask(bus, "spawn", VALID.spawn, "r-asked")).success, true);
			assert.equal(core.confirmations.length, 1, "the user is asked: neither the setting nor the variable is on");
			setting = true;
			assert.equal((await ask(bus, "spawn", VALID.spawn, "r-setting")).success, true);
			assert.equal(core.confirmations.length, 1, "the setting alone asks no one");
			setting = false;
		});
		await withAutoApproveVariable("1", async () => {
			assert.equal((await ask(bus, "spawn", VALID.spawn, "r-variable")).success, true);
			assert.equal(core.confirmations.length, 1, "the variable alone asks no one");
		});
		await withAutoApproveVariable("true", async () => {
			assert.equal((await ask(bus, "spawn", VALID.spawn, "r-variable-true")).success, true);
			assert.equal(core.confirmations.length, 2, "nothing but 1 turns the variable on");
		});
		assert.deepEqual(
			core.asked.map((entry) => entry.method),
			["spawn", "spawn", "spawn", "spawn"],
		);
		assert.deepEqual(
			core.confirmations.map((confirmation) => confirmation.params),
			[VALID.spawn, VALID.spawn],
			"each request that had no approval was asked for once",
		);
	});

	it("gives the core the params as they came, with what it does not know, but as a copy", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		const approval = deferred<boolean>();
		const server = createRpcServer(
			{
				...core.core,
				confirm: (request) => {
					core.confirmations.push(request);
					return approval.promise;
				},
			},
			bus,
			{ autoApprove: () => false },
		);
		const params = { kind: "delegate", tasks: [{ task: "Review the tests" }], extra: "kept" };
		const reply = ask(bus, "spawn", params, "r-copy");
		await settle();
		const confirmation = core.confirmations[0];
		assert.ok(confirmation);
		assert.deepEqual(confirmation, { method: "spawn", params });
		assert.notEqual(confirmation.params, params);
		params.tasks.push({ task: "changed after the request went out" });
		(confirmation.params as { tasks: unknown[] }).tasks.push({ task: "changed inside the core" });
		assert.equal(params.tasks.length, 2);
		approval.resolve(true);
		assert.deepEqual((await reply).success, true);
		const given = core.asked[0];
		assert.ok(given);
		assert.equal(
			(given.params as { tasks: unknown[] }).tasks.length,
			2,
			"what the consumer changed later is not what the core got",
		);
		assert.equal((given.params as { extra: string }).extra, "kept");
		server.dispose();
	});

	it("answers INVALID_PARAMS for params that start nothing, and asks no one", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		for (const params of INVALID.spawn) {
			assert.equal(failureOf(await ask(bus, "spawn", params)).code, "INVALID_PARAMS", JSON.stringify(params));
		}
		const cannotCopy = { kind: "script", script: "phase('A')", run: () => "a function is no JSON" };
		assert.match(failureOf(await ask(bus, "spawn", cannotCopy)).message, /cannot be copied/);
		assert.deepEqual(core.confirmations, []);
		assert.deepEqual(core.asked, []);
	});

	it("keeps the code of a refusal of the core", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		core.answers.spawn = { ok: false, code: "script_unchanged", message: "The script is the one the predecessor ran." };
		createRpcServer(core.core, bus);
		assert.deepEqual(failureOf(await ask(bus, "spawn", VALID.spawn)), {
			code: "script_unchanged",
			message: "The script is the one the predecessor ran.",
		});
		assert.equal(core.confirmations.length, 1, "the user was asked first");
	});

	it("is answered once for a requestId: a repeat while it runs joins it and gets the same reply", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		const started = deferred<void>();
		let runs = 0;
		createRpcServer(
			{
				...core.core,
				spawn: async () => {
					runs++;
					await started.promise;
					return { ok: true, data: { runId: SPAWNED_RUN, status: "running" } };
				},
			},
			bus,
		);
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-once", method: "spawn", params: VALID.spawn });
		await settle();
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-once", method: "spawn", params: VALID.spawn });
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-once", method: "spawn", params: VALID.spawn });
		await settle();
		assert.equal(runs, 1, "the run is started once");
		assert.equal(core.confirmations.length, 1, "and the user is asked once");
		started.resolve();
		await settle();
		const expected = { version: 1, requestId: "r-once", success: true, data: { runId: SPAWNED_RUN, status: "running" } };
		assert.deepEqual(
			repliesOf(bus),
			[expected, expected, expected],
			"each request gets the reply, on the channel of its requestId",
		);
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-once", method: "spawn", params: VALID.spawn });
		await settle();
		assert.equal(repliesOf(bus).length, 4, "a retry after the reply was lost gets the same reply");
		assert.equal(runs, 1, "and the run it asks about is the one created for that request");
		assert.equal(core.confirmations.length, 1);
	});

	it("keeps the same reply object from being handed to two consumers", async () => {
		const bus = fakeBus();
		createRpcServer(fakeCore().core, bus);
		await ask(bus, "spawn", VALID.spawn, "r-own");
		const first = repliesOf(bus)[0];
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-own", method: "spawn", params: VALID.spawn });
		await settle();
		const second = repliesOf(bus)[1];
		assert.ok(first && second);
		assert.deepEqual(first, second, "a retry gets the reply that was lost");
		assert.notEqual(first, second, "but not the same object, which a consumer may have changed");
	});

	it("runs again when a retry comes after another failure", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		core.answers.spawn = { ok: false, code: "max_active_runs", message: "Eight runs are active already." };
		createRpcServer(core.core, bus);
		assert.equal(failureOf(await ask(bus, "spawn", VALID.spawn, "r-again")).code, "max_active_runs");
		core.answers.spawn = { ok: true, data: DATA.spawn };
		assert.equal((await ask(bus, "spawn", VALID.spawn, "r-again")).success, true, "the refusal is not kept");
		assert.equal(core.asked.length, 2);
		assert.equal(core.confirmations.length, 2);
	});

	it("stays declined for a requestId, without asking the user again", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		core.approved.value = false;
		createRpcServer(core.core, bus);
		assert.equal(failureOf(await ask(bus, "spawn", VALID.spawn, "r-no")).code, "DECLINED");
		core.approved.value = true;
		assert.equal(failureOf(await ask(bus, "spawn", VALID.spawn, "r-no")).code, "DECLINED");
		assert.equal(core.confirmations.length, 1);
		assert.deepEqual(core.asked, []);
	});

	it("answers INTERNAL when the core throws, with its message and no stack", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		core.answers.spawn = new Error("The sandbox could not start.");
		createRpcServer(core.core, bus);
		const reply = await ask(bus, "spawn", VALID.spawn);
		assert.deepEqual(failureOf(reply), { code: "INTERNAL", message: "The sandbox could not start." });
		assert.deepEqual(Object.keys(reply), ["version", "requestId", "success", "error"]);
		assert.deepEqual(Object.keys(reply.success ? {} : reply.error), ["code", "message"]);
		assert.equal(core.confirmations.length, 1, "the user was asked before the core threw");
	});
});

describe("remembered replies", () => {
	it("keep the reply a consumer may have changed out of what a retry is answered from", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		const first = await ask(bus, "stop", VALID.stop, "r-keep");
		assert.deepEqual(first, { version: 1, requestId: "r-keep", success: true, data: DATA.stop });
		if (first.success) (first.data as { status: string }).status = "changed by the consumer";
		assert.deepEqual(
			dataOf(await ask(bus, "stop", VALID.stop, "r-keep")),
			DATA.stop,
			"the retry reads what the core answered, not what the consumer left behind",
		);
		assert.equal(core.asked.length, 1, "still answered once for the requestId");
	});

	it("give way, the oldest first, once a thousand are kept", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		for (let at = 0; at < 1_001; at++) {
			assert.equal((await ask(bus, "stop", VALID.stop, `r-many-${at}`)).success, true, `the request ${at}`);
		}
		assert.equal(core.asked.length, 1_001);
		await ask(bus, "stop", VALID.stop, "r-many-1000");
		await ask(bus, "stop", VALID.stop, "r-many-999");
		assert.equal(core.asked.length, 1_001, "the latest thousand are remembered");
		await ask(bus, "stop", VALID.stop, "r-many-0");
		assert.equal(core.asked.length, 1_002, "the oldest gave way, so it runs again when it comes again");
	});
});

describe("update", () => {
	it("refuses the run of another session before it asks the user or the core", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		const params = { ...VALID.update, runId: OTHER_RUN };
		assert.equal(failureOf(await ask(bus, "update", params)).code, "NOT_OWNED");
		assert.deepEqual(core.confirmations, []);
		assert.deepEqual(core.asked, []);
	});

	it("asks the user through the core, then amends the run", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		assert.deepEqual(await ask(bus, "update", VALID.update, "r-update"), {
			version: 1,
			requestId: "r-update",
			success: true,
			data: { runId: RUN, status: "superseded" },
		});
		assert.deepEqual(core.confirmations, [{ method: "update", params: VALID.update }]);
		assert.deepEqual(core.asked, [{ method: "update", params: VALID.update }]);
	});

	it("starts nothing when the user does not approve", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		core.approved.value = false;
		createRpcServer(core.core, bus);
		assert.deepEqual(failureOf(await ask(bus, "update", VALID.update)), {
			code: "DECLINED",
			message: "The user did not approve the update.",
		});
		assert.deepEqual(core.asked, []);
	});

	it("answers the refusal a confirm hands back instead of a decline, and starts nothing", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(
			{
				...core.core,
				confirm: async () => ({
					code: "invalid_params",
					message: "max_concurrency is a whole number of at least 1; 0 was given.",
				}),
			},
			bus,
		);
		assert.deepEqual(failureOf(await ask(bus, "update", VALID.update)), {
			code: "invalid_params",
			message: "max_concurrency is a whole number of at least 1; 0 was given.",
		});
		assert.deepEqual(core.asked, []);
	});

	it("asks no one when autoApprove applies", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus, { autoApprove: () => true });
		assert.equal((await ask(bus, "update", VALID.update)).success, true);
		assert.deepEqual(core.confirmations, []);
		assert.deepEqual(core.asked, [{ method: "update", params: VALID.update }]);
	});
});

for (const method of CONTROL_METHODS) {
	describe(method, () => {
		it("passes the params to the core and answers its data", async () => {
			const bus = fakeBus();
			const core = fakeCore();
			createRpcServer(core.core, bus);
			assert.deepEqual(await ask(bus, method, VALID[method], `r-${method}`), {
				version: 1,
				requestId: `r-${method}`,
				success: true,
				data: DATA[method],
			});
			assert.deepEqual(core.asked, [{ method, params: VALID[method] }]);
		});

		it("refuses the run of another session, and the core is never asked", async () => {
			const bus = fakeBus();
			const core = fakeCore();
			createRpcServer(core.core, bus);
			const params = { ...VALID[method], runId: OTHER_RUN };
			assert.deepEqual(failureOf(await ask(bus, method, params)), {
				code: "NOT_OWNED",
				message: `The run ${OTHER_RUN} belongs to another session.`,
			});
			assert.deepEqual(core.asked, []);
		});

		it("answers UNKNOWN_RUN for a run nobody knows, and the core is never asked", async () => {
			const bus = fakeBus();
			const core = fakeCore();
			createRpcServer(core.core, bus);
			assert.equal(failureOf(await ask(bus, method, { ...VALID[method], runId: "wf-000000000000" })).code, "UNKNOWN_RUN");
			assert.deepEqual(core.asked, []);
		});

		it("answers INVALID_PARAMS for params it cannot pass on, and the core is never asked", async () => {
			const bus = fakeBus();
			const core = fakeCore();
			createRpcServer(core.core, bus);
			for (const params of INVALID[method]) {
				assert.equal(failureOf(await ask(bus, method, params)).code, "INVALID_PARAMS", JSON.stringify(params));
			}
			assert.deepEqual(core.asked, []);
		});

		it("keeps the code of a refusal of the core", async () => {
			const bus = fakeBus();
			const core = fakeCore();
			core.answers[method] = { ok: false, code: "RunNotRunning", message: "The run settled already." };
			createRpcServer(core.core, bus);
			assert.deepEqual(failureOf(await ask(bus, method, VALID[method])), {
				code: "RunNotRunning",
				message: "The run settled already.",
			});
		});

		it("answers INTERNAL when the core throws, with its message and no stack", async () => {
			const bus = fakeBus();
			const core = fakeCore();
			core.answers[method] = new Error("The driver is gone.");
			createRpcServer(core.core, bus);
			const reply = await ask(bus, method, VALID[method]);
			assert.deepEqual(failureOf(reply), { code: "INTERNAL", message: "The driver is gone." });
			assert.equal("stack" in (reply.success ? {} : reply.error), false);
		});

		it("answers INTERNAL when the core answers something that is not a result", async () => {
			const bus = fakeBus();
			const core = fakeCore();
			const broken: Record<string, unknown> = { ...core.core };
			broken[method] = async () => ({ ok: true });
			createRpcServer(broken as unknown as SubflowCore, bus);
			assert.match(failureOf(await ask(bus, method, VALID[method])).message, /not a result/);
		});

		it("is answered once for a requestId", async () => {
			const bus = fakeBus();
			const core = fakeCore();
			const gate = deferred<void>();
			let calls = 0;
			const slow: Record<string, unknown> = { ...core.core };
			slow[method] = async () => {
				calls++;
				await gate.promise;
				return { ok: true, data: DATA[method] };
			};
			createRpcServer(slow as unknown as SubflowCore, bus);
			bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-once", method, params: VALID[method] });
			bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-once", method, params: VALID[method] });
			await settle();
			gate.resolve();
			await settle();
			assert.equal(calls, 1);
			assert.equal(repliesOf(bus).length, 2);
			assert.deepEqual(repliesOf(bus)[0], repliesOf(bus)[1]);
			const first = repliesOf(bus)[0];
			const second = repliesOf(bus)[1];
			assert.ok(first && second);
			assert.notEqual(first, second, "a request that joins one still running holds a reply of its own");
			assert.notEqual(dataOf(first), dataOf(second), "so what one consumer changes in its reply, the other never sees");
		});
	});
}

describe("discard", () => {
	it("stays answered for a requestId: a retry of a discard that came through gets the same reply, and the core is not asked again", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		const first = await ask(bus, "discard", VALID.discard, "r-discard");
		assert.equal(first.success, true, JSON.stringify(first));
		// A second discard of the same run would be refused, since nothing is left to discard: the retry is not one.
		core.answers.discard = {
			ok: false,
			code: "INVALID_PARAMS",
			message: `Run ${RUN} is stopped already; there is nothing to discard.`,
		};
		bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-discard", method: "discard", params: VALID.discard });
		await settle();
		assert.deepEqual(repliesOf(bus).at(-1), first);
		assert.deepEqual(core.asked, [{ method: "discard", params: VALID.discard }]);
	});

	it("is answered UNSUPPORTED by a core that cannot discard, and nothing else of the core is asked", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		const { discard: _none, ...without } = core.core;
		createRpcServer(without as unknown as SubflowCore, bus);
		assert.deepEqual(failureOf(await ask(bus, "discard", VALID.discard)), {
			code: "UNSUPPORTED",
			message: "This core cannot discard a run.",
		});
		assert.deepEqual(core.asked, []);
		assert.deepEqual(core.confirmations, []);
	});
});

describe("steer, stop, pause, resume, and discard", () => {
	it("never ask the user", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		for (const method of ["steer", "stop", "pause", "resume", "discard"] as const) {
			assert.equal((await ask(bus, method, VALID[method])).success, true, method);
		}
		assert.deepEqual(core.confirmations, []);
	});
});

describe("a bad version", () => {
	it("is answered with UNSUPPORTED_VERSION and nothing runs", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		for (const version of [2, 0, -1, "1", null, {}, undefined]) {
			bus.emit(RPC_CHANNELS.request, { version, requestId: "r-version", method: "spawn", params: VALID.spawn });
			await settle();
			const reply = repliesOf(bus).at(-1);
			assert.ok(reply);
			assert.deepEqual(failureOf(reply).code, "UNSUPPORTED_VERSION");
			assert.equal(reply.version, 1, "the reply says the version the surface speaks");
			assert.equal(reply.requestId, "r-version");
		}
		assert.deepEqual(core.confirmations, []);
		assert.deepEqual(core.asked, []);
	});

	it("is refused before a remembered reply is looked at", async () => {
		const bus = fakeBus();
		createRpcServer(fakeCore().core, bus);
		assert.equal((await ask(bus, "stop", VALID.stop, "r-remembered")).success, true);
		bus.emit(RPC_CHANNELS.request, { version: 2, requestId: "r-remembered", method: "stop", params: VALID.stop });
		await settle();
		assert.equal(failureOf(repliesOf(bus).at(-1) as RpcReply).code, "UNSUPPORTED_VERSION");
	});
});

describe("an unknown method", () => {
	it("is answered with UNKNOWN_METHOD and nothing runs", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		createRpcServer(core.core, bus);
		for (const method of ["nope", "", "Status", "transcript", 7, null, undefined, {}]) {
			bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "r-method", method, params: VALID.stop });
			await settle();
			const reply = repliesOf(bus).at(-1);
			assert.ok(reply);
			assert.equal(failureOf(reply).code, "UNKNOWN_METHOD", JSON.stringify(method));
		}
		assert.deepEqual(core.asked, []);
		assert.deepEqual(core.confirmations, []);
	});
});

describe("what arrives on the request channel", () => {
	it("is never thrown back into the bus, whatever it is", async () => {
		const bus = fakeBus();
		const core = fakeCore({
			run: () => {
				throw new Error("The record store is gone.");
			},
			cost: () => {
				throw "a bare string";
			},
		});
		createRpcServer(core.core, bus);
		const malformed: unknown[] = [
			null,
			undefined,
			42,
			"status",
			[],
			{},
			{ requestId: 7 },
			{ requestId: {} },
			{ version: 1 },
			{ version: 1, method: "status" },
		];
		for (const data of malformed) {
			assert.doesNotThrow(() => bus.emit(RPC_CHANNELS.request, data), JSON.stringify(data));
		}
		// What names a request is answered, even when it names nothing else.
		assert.doesNotThrow(() => bus.emit(RPC_CHANNELS.request, { requestId: "r-no-method", version: 1 }));
		await settle();
		assert.deepEqual(repliesOf(bus), [
			{
				version: 1,
				requestId: "r-no-method",
				success: false,
				error: { code: "UNKNOWN_METHOD", message: "There is no method undefined." },
			},
		]);
		assert.equal(
			bus.emitted.filter((entry) => entry.channel !== RPC_CHANNELS.request).length,
			2,
			"the announcement and that one reply: a request without a requestId has no channel to answer on",
		);
	});

	it("is answered with a code when a read method throws, with the message and no stack", async () => {
		const bus = fakeBus();
		const core = fakeCore({
			run: () => {
				throw new Error("The record store is gone.");
			},
			cost: () => {
				throw "a bare string";
			},
			status: () => {
				const error = new TypeError("The snapshot could not be built.");
				error.stack = `${error.name}: ${error.name}\n    at nowhere`;
				throw error;
			},
		});
		createRpcServer(core.core, bus);
		assert.deepEqual(failureOf(await ask(bus, "status", { runId: RUN })), {
			code: "INTERNAL",
			message: "The record store is gone.",
		});
		assert.deepEqual(failureOf(await ask(bus, "stop", VALID.stop)), { code: "INTERNAL", message: "The record store is gone." });
		assert.deepEqual(failureOf(await ask(bus, "cost")), { code: "INTERNAL", message: "a bare string" });
		const snapshot = failureOf(await ask(bus, "status"));
		assert.deepEqual(Object.keys(snapshot), ["code", "message"]);
		assert.doesNotMatch(snapshot.message, /\n\s*at /);
		assert.equal(core.asked.length, 0, "a method that names a run does not reach the core when the record cannot be read");
	});

	it("goes to its own reply channel, whoever else is asking at the same time", async () => {
		const bus = fakeBus();
		const core = fakeCore();
		const approval = deferred<boolean>();
		createRpcServer({ ...core.core, confirm: () => approval.promise }, bus);
		const spawn = ask(bus, "spawn", VALID.spawn, "r-spawn");
		const stop = await ask(bus, "stop", VALID.stop, "r-stop");
		assert.deepEqual(stop, { version: 1, requestId: "r-stop", success: true, data: DATA.stop });
		approval.resolve(true);
		assert.deepEqual(await spawn, { version: 1, requestId: "r-spawn", success: true, data: DATA.spawn });
		assert.deepEqual(
			bus.emitted.filter((entry) => entry.channel.startsWith("pi-subflow:rpc:v1:reply:")).map((entry) => entry.channel),
			["pi-subflow:rpc:v1:reply:r-stop", "pi-subflow:rpc:v1:reply:r-spawn"],
		);
	});
});

/** One run as the consumer sees it, from the snapshot and from the events alike. */
interface Row {
	name: string;
	status: string;
	phase: string;
	usage: UsageTotals;
	spawns: number;
}

const SETTLED: ReadonlySet<string> = new Set(["completed", "errored", "stopped", "superseded"]);

/**
 * A consumer of the surface, as an extension would write one: it reads `status` and `cost` once
 * after `ready` and then follows the events.
 */
function fakeConsumer(bus: FakeBus) {
	const runs = new Map<string, Row>();
	/** The latest usage event of each ask: the usage of an event is what the ask used so far. */
	const asks = new Map<string, UsageEvent>();
	const waiting = new Map<string, WaitingEvent>();
	const view = { ready: 0, invalidations: 0, cost: undefined as UsageTotals | undefined };
	let reading: Promise<void> = Promise.resolve();
	const forget = [
		bus.on(EVENT_CHANNELS.ready, () => {
			view.ready++;
			// A reload replaces what was there: nothing of the runtime before is merged in.
			runs.clear();
			asks.clear();
			waiting.clear();
			reading = Promise.all([
				ask(bus, "status", undefined, `read-${view.ready}`),
				ask(bus, "cost", undefined, `cost-${view.ready}`),
			]).then(([status, cost]) => {
				assert.ok(status.success && cost.success, "the snapshots are read once after ready");
				for (const summary of (dataOf(status) as StatusSnapshot).runs) {
					runs.set(summary.runId, {
						name: summary.name,
						status: summary.status,
						phase: summary.phase,
						usage: summary.usage,
						spawns: summary.spawns,
					});
				}
				view.cost = (dataOf(cost) as CostReport).total;
			});
		}),
		bus.on(EVENT_CHANNELS.run, (data) => {
			const event = data as RunEvent;
			const row = runs.get(event.runId);
			runs.set(event.runId, {
				name: row?.name ?? event.name,
				status: event.status,
				phase: event.phase,
				usage: event.usage,
				spawns: event.spawns,
			});
			if (SETTLED.has(event.status)) waiting.delete(event.runId);
		}),
		bus.on(EVENT_CHANNELS.waiting, (data) => {
			const event = data as WaitingEvent;
			waiting.set(event.runId, event);
		}),
		bus.on(EVENT_CHANNELS.usage, (data) => {
			const event = data as UsageEvent;
			asks.set(event.askId, event);
		}),
		bus.on(EVENT_CHANNELS.jobsChanged, () => {
			view.invalidations++;
		}),
	];
	return {
		view,
		runs,
		asks,
		waiting,
		/** What the asks were billed for so far: an ask that was replayed or cached adds nothing. */
		spent: (): UsageTotals => sumUsage([...asks.values()].filter((ask) => ask.billed).map((ask) => ask.usage)),
		settle: (): Promise<void> => reading,
		forget,
	};
}

describe("a consumer that keeps a view", () => {
	it("reads status and cost once after ready and follows the events", async () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const core = fakeCore();
		const server = createRpcServer(core.core, bus);
		const publisher = createEventPublisher(bus, { sessionId: SESSION, now: clock.now, timers: clock.timers });
		const consumer = fakeConsumer(bus);

		publisher.ready();
		await consumer.settle();
		assert.equal(consumer.view.ready, 1);
		assert.deepEqual(consumer.view.cost, COST.total);
		assert.deepEqual(
			[...consumer.runs.values()],
			[{ name: "PR review", status: "running", phase: "Review", usage: USAGE, spawns: 2 }],
			"the view starts from the snapshot",
		);

		// The driver goes on: an ask starts, works, and finishes, and the run reports its changes.
		const usageOf = (state: UsageEvent["state"], turns: number, billed = true): UsageEvent => ({
			version: 1,
			sessionId: SESSION,
			runId: RUN,
			askId: "ask-9",
			agentKey: "n-writer-11111111",
			agent: "writer",
			phase: "Review",
			model: "anthropic/claude-sonnet-4-5",
			usage: {
				input: 40 * turns,
				output: 10 * turns,
				cacheRead: 300 * turns,
				cacheWrite: 16 * turns,
				cost: 0.004 * turns,
				turns,
			},
			state,
			billed,
			at: clock.now(),
		});
		const childOf = (state: UsageEvent["state"], activity?: string): ChildActivity => {
			const { runId, askId, agentKey, agent, phase, model, usage } = usageOf(state, 0);
			return { runId, askId, agentKey, agent, phase, model, usage, state, ...(activity === undefined ? {} : { activity }) };
		};
		publisher.child({ ...childOf("queued"), usage: NOTHING });
		publisher.child({ ...childOf("running", "read package.json"), usage: NOTHING });
		publisher.usage(usageOf("running", 1));
		clock.advance(100);
		clock.fire();
		publisher.usage(usageOf("running", 2));
		publisher.child(childOf("done"));
		publisher.usage(usageOf("done", 3));
		assert.deepEqual(
			consumer.spent(),
			usageOf("done", 3).usage,
			"the latest usage of an ask is what it used, not the sum of its turns",
		);
		publisher.usage({ ...usageOf("cached", 0, false), askId: "ask-10" });
		assert.deepEqual(consumer.spent(), usageOf("done", 3).usage, "a cached ask adds nothing");

		const held = core.records.get(RUN);
		assert.ok(held);
		const secondPhase = held.phaseStates[1];
		const thirdPhase = held.phaseStates[2];
		assert.ok(secondPhase && thirdPhase);
		held.spawns = 4;
		held.usage = { ...USAGE, input: 240, turns: 6 };
		const pending = {
			id: "q-000000000009",
			askId: "ask-9",
			agent: "writer",
			question: "Which file?",
			evidence: "",
			askedAt: 1_500,
		};
		held.questions = [...held.questions, pending];
		publisher.jobsChanged();
		publisher.jobsChanged();
		publisher.run(held);
		secondPhase.state = "done";
		thirdPhase.state = "active";
		publisher.run(held);
		held.spawns = 5;
		publisher.run(held);
		assert.deepEqual(
			[...consumer.runs.values()],
			[{ name: "PR review", status: "running", phase: "Review", usage: held.usage, spawns: 4 }],
			"the changes inside the window have not gone out yet",
		);
		assert.equal(consumer.view.invalidations, 1);
		clock.advance(100);
		clock.fire();
		assert.deepEqual(
			[...consumer.runs.values()],
			[{ name: "PR review", status: "running", phase: "Report", usage: held.usage, spawns: 5 }],
			"one event carries the latest of the folded changes",
		);
		clock.advance(150);
		clock.fire();
		assert.equal(consumer.view.invalidations, 2, "three changes cost two hints");

		const unanswered = record().questions[0];
		const hole = record().holes[0];
		assert.ok(unanswered && hole);
		assert.deepEqual(
			[...consumer.waiting.values()],
			[{ version: 1, sessionId: SESSION, runId: RUN, questions: [unanswered, pending], holes: [hole] }],
			"one event carries the whole waiting set",
		);

		held.status = "completed";
		held.endedAt = "2026-11-24T00:10:00.000Z";
		publisher.run(held);
		assert.deepEqual(
			[...consumer.runs.values()],
			[{ name: "PR review", status: "completed", phase: "Report", usage: held.usage, spawns: 5 }],
			"the settle goes out at once",
		);
		assert.equal(consumer.waiting.size, 0, "a settled run waits on nobody");
		assert.deepEqual(consumer.spent(), usageOf("done", 3).usage);

		// A reload: the consumer replaces its view with what the new runtime reports.
		publisher.ready();
		await consumer.settle();
		assert.equal(consumer.view.ready, 2);
		assert.deepEqual(
			[...consumer.runs.values()],
			[{ name: "PR review", status: "running", phase: "Review", usage: USAGE, spawns: 2 }],
			"the snapshot replaces the view rather than being merged into a stale one",
		);
		assert.deepEqual(consumer.spent(), NOTHING);
		for (const off of consumer.forget) off();
		publisher.dispose();
		server.dispose();
	});

	it("agrees with the snapshot on what a run is called, where it stands, and what it used", async () => {
		const bus = fakeBus();
		const clock = fakeClock();
		const core = fakeCore();
		const server = createRpcServer(core.core, bus);
		const publisher = createEventPublisher(bus, { sessionId: SESSION, now: clock.now, timers: clock.timers });
		const heard: RunEvent[] = [];
		bus.on(EVENT_CHANNELS.run, (data) => heard.push(data as RunEvent));
		const summary = (dataOf(await ask(bus, "status")) as StatusSnapshot).runs[0];
		assert.ok(summary);
		publisher.run(core.records.get(RUN) as RunRecord);
		const event = heard[0];
		assert.ok(event);
		assert.equal(event.source, summary.source);
		assert.equal(event.phase, summary.phase);
		assert.equal(event.status, summary.status);
		assert.deepEqual(event.usage, summary.usage);
		assert.equal(event.spawns, summary.spawns);
		assert.equal(event.runId, summary.runId);
		assert.equal(event.name, summary.name);
		publisher.dispose();
		server.dispose();
	});
});
