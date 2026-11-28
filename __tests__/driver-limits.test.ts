import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import { breathe, type FakeAsk, NO_USAGE, START, startRun, stopEverything, until } from "./fixtures/driver-harness.ts";

after(stopEverything);

/** Four asks on four agents, started together. */
const wide = [
	'phase("fan");',
	'const a = agent("anna", "You are Anna.");',
	'const b = agent("bruno", "You are Bruno.");',
	'const c = agent("carla", "You are Carla.");',
	'const d = agent("dora", "You are Dora.");',
	'const answers = await Promise.all([a.ask("one"), b.ask("two"), c.ask("three"), d.ask("four")]);',
	"return answers;",
].join("\n");

/** Two asks on two agents, started together. */
const narrow = [
	'phase("small");',
	'const x = agent("xu", "You are Xu.");',
	'const y = agent("yuki", "You are Yuki.");',
	'const answers = await Promise.all([x.ask("x"), y.ask("y")]);',
	"return answers;",
].join("\n");

/** Three asks on one agent, one after another. */
const serial = [
	'phase("serial");',
	'const w = agent("worker", "You work.");',
	'await w.ask("one");',
	'await w.ask("two");',
	'return await w.ask("three");',
].join("\n");

/** One ask, which a test holds. */
const single = ['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("hold me");'].join("\n");

describe("concurrency", () => {
	it("retunes the concurrency of a running run in place: nothing is stopped and nothing runs again", async () => {
		const h = await startRun(wide, { maxConcurrency: 1 });
		h.runner.onAsk = () => undefined;
		const first = await h.runner.next();
		const statuses: string[] = [];
		h.driver.onChange((run) => statuses.push(run.status));
		await until(() => h.run.steps.length === 4, "the four asks to be recorded");
		assert.equal(h.runner.requests.length, 1, "one ask at a time");

		h.driver.setConcurrency(3);
		const more = await Promise.all([h.runner.next(), h.runner.next()]);
		assert.equal(h.runner.inFlight, 3, "the asks that waited are admitted at once when the limit rises");
		assert.equal(h.run.options.maxConcurrency, 3);
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["running", "running", "running", "queued"],
		);

		h.driver.setConcurrency(1);
		await breathe();
		assert.equal(h.runner.inFlight, 3, "a lower limit takes effect as slots are given back, never by ending an ask");
		first.say("one");
		more[0]?.say("two");
		await breathe();
		assert.equal(h.runner.requests.length, 3, "with one slot and one ask going on, nothing else is admitted");
		more[1]?.say("three");
		const last = await h.runner.next();
		assert.equal(last.request.instructions, "four");
		assert.equal(h.runner.inFlight, 1);
		last.say("four");
		assert.deepEqual(await h.done, { status: "completed", value: ["one", "two", "three", "four"] });
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.state]),
			[
				["one", "done"],
				["two", "done"],
				["three", "done"],
				["four", "done"],
			],
		);
		assert.deepEqual(
			statuses.filter((status) => status !== "running"),
			["completed"],
			"the run was never stopped or paused",
		);
		assert.equal(h.journal.entries.filter((entry) => entry.op === "ask").length, 4, "every ask ran once");
		assert.equal(h.run.spawns, 4);
		assert.throws(() => h.driver.setConcurrency(0), RangeError);
		assert.throws(() => h.driver.setConcurrency(11), RangeError);
		assert.throws(() => h.driver.setConcurrency(2.5), RangeError);
	});

	it("caps a run's concurrency at the session's maxConcurrentSubagentsPerSession", async () => {
		const h = await startRun(wide, { settings: { maxConcurrentSubagentsPerSession: 2 }, maxConcurrency: 8 });
		assert.equal(h.run.options.maxConcurrency, 2);
		assert.equal(h.session.slots.limit(), 2);
	});

	it("shares the slots of a session between runs: a waiting ask is admitted before the next ask of the run that has the most going on", async () => {
		const settings = { maxConcurrentSubagentsPerSession: 2 };
		const big = await startRun(wide, { settings });
		big.runner.onAsk = () => undefined;
		const running = await big.runner.started(2);
		await breathe();
		assert.equal(big.runner.requests.length, 2, "two asks of the wide run hold the two slots of the session");
		assert.equal(big.session.slots.inUse(), 2);

		const small = await startRun(narrow, { settings, session: big.session });
		small.runner.onAsk = () => undefined;
		await until(() => big.session.slots.pending() === 2, "the two asks of the small run to wait in the pool of the session");
		assert.equal(small.runner.requests.length, 0, "the small run waits for a slot of the session");
		assert.equal(big.session.slots.pending(), 2, "the small run waits in the session pool; the wide run waits in its own");

		const admittedSoFar = () => big.runner.requests.length + small.runner.requests.length;
		running[0]?.say("one");
		await until(() => admittedSoFar() === 3, "the slot given back to be taken");
		assert.equal(small.runner.requests.length, 1, "the slot given back goes to the run that had nothing going on");
		assert.equal(big.runner.requests.length, 2, "and not to the third ask of the wide run");
		const admitted = small.runner.asks[0];
		assert.ok(admitted);
		assert.equal(admitted.request.instructions, "x");
		assert.equal(big.session.slots.inUse(), 2);

		running[1]?.say("two");
		await until(() => admittedSoFar() === 4, "the second slot given back to be taken");
		const third = big.runner.asks[2];
		assert.ok(third);
		assert.equal(
			third.request.instructions,
			"three",
			"now the wide run has nothing going on and the small run one, so its waiting ask is next",
		);
		admitted.say("x");
		third.say("three");
		await until(() => admittedSoFar() === 6, "the last two asks to be admitted");
		const fourth = big.runner.asks[3];
		const yuki = small.runner.asks[1];
		assert.ok(fourth && yuki);
		assert.deepEqual([fourth.request.instructions, yuki.request.instructions], ["four", "y"]);
		assert.equal(big.runner.inFlight + small.runner.inFlight, 2, "never more than two asks of the session went on together");
		assert.equal(big.session.slots.inUse(), 2);
		fourth.say("four");
		yuki.say("y");
		assert.deepEqual(await big.done, { status: "completed", value: ["one", "two", "three", "four"] });
		assert.deepEqual(await small.done, { status: "completed", value: ["x", "y"] });
		assert.equal(big.session.slots.inUse(), 0, "every slot of the session is given back");
	});

	it("gives a slot back to a waiting ask of the narrow run before a waiter of a wider run that already holds its run slot", async () => {
		const settings = { maxConcurrentSubagentsPerSession: 4 };
		const tight = await startRun(wide, { settings, maxConcurrency: 2 });
		tight.runner.onAsk = () => undefined;
		const tightRunning = await tight.runner.started(2);
		await breathe();
		assert.equal(
			tight.runner.requests.length,
			2,
			"the narrow run is full at its own limit of two; two more wait in its own pool",
		);

		const loose = await startRun(wide, { settings, session: tight.session });
		loose.runner.onAsk = () => undefined;
		await loose.runner.started(2);
		await until(
			() => tight.session.slots.pending() === 2,
			"the last two asks of the wider run to wait in the pool of the session",
		);
		assert.equal(tight.session.slots.inUse(), 4, "the wider run holds the other two slots of the session");
		assert.equal(loose.runner.requests.length, 2);
		assert.equal(
			tight.session.slots.pending(),
			2,
			"and its last two asks wait in the pool of the session, their run slots in hand",
		);

		const admittedSoFar = () => tight.runner.requests.length + loose.runner.requests.length;
		tightRunning[0]?.say("one");
		await until(() => admittedSoFar() === 5, "the slot given back to be taken");
		assert.equal(tight.runner.requests.length, 3, "the slot goes to the waiting ask of the narrow run, which had fewer going on");
		assert.equal(
			loose.runner.requests.length,
			2,
			"and not to the third ask of the wider run, although it was waiting in the pool of the session",
		);

		await tight.driver.stop("user");
		await loose.driver.stop("user");
		assert.equal((await tight.done).status, "stopped");
		assert.equal((await loose.done).status, "stopped");
		assert.equal(tight.session.slots.inUse(), 0, "every slot of the session is given back");
	});
});

describe("the spawn caps and maxCost", () => {
	it("stops a run that reaches maxSpawnsPerRun, with stopReason budget and an error that names the cap and the setting", async () => {
		const h = await startRun(serial, { settings: { maxSpawnsPerRun: 2 } });
		assert.deepEqual(await h.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The run started 2 child asks, the most that subflow.maxSpawnsPerRun (2) allows. Raise the setting, or amend the run.",
			},
		});
		assert.deepEqual([h.run.status, h.run.stopReason, h.run.spawns], ["stopped", "budget", 2]);
		assert.deepEqual(h.runner.asked, ["one", "two"], "the third child is never started");
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["done", "done", "cancelled"],
		);
	});

	it("counts the spawn cap of the session across its runs, and a cap of zero disables it", async () => {
		const settings = { maxSpawnsPerSession: 3 };
		const first = await startRun(serial, { settings });
		assert.equal((await first.done).status, "completed");
		assert.equal(first.session.spawns.used, 3);

		const second = await startRun(serial, { settings, session: first.session });
		assert.deepEqual(await second.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The session started 3 child asks, the most that subflow.maxSpawnsPerSession (3) allows. Raise the setting to go on.",
			},
		});
		assert.deepEqual(second.runner.asked, []);
		assert.equal(second.run.spawns, 0);

		const unlimited = await startRun(serial, { settings: { maxSpawnsPerRun: 0, maxSpawnsPerSession: 0 } });
		assert.equal((await unlimited.done).status, "completed");
		assert.equal(unlimited.run.spawns, 3);
	});

	it("counts a child that starts again after a pause, as every child the run starts: the caps stop the run before it starts", async () => {
		for (const settings of [{ maxSpawnsPerRun: 2 }, { maxSpawnsPerSession: 2 }]) {
			const h = await startRun(single, { settings });
			h.runner.onAsk = () => undefined;
			await h.runner.started(1);
			assert.deepEqual([h.run.spawns, h.session.spawns.used], [1, 1], "the first child is one spawn");
			// A pause ends the child, and the resume starts another for the same ask: that is a child the run started.
			await h.driver.pause();
			const restarting = h.runner.next();
			await h.driver.resume();
			const again = await restarting;
			assert.match(again.request.instructions, /was paused\. Continue from where you left off\.$/);
			assert.deepEqual([h.run.spawns, h.session.spawns.used], [2, 2], "the child that started again is another spawn");
			await h.driver.pause();
			const onceMore = h.runner.next();
			await h.driver.resume();
			// The third child would break the cap of two: the run stops before that child starts.
			assert.deepEqual(await Promise.race([onceMore.then(() => "a third child"), h.done]), {
				status: "stopped",
				stopReason: "budget",
				error: {
					name: "BudgetExceeded",
					message:
						settings.maxSpawnsPerRun === 2
							? "The run started 2 child asks, the most that subflow.maxSpawnsPerRun (2) allows. Raise the setting, or amend the run."
							: "The session started 2 child asks, the most that subflow.maxSpawnsPerSession (2) allows. Raise the setting to go on.",
				},
			});
			assert.equal(h.runner.asks.length, 2, "no child was started over the cap");
			assert.deepEqual(
				h.run.steps.map((step) => step.state),
				["cancelled"],
			);
		}
	});

	it("stops a run whose cost reaches maxCost, as soon as the cost is reported", async () => {
		const h = await startRun(serial, { limits: { maxCost: 0.05 } });
		const spent = { ...NO_USAGE, input: 1000, output: 200, cost: 0.03, turns: 1 };
		h.runner.onAsk = (ask) => ask.say("done", spent);
		assert.deepEqual(await h.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message: "The run cost 0.0600 USD, the most that max_cost (0.05) allows. Raise the limit, or amend the run.",
			},
		});
		assert.deepEqual(
			h.runner.asked,
			["one", "two"],
			"the first ask is within the limit, the second takes the run past it, and no third starts",
		);
		assert.deepEqual([h.run.usage.cost, h.run.usage.input, h.run.usage.turns], [0.06, 2000, 2]);

		const mid = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("expensive");'].join("\n"),
			{
				limits: { maxCost: 0.05 },
			},
		);
		let held: FakeAsk | undefined;
		mid.runner.onAsk = (ask) => {
			held = ask;
		};
		await mid.runner.started(1);
		held?.usage({ cost: 0.03, turns: 1 });
		await breathe();
		assert.equal(mid.run.status, "running", "within the limit the ask goes on");
		held?.usage({ cost: 0.06, turns: 2 });
		assert.deepEqual(await mid.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message: "The run cost 0.0600 USD, the most that max_cost (0.05) allows. Raise the limit, or amend the run.",
			},
		});
		assert.equal(held?.isDone, true, "the child is ended through its signal");
		assert.deepEqual(
			mid.journal.entries.map((entry) => entry.op),
			["phase"],
		);
		assert.deepEqual(
			mid.settled.map((ask) => [ask.askId, ask.state, ask.usage.cost]),
			[[held?.request.askId, "cancelled", 0.06]],
		);
	});
});

describe("the timeoutMs of one ask", () => {
	/** One ask whose persona gives the whole ask ten seconds. */
	const timed = [
		'phase("work");',
		'const w = agent("worker", { system: "You work.", timeoutMs: 10_000 });',
		'return await w.ask("slow one");',
	].join("\n");

	it("bounds the whole ask, retries included: an ask that always fails transiently ends with the timeout error, not attempt after attempt", async () => {
		const h = await startRun(timed, { random: () => 0 });
		h.runner.onAsk = (ask) => {
			ask.fail("Transient", "HTTP 429 Too Many Requests");
		};
		await h.runner.started(1);
		assert.equal(h.runner.requests[0]?.timeoutMs, 10_000);
		// With the jitter of the test pinned to zero the back-off waits 1 s, then 2 s, then 4 s, then 8 s.
		await h.clock.advance(1_000);
		assert.equal(h.runner.asks.length, 2);
		assert.equal(h.runner.requests[1]?.timeoutMs, 9_000, "the second attempt gets what is left of the ask, not the limit again");
		await h.clock.advance(2_000);
		assert.equal(h.runner.asks.length, 3);
		assert.equal(h.runner.requests[2]?.timeoutMs, 7_000);
		await h.clock.advance(4_000);
		assert.equal(h.runner.asks.length, 4);
		assert.equal(h.runner.requests[3]?.timeoutMs, 3_000);
		await h.clock.advance(8_000);
		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "BudgetExceeded");
		assert.equal(outcome.error?.message, "The ask ran out of time: its limit is 10000 ms, retries included.");
		assert.equal(h.runner.asks.length, 4, "no attempt starts once the whole ask is out of time");
		assert.equal(h.clock.now() - START, 15_000, "the ask ended when its time ran out, not once per attempt");
		assert.deepEqual(
			h.run.steps.map((step) => [step.state, step.error]),
			[["failed", "The ask ran out of time: its limit is 10000 ms, retries included."]],
		);
	});

	it("leaves the time an ask is paused out of its limit, and hands the restart what is left", async () => {
		const h = await startRun(timed);
		h.runner.onAsk = () => undefined;
		const held = (await h.runner.started(1))[0];
		assert.ok(held);
		assert.equal(held.request.timeoutMs, 10_000);
		await h.clock.advance(4_000);
		await h.driver.pause();
		await h.clock.advance(60_000);
		const restarting = h.runner.next();
		await h.driver.resume();
		const again = await restarting;
		assert.equal(
			again.request.timeoutMs,
			6_000,
			"what is left after four seconds of work: the minute paused is no time of the ask",
		);
		assert.equal(h.run.status, "running", "a resume does not end the ask at once: the minute paused is not time it ran");
		again.say("made it");
		assert.deepEqual(await h.done, { status: "completed", value: "made it" });
	});

	it("carries what an ask ran before a stop into the run that resumes it: the replay continues the limit instead of a fresh window", async () => {
		const before = await startRun(timed);
		before.runner.onAsk = () => undefined;
		const held = (await before.runner.started(1))[0];
		assert.ok(held);
		await before.clock.advance(4_000);
		await before.driver.stop("user");
		assert.deepEqual(await before.done, { status: "stopped", stopReason: "user" });
		// The step of the ask keeps what it ran, and the record of the run persists it for the resume.
		const step = before.run.steps.find((candidate) => candidate.kind === "ask") as unknown as { activeMs?: number };
		assert.equal(step.activeMs, 4_000, "the record keeps the active time of the ask that was stopped");

		const resumed = await startRun(timed, { run: before.run, replay: true, random: () => 0 });
		resumed.runner.onAsk = (ask) => {
			ask.fail("Transient", "HTTP 429 Too Many Requests");
		};
		const first = (await resumed.runner.started(1))[0];
		assert.equal(first?.request.timeoutMs, 6_000, "the resumed ask gets what is left of the ten seconds, not the limit again");
		// With the jitter of the test pinned to zero the back-off waits 1 s, then 2 s, then 4 s: what
		// the ask ran before the stop counts with every wait, so the ask is out of time after the
		// third attempt, four seconds into the resumed run — not ten seconds after it.
		await resumed.clock.advance(1_000);
		assert.equal(resumed.runner.asks.length, 2);
		assert.equal(resumed.runner.requests[1]?.timeoutMs, 5_000);
		await resumed.clock.advance(2_000);
		assert.equal(resumed.runner.asks.length, 3);
		assert.equal(resumed.runner.requests[2]?.timeoutMs, 3_000);
		await resumed.clock.advance(4_000);
		const outcome = await resumed.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "BudgetExceeded");
		assert.equal(outcome.error?.message, "The ask ran out of time: its limit is 10000 ms, retries included.");
		assert.equal(resumed.runner.asks.length, 3, "no attempt starts once the whole ask is out of time");
	});
});

describe("the tool calls of an ask", () => {
	/** One ask whose persona gives the whole ask five tool calls. */
	const budgeted = [
		'phase("work");',
		'const w = agent("worker", { system: "You work.", maxToolCalls: 5 });',
		'return await w.ask("busy");',
	].join("\n");

	it("counts for the whole ask: one that starts again after a pause gets what the paused attempt left, not five more", async () => {
		const h = await startRun(budgeted);
		h.runner.onAsk = () => undefined;
		const held = (await h.runner.started(1))[0];
		assert.ok(held);
		assert.equal(held.request.toolCallsUsed, undefined, "the first attempt has used nothing");
		held.usage({ toolCalls: 3 });
		await h.driver.pause();
		const restarting = h.runner.next();
		await h.driver.resume();
		const again = await restarting;
		assert.equal(again.request.maxToolCalls, 5, "the limit stays the one of the ask");
		assert.equal(again.request.toolCallsUsed, 3, "what the paused attempt made counts: two calls are left, not five");
		assert.equal(h.run.steps[0]?.toolCalls, 3, "and the step does not start over at zero");
		again.usage({ toolCalls: 2 });
		assert.equal(
			h.run.steps[0]?.toolCalls,
			5,
			"the step shows the sum over the attempts, as each child counts its own calls from zero",
		);
		again.say("made it", NO_USAGE, 2);
		assert.deepEqual(await h.done, { status: "completed", value: "made it" });
		assert.equal(h.run.steps[0]?.toolCalls, 5);
		assert.equal(h.journal.entries.find((entry) => entry.op === "ask")?.meta?.toolCalls, 5, "which the journal keeps");
	});

	it("counts what an attempt that failed made: the retry gets what is left of the budget, not the whole of it", async () => {
		const h = await startRun(budgeted, { random: () => 0 });
		h.runner.onAsk = (ask) => {
			// The first attempt makes four calls before the provider fails it.
			if (h.runner.asks.length === 1) {
				ask.usage({ toolCalls: 4, turns: 1 });
				ask.fail("Transient", "HTTP 429 Too Many Requests", { ...NO_USAGE, turns: 1 }, 4);
			}
		};
		await h.runner.started(1);
		await until(() => h.run.steps[0]?.state === "waiting-provider", "the step to wait on the provider");
		assert.equal(h.run.steps[0]?.toolCalls, 4, "the calls of the failed attempt are spent, not zeroed");
		// With the jitter of the test pinned to zero the back-off waits 1 s.
		await h.clock.advance(1_000);
		const retry = h.runner.asks[1];
		assert.ok(retry);
		assert.deepEqual([retry.request.maxToolCalls, retry.request.toolCallsUsed], [5, 4], "one call is left to the retry");
		retry.usage({ toolCalls: 1 });
		assert.equal(h.run.steps[0]?.toolCalls, 5, "the step goes on from the sum");
		retry.say("made it", NO_USAGE, 1);
		assert.deepEqual(await h.done, { status: "completed", value: "made it" });
		assert.equal(h.journal.entries.find((entry) => entry.op === "ask")?.meta?.toolCalls, 5, "which the journal keeps");
	});

	it("keeps what a failed attempt made when the ask fails for good: the step and the journal say what it spent", async () => {
		const h = await startRun(budgeted);
		h.runner.onAsk = (ask) => {
			ask.fail("AgentFailed", "The subagent gave up.", NO_USAGE, 3);
		};
		assert.deepEqual(await h.done, {
			status: "errored",
			error: { name: "AgentFailed", message: "The subagent gave up.", location: "L3:C14" },
		});
		assert.equal(h.run.steps[0]?.toolCalls, 3, "the count of the outcome stands when nothing was reported while the ask went on");
		assert.equal(h.journal.entries.find((entry) => entry.op === "ask")?.meta?.toolCalls, 3);
	});

	it("carries what an ask spent before a stop into the run that resumes it, as it carries the time the ask ran", async () => {
		const before = await startRun(budgeted);
		before.runner.onAsk = () => undefined;
		const held = (await before.runner.started(1))[0];
		assert.ok(held);
		held.usage({ toolCalls: 3 });
		await before.driver.stop("user");
		assert.deepEqual(await before.done, { status: "stopped", stopReason: "user" });
		// The step of the ask keeps what it spent, and the record of the run persists it for the resume.
		assert.equal(before.run.steps[0]?.toolCalls, 3);

		const resumed = await startRun(budgeted, { run: before.run, replay: true });
		resumed.runner.onAsk = () => undefined;
		const first = (await resumed.runner.started(1))[0];
		assert.ok(first);
		assert.equal(first.request.toolCallsUsed, 3, "the resumed ask has two calls left, not five");
		assert.equal(resumed.run.steps[0]?.toolCalls, 3, "and its step goes on from that count");
		first.usage({ toolCalls: 2 });
		assert.equal(resumed.run.steps[0]?.toolCalls, 5);
		first.say("made it", NO_USAGE, 2);
		assert.deepEqual(await resumed.done, { status: "completed", value: "made it" });
		assert.equal(resumed.journal.entries.find((entry) => entry.op === "ask")?.meta?.toolCalls, 5);
	});
});

describe("a transient provider error", () => {
	/** One ask that always fails transiently, which the script catches. */
	const caught = [
		'phase("work");',
		'const w = agent("worker", "You work.");',
		"try {",
		'\tawait w.ask("flaky");',
		'\treturn "ran";',
		"} catch (error) {",
		'\treturn (error as { code?: string }).code ?? "none";',
		"}",
	].join("\n");

	/** One ask that always fails transiently, which ends the run. */
	const uncaught = ['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("flaky");'].join("\n");

	const fails = (ask: FakeAsk): void => {
		ask.fail("Transient", "HTTP 503 Service Unavailable");
	};

	it("is retried until the ask has made transientMaxAttempts attempts; then the ask fails with the error the script can catch, saying how many attempts it made", async () => {
		const h = await startRun(caught, { settings: { transientMaxAttempts: 3 } });
		h.runner.onAsk = fails;
		await h.runner.started(1);
		const failed =
			"HTTP 503 Service Unavailable The ask made 3 attempts, the most that subflow.transientMaxAttempts (3) allows. " +
			"Wait for the provider to recover and resume the run, or raise the setting.";
		// With the jitter of the test pinned to zero the back-off waits 1 s, then 2 s, then 4 s.
		await h.clock.advance(1_000);
		assert.equal(h.runner.asks.length, 2);
		await h.clock.advance(2_000);
		assert.equal(h.runner.asks.length, 3);
		const fourth = h.runner.next();
		await h.clock.advance(4_000);
		assert.deepEqual(await Promise.race([fourth, breathe().then(() => "no fourth attempt")]), "no fourth attempt");
		assert.deepEqual(await h.done, { status: "completed", value: "Transient" });
		assert.deepEqual(
			h.run.steps.map((step) => [step.state, step.error, (step.endedAt ?? 0) - (step.startedAt ?? 0)]),
			[["failed", failed, 3_000]],
			"the ask failed when its third attempt did: it did not wait for a fourth",
		);
		assert.equal(h.clock.pending, 0, "no back-off is left waiting");
		assert.deepEqual(
			h.journal.entries.map((entry) => [entry.op, entry.outcome.ok ? null : entry.outcome.code]),
			[
				["phase", null],
				["ask", "Transient"],
			],
			"the failure is a result the script was given",
		);
	});

	it("holds no slot of the run and none of the session while the ask waits to retry, so the halved limit falls on the asks that go on", async () => {
		const settings = { maxConcurrentSubagentsPerSession: 2, transientMaxAttempts: 3 };
		const a = await startRun(wide, { settings });
		a.runner.onAsk = (ask) => {
			ask.fail("Transient", "HTTP 429 Too Many Requests: rate limit exceeded");
		};
		await until(
			() => a.run.steps.length === 4 && a.run.steps.every((step) => step.state === "waiting-provider"),
			"the four asks to be started and to wait on the provider",
		);
		assert.equal(a.runner.asks.length, 4);
		assert.equal(a.session.slots.inUse(), 0, "an ask that waits to retry holds no slot of the session");
		assert.equal(a.session.slots.pending(), 0, "nor does it wait in the pool for one");
		assert.equal(a.session.slots.limit(), 1, "the slots of the session are halved while the provider is rate-limiting");

		const b = await startRun(narrow, { settings, session: a.session });
		b.runner.onAsk = () => undefined;
		await b.runner.started(1);
		// The first ask took the only slot as it started; the second takes its place in the pool a turn later,
		// so the test waits for that instead of racing it.
		await until(() => a.session.slots.pending() === 1, "the second ask of that run to wait for the slot");
		assert.equal(
			b.runner.requests.length,
			1,
			"the one slot the halved limit leaves goes to a run that is not waiting on the provider",
		);
		assert.equal(a.session.slots.inUse(), 1);
		assert.equal(a.session.slots.pending(), 1, "the second ask of that run waits for the slot");
		await Promise.all([a.driver.stop("user"), b.driver.stop("user")]);
		assert.equal((await a.done).status, "stopped");
		assert.equal((await b.done).status, "stopped");
		assert.equal(a.session.slots.inUse(), 0, "every slot is given back");
	});

	it("takes a slot again for the retry, and gives it back when the retry waits in its turn", async () => {
		const h = await startRun(uncaught, { settings: { maxConcurrentSubagentsPerSession: 1, transientMaxAttempts: 3 } });
		h.runner.onAsk = (ask) => {
			// The retry hangs, so that the test can see what it holds while it goes on.
			if (h.runner.asks.length !== 2) fails(ask);
		};
		await h.runner.started(1);
		assert.equal(h.session.slots.inUse(), 0, "the first attempt is over and the ask waits");
		const second = h.runner.next();
		await h.clock.advance(1_000);
		const retried = await second;
		assert.equal(h.session.slots.inUse(), 1, "the retry holds the slot while it goes on");
		assert.equal(h.run.steps[0]?.state, "running");
		fails(retried);
		await until(
			() => h.session.slots.inUse() === 0 && h.run.steps[0]?.state === "waiting-provider",
			"the retry to give its slot back as it waits",
		);
		const third = h.runner.next();
		await h.clock.advance(2_000);
		await third;
		const outcome = await h.done;
		assert.equal(outcome.status, "errored", "the ask failed on its third attempt, and the script did not catch it");
		assert.equal(outcome.error?.name, "Transient");
		assert.equal(h.session.slots.inUse(), 0, "and holds nothing");
	});

	it("counts every attempt against the spawn caps, as it counts the first child of an ask", async () => {
		const h = await startRun(uncaught, { settings: { maxSpawnsPerRun: 3, transientMaxAttempts: 8 } });
		h.runner.onAsk = fails;
		await h.runner.started(1);
		await h.clock.advance(1_000);
		await h.clock.advance(2_000);
		assert.equal(h.runner.asks.length, 3);
		assert.equal(h.run.spawns, 3, "each attempt is a child the run started");
		const fourth = h.runner.next();
		await h.clock.advance(4_000);
		assert.deepEqual(
			await Promise.race([fourth, breathe().then(() => "no fourth child")]),
			"no fourth child",
			"the cap stops the run before the fourth attempt starts",
		);
		assert.deepEqual(await h.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The run started 3 child asks, the most that subflow.maxSpawnsPerRun (3) allows. Raise the setting, or amend the run.",
			},
		});
		assert.deepEqual([h.run.spawns, h.session.spawns.used], [3, 3]);

		const other = await startRun(uncaught, { settings: { maxSpawnsPerSession: 4, transientMaxAttempts: 8 } });
		other.runner.onAsk = fails;
		await other.runner.started(1);
		await other.clock.advance(1_000);
		await other.clock.advance(2_000);
		await other.clock.advance(4_000);
		const fifth = other.runner.next();
		await other.clock.advance(8_000);
		assert.deepEqual(await Promise.race([fifth, breathe().then(() => "no fifth child")]), "no fifth child");
		assert.deepEqual(await other.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The session started 4 child asks, the most that subflow.maxSpawnsPerSession (4) allows. Raise the setting to go on.",
			},
		});
	});
});

describe("a timeout no timer can keep", () => {
	const MAX = 2 ** 31 - 1;

	it("ends the run at once, before anything starts, with an error that names the limit", async () => {
		const h = await startRun(serial, { limits: { timeoutMs: 2 ** 31 } });
		assert.deepEqual(await Promise.race([h.done, breathe().then(() => "still running")]), {
			status: "errored",
			error: {
				name: "InvalidLimit",
				message:
					`The timeout of the run is 2147483648 ms: the most a limit can be is ${MAX} ms (about 24.8 days), since no timer ` +
					"can wait longer. Lower the limit, or leave it out for no limit at all.",
			},
		});
		assert.deepEqual(h.runner.asked, [], "no child is started");
		assert.equal(h.clock.pending, 0, "and no timer was armed: a longer one would have fired after one millisecond");
		assert.deepEqual([h.run.status, h.run.error?.name, h.journal.entries.length], ["errored", "InvalidLimit", 0]);
	});

	it("takes a limit of 2147483647 ms, and one far below it", async () => {
		for (const timeoutMs of [MAX, 86_400_000]) {
			const h = await startRun(serial, { limits: { timeoutMs } });
			assert.deepEqual(await h.done, { status: "completed", value: "done: three" }, String(timeoutMs));
			assert.equal(h.clock.pending, 0, "the timer of the run is gone once the run is over");
		}
	});

	it("fails an ask with an error the script can catch when its persona gives it a longer timeout, and starts no child for it", async () => {
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("worker", { system: "You work.", timeoutMs: 3000000000 });',
				"try {",
				'\tawait w.ask("too long");',
				'\treturn "ran";',
				"} catch (error) {",
				'\treturn (error as { code?: string }).code ?? "none";',
				"}",
			].join("\n"),
		);
		assert.deepEqual(await h.done, { status: "completed", value: "InvalidLimit" });
		assert.deepEqual(h.runner.asked, [], "no child is started for an ask whose limit no timer can keep");
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["failed"],
		);
		assert.match(
			h.run.steps[0]?.error ?? "",
			new RegExp(
				`^The timeout of the ask at L\\d+C\\d+ is 3000000000 ms: the most a limit can be is ${MAX} ms \\(about 24\\.8 days\\), ` +
					"since no timer can wait longer\\. Lower the limit, or leave it out for no limit at all\\.$",
			),
		);
	});

	it("takes a limit of 2147483647 ms in a persona, where the limits of an ask are read, and hands it to the child as it is", async () => {
		const h = await startRun(
			[
				'const w = agent("worker", { system: "You work.", timeoutMs: 2147483647 });',
				'phase("work");',
				'return await w.ask("within");',
			].join("\n"),
		);
		assert.deepEqual(await h.done, { status: "completed", value: "done: within" });
		assert.deepEqual(
			h.runner.requests.map((request) => [request.maxToolCalls, request.timeoutMs]),
			[[undefined, MAX]],
			"the whole of the limit is what the first attempt gets",
		);
		assert.equal(h.clock.pending, 0, "nothing is left waiting when the run has settled");
	});
});

describe("a stop during the provider back-off", () => {
	it("ends the run at once, without waiting out the back-off on the clock, and leaves no timer behind", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("flaky");'].join("\n"),
			{ random: () => 0 },
		);
		h.runner.onAsk = (ask) => {
			ask.fail("Transient", "HTTP 429 Too Many Requests: rate limit exceeded");
		};
		const first = (await h.runner.started(1))[0];
		await until(() => h.run.steps[0]?.state === "waiting-provider", "the step to wait on the provider");
		assert.equal(
			h.run.steps[0]?.retryAt,
			START + 1_000,
			"with the jitter of the test pinned to zero the back-off waits one second",
		);
		// The clock stands still while the stop is asked for: the wait must end through the signal of the ask, never through the timer.
		await h.driver.stop("user");
		assert.deepEqual(await h.done, { status: "stopped", stopReason: "user" });
		assert.equal(h.clock.now(), START, "the run ended before any time passed, let alone the whole back-off");
		assert.equal(h.runner.asks.length, 1, "no attempt starts again: the clock never reached the retry");
		assert.equal(first?.isDone, true, "the child of the ask was ended through its signal");
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase"],
			"a transient failure that was being waited out leaves no journal line, so a resume runs the ask again",
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.state, step.retryAt]),
			[["cancelled", undefined]],
		);
		assert.equal(h.clock.pending, 0, "the run leaves no timer behind");
		assert.equal(h.session.slots.inUse(), 0, "the slot of the session is given back");
	});
});
