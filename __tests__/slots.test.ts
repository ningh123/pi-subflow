import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createAdaptiveLimit, createBackoff, createSlots } from "../runtime/slots.ts";

/** Lets every promise that is settled by now run its handlers, without a timer. */
async function drained(): Promise<void> {
	for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}

/** Whether a promise settled, looked at once everything that could settle has. */
async function status(promise: Promise<unknown>): Promise<"resolved" | "rejected" | "pending"> {
	let state: "resolved" | "rejected" | "pending" = "pending";
	promise.then(
		() => (state = "resolved"),
		() => (state = "rejected"),
	);
	await drained();
	return state;
}

/** How long the test waits for a timer, in ms. */
const WAIT_MS = 20;

/** A clock a test moves by hand. */
function clock(start = 0): { now: () => number; advance: (ms: number) => void } {
	let at = start;
	return { now: () => at, advance: (ms) => (at += ms) };
}

describe("createSlots", () => {
	it("gives a free slot at once and counts it until it is given back", async () => {
		const slots = createSlots(2);
		const release = await slots.acquire();
		assert.equal(slots.limit(), 2);
		assert.equal(slots.inUse(), 1);
		assert.equal(slots.pending(), 0);
		release();
		assert.equal(slots.inUse(), 0);
	});

	it("keeps the limit under contention and admits the waiters in order as slots come back", async () => {
		const slots = createSlots(2);
		const first = await slots.acquire();
		const second = await slots.acquire();
		const waits = [slots.acquire(), slots.acquire(), slots.acquire()];
		assert.equal(slots.inUse(), 2);
		assert.equal(slots.pending(), 3);
		assert.deepEqual(await Promise.all(waits.map(status)), ["pending", "pending", "pending"]);

		first();
		assert.equal(await status(waits[0]), "resolved");
		assert.equal(await status(waits[1]), "pending");
		assert.equal(slots.inUse(), 2);
		second();
		assert.equal(await status(waits[1]), "resolved");
		assert.equal(await status(waits[2]), "pending");
		(await waits[0])();
		assert.equal(await status(waits[2]), "resolved");
		assert.equal(slots.pending(), 0);
		assert.equal(slots.inUse(), 2);
		(await waits[1])();
		(await waits[2])();
		assert.equal(slots.inUse(), 0);
	});

	it("admits the waiting ask of the run with the fewest running before the next of a wide fan-out", async () => {
		const slots = createSlots(2);
		const releases = [await slots.acquire(undefined, "wide"), await slots.acquire(undefined, "wide")];
		const small = slots.acquire(undefined, "small");
		await drained();
		const more = [slots.acquire(undefined, "wide"), slots.acquire(undefined, "wide")];
		await drained();
		assert.equal(slots.pending(), 3);

		// The wide run gives a slot back and asks for another: the small run, which has nothing running, goes first.
		releases[0]();
		assert.equal(await status(small), "resolved");
		assert.equal(await status(more[0]), "pending");
		(await small)();
		assert.equal(await status(more[0]), "resolved");
		releases[1]();
		assert.equal(await status(more[1]), "resolved");
		(await more[0])();
		(await more[1])();
		assert.equal(slots.inUse(), 0);
	});

	it("rejects a wait whose signal aborts and leaves its slot to the others", async () => {
		const slots = createSlots(1);
		const release = await slots.acquire();
		const controller = new AbortController();
		const reason = new Error("The run was stopped.");
		const aborted = slots.acquire(controller.signal);
		const other = slots.acquire();
		controller.abort(reason);
		await assert.rejects(aborted, (error: unknown) => error === reason);
		assert.equal(slots.pending(), 1);
		release();
		assert.equal(await status(other), "resolved");
		(await other)();
		assert.equal(slots.inUse(), 0);
	});

	it("rejects at once when the signal is aborted already, and takes no slot", async () => {
		const slots = createSlots(1);
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(slots.acquire(controller.signal));
		assert.equal(slots.inUse(), 0);
		assert.equal(slots.pending(), 0);
		const release = await slots.acquire();
		assert.equal(slots.inUse(), 1);
		release();
	});

	it("gives a slot back only once, however often its function is called", async () => {
		const slots = createSlots(2);
		const release = await slots.acquire();
		release();
		release();
		assert.equal(slots.inUse(), 0);
		// A second release must not have made room for a third ask out of two slots.
		const held = [await slots.acquire(), await slots.acquire()];
		assert.equal(slots.inUse(), 2);
		for (const giveBack of held) giveBack();
	});

	it("admits waiters at once when the limit is raised, and lowers it only as slots come back", async () => {
		const slots = createSlots(1);
		const held = await slots.acquire();
		const waiting = slots.acquire();
		slots.setLimit(3);
		assert.equal(await status(waiting), "resolved");
		assert.equal(slots.limit(), 3);
		assert.equal(slots.inUse(), 2);

		slots.setLimit(1);
		assert.equal(slots.inUse(), 2, "an ask that runs is never ended by a lower limit");
		const next = slots.acquire();
		assert.equal(await status(next), "pending");
		held();
		assert.equal(await status(next), "pending", "one ask too many is still running");
		(await waiting)();
		assert.equal(await status(next), "resolved");
		(await next)();
	});

	it("refuses a limit that is not a whole number of at least 1", () => {
		for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.throws(() => createSlots(limit), RangeError);
			assert.throws(() => createSlots(1).setLimit(limit), RangeError);
		}
	});
});

describe("createBackoff", () => {
	/** What a delay of `full` comes to with `draw`, between half of it and all of it. */
	const jittered = (full: number, draw: number): number => Math.floor(full / 2 + (full / 2) * Math.min(draw, 1 - Number.EPSILON));

	it("doubles the delay from 2 s up to 60 s, whatever the jitter draws", async () => {
		for (const draw of [0, 0.25, 0.999999]) {
			const backoff = createBackoff({ random: () => draw, sleep: async () => {} });
			const delays: number[] = [];
			for (let attempt = 0; attempt < 8; attempt++) delays.push(await backoff.wait());
			const full = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000];
			assert.deepEqual(
				delays,
				full.map((ms) => jittered(ms, draw)),
			);
		}
	});

	it("jitters each delay to between half of it and all of it", async () => {
		const shortest = createBackoff({ random: () => 0, sleep: async () => {} });
		const longest = createBackoff({ random: () => 1, sleep: async () => {} });
		for (let attempt = 0; attempt < 7; attempt++) {
			const full = Math.min(2_000 * 2 ** attempt, 60_000);
			const low = await shortest.wait();
			const high = await longest.wait();
			assert.equal(low, Math.floor(full / 2));
			assert.ok(high <= full && high > full - 2, `${high} is not just under ${full}`);
		}
	});

	it("counts an attempt once its wait is over, and reset starts over", async () => {
		const waits: number[] = [];
		const backoff = createBackoff({ random: () => 0.5, sleep: async (ms) => void waits.push(ms) });
		assert.equal(backoff.attempts(), 0);
		assert.equal(await backoff.wait(), 1_500);
		assert.equal(backoff.attempts(), 1);
		assert.equal(backoff.delayMs(), 3_000, "asking the delay does not count an attempt");
		assert.equal(await backoff.wait(), 3_000);
		assert.deepEqual(waits, [1_500, 3_000]);
		backoff.reset();
		assert.equal(backoff.attempts(), 0);
		assert.equal(backoff.delayMs(), 1_500);
	});

	it("rejects when its signal aborts while it waits", async () => {
		const backoff = createBackoff({ random: () => 0 });
		const controller = new AbortController();
		const waiting = backoff.wait(controller.signal);
		setTimeout(() => controller.abort(), WAIT_MS);
		await assert.rejects(waiting);
		assert.equal(backoff.attempts(), 0, "a wait that was aborted counts no attempt");
	});

	it("rejects at once when its signal is aborted already", async () => {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(createBackoff().wait(controller.signal));
	});
});

describe("createAdaptiveLimit", () => {
	it("halves the limit after a provider error and returns to it a minute later", () => {
		const time = clock();
		const adaptive = createAdaptiveLimit(8, { now: time.now });
		assert.equal(adaptive.current(), 8);
		adaptive.penalize();
		assert.equal(adaptive.current(), 4);
		time.advance(59_999);
		assert.equal(adaptive.current(), 4);
		time.advance(1);
		assert.equal(adaptive.current(), 8);
	});

	it("never goes below one slot", () => {
		const time = clock();
		const adaptive = createAdaptiveLimit(3, { now: time.now });
		adaptive.penalize();
		assert.equal(adaptive.current(), 1);
		adaptive.setLimit(1);
		assert.equal(adaptive.current(), 1);
	});

	it("starts the minute again at each provider error", () => {
		const time = clock();
		const adaptive = createAdaptiveLimit(8, { now: time.now });
		adaptive.penalize();
		time.advance(40_000);
		adaptive.penalize();
		time.advance(40_000);
		assert.equal(adaptive.current(), 4, "the second error moved the end of the penalty");
		time.advance(20_000);
		assert.equal(adaptive.current(), 8);
	});

	it("ends a penalty at once when it is restored", () => {
		const time = clock();
		const adaptive = createAdaptiveLimit(8, { now: time.now });
		adaptive.penalize();
		adaptive.restore();
		assert.equal(adaptive.current(), 8);
		time.advance(60_000);
		adaptive.penalize();
		assert.equal(adaptive.current(), 4, "a later error penalizes again");
	});

	it("halves whatever the configured limit is at the time", () => {
		const time = clock();
		const adaptive = createAdaptiveLimit(8, { now: time.now });
		adaptive.penalize();
		adaptive.setLimit(10);
		assert.equal(adaptive.current(), 5);
		time.advance(60_000);
		assert.equal(adaptive.current(), 10);
	});

	it("refuses a limit that is not a whole number of at least 1", () => {
		assert.throws(() => createAdaptiveLimit(0), RangeError);
		assert.throws(() => createAdaptiveLimit(1.5), RangeError);
		assert.throws(() => createAdaptiveLimit(4).setLimit(-2), RangeError);
	});
});
