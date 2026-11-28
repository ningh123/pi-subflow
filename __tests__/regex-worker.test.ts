import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Worker } from "node:worker_threads";

import { EvaluationError, LineWorker, matchLines } from "../runtime/regex-worker.ts";

/**
 * A pattern the worker cannot finish: the ways to cut the run of a's into pieces grow without end,
 * so testing the line takes the worker far past any deadline a test names. The deadline ends the
 * worker rather than waiting it out, so a hostile search costs a test its deadline and no more.
 */
const ENDLESS = "^(a+)+$";
const ENDLESS_LINE = `${"a".repeat(30)}b`;

/** The deadline a hostile search is given: short, so a timeout is a moment and not a wait. */
const HOSTILE_TIMEOUT_MS = 50;

/** The deadline a healthy search is given, long enough to survive the end of its worker. */
const HEALTHY_TIMEOUT_MS = 5_000;

/**
 * The wall-clock slack a measured deadline is given: the test's clock starts a moment after the
 * deadline was armed, and libuv arms timers on a loop clock coarser than `Date.now`, so a search
 * may give up a few milliseconds shy of its deadline by the wall clock and still have waited it out.
 */
const MEASURED_SKEW_MS = 5;

/**
 * Asserts the search failed with the timeout it was given, and answers how long it took to give up:
 * a search is failed by its own deadline, whatever became of the worker it ran on.
 */
async function timedOut(search: Promise<number[]>, timeoutMs: number): Promise<number> {
	const started = Date.now();
	await assert.rejects(search, (error: unknown) => {
		const failure = error instanceof EvaluationError ? error.failure : undefined;
		if (failure === undefined || failure.reason !== "timeout" || failure.timeoutMs !== timeoutMs) {
			return assert.fail(`expected the timeout of ${timeoutMs} ms, got ${String(error)}`);
		}
		return true;
	});
	return Date.now() - started;
}

describe("regex-worker", () => {
	it("finishes a search that was in flight when a sibling ran out of its deadline, on the worker taken up again", async () => {
		const hostile = matchLines(ENDLESS, [ENDLESS_LINE], HOSTILE_TIMEOUT_MS);
		const healthy = matchLines("world", ["hello", "world"], HEALTHY_TIMEOUT_MS);
		// The deadline of the hostile search is the shorter one, so its rejection is taken first: a
		// rejection nobody waits for would fail the test on its own, before the healthy search answers.
		const rejection = timedOut(hostile, HOSTILE_TIMEOUT_MS);

		assert.deepEqual(await healthy, [1], "the search behind the hostile one was not given up with it");
		await rejection;
	});

	it("fails a search at its own deadline with the timeout it was given", async () => {
		const elapsed = await timedOut(matchLines(ENDLESS, [ENDLESS_LINE], HOSTILE_TIMEOUT_MS), HOSTILE_TIMEOUT_MS);
		assert.ok(elapsed >= HOSTILE_TIMEOUT_MS - MEASURED_SKEW_MS, `the search gave up after ${elapsed} ms, before its deadline`);
	});

	it("answers a search made after a timeout, on the worker it starts anew", async () => {
		await timedOut(matchLines(ENDLESS, [ENDLESS_LINE], HOSTILE_TIMEOUT_MS), HOSTILE_TIMEOUT_MS);
		assert.deepEqual(await matchLines("hell", ["shell", "hello"], HEALTHY_TIMEOUT_MS), [0, 1]);
	});

	it("fails a search of a pattern the worker cannot compile, naming the compiler's word", async () => {
		await assert.rejects(matchLines("(", ["a parenthesis"], HEALTHY_TIMEOUT_MS), (error: unknown) => {
			const failure = error instanceof EvaluationError ? error.failure : undefined;
			if (failure === undefined || failure.reason !== "invalid" || failure.stage !== "compile") {
				return assert.fail(`expected a compile failure, got ${String(error)}`);
			}
			assert.match(failure.message, /Unterminated group/);
			assert.match(String(error), /the regular expression could not be tested: invalid/);
			return true;
		});
	});
});

describe("a worker that ends without answering", () => {
	/** The worker a `LineWorker` of its own is running, which a test ends the way a crash or a kill would. */
	function workerOf(lineWorker: LineWorker): Worker {
		const worker = (lineWorker as unknown as { worker?: Worker }).worker;
		assert.ok(worker, "no worker was started");
		return worker;
	}

	it("fails the searches it owed, and the next search starts a worker anew", async () => {
		const lineWorker = new LineWorker();
		const search = lineWorker.match("needle", ["haystack with a needle"], HEALTHY_TIMEOUT_MS);
		workerOf(lineWorker).terminate();
		await assert.rejects(
			search,
			(error: unknown) => {
				const failure = error instanceof EvaluationError ? error.failure : undefined;
				return failure?.reason === "ended";
			},
			"the search of a dead worker did not fail with the reason it ended",
		);

		assert.deepEqual(await lineWorker.match("needle", ["haystack with a needle"], HEALTHY_TIMEOUT_MS), [0]);
	});

	it("hands the cause of an error to the searches it fails", async () => {
		const lineWorker = new LineWorker();
		const search = lineWorker.match("needle", ["haystack with a needle"], HEALTHY_TIMEOUT_MS);
		const cause = new Error("the worker ran out of memory");
		workerOf(lineWorker).emit("error", cause);
		await assert.rejects(search, (error: unknown) => {
			const failure = error instanceof EvaluationError ? error.failure : undefined;
			if (failure === undefined || failure.reason !== "ended")
				return assert.fail(`expected an ended search, got ${String(error)}`);
			assert.equal((error as EvaluationError).cause, cause);
			return true;
		});
	});

	it("ignores a late answer from the worker a search was taken off", async () => {
		const lineWorker = new LineWorker();
		const hostile = lineWorker.match(ENDLESS, [ENDLESS_LINE], HOSTILE_TIMEOUT_MS);
		const oldWorker = workerOf(lineWorker);
		const healthy = lineWorker.match("needle", ["a needle here"], HEALTHY_TIMEOUT_MS);
		await timedOut(hostile, HOSTILE_TIMEOUT_MS);
		assert.notEqual(workerOf(lineWorker), oldWorker, "the healthy search moved to a fresh worker");
		const pending = (lineWorker as unknown as { pending: Map<number, unknown> }).pending;
		const [id] = pending.keys();
		assert.notEqual(id, undefined, "the healthy search is still owed an answer");
		// The old worker answers under the same id after its search was taken over. Only the new
		// worker's answer may settle the search.
		oldWorker.emit("message", { id, matched: [99] });
		assert.deepEqual(await healthy, [0]);
	});
});
