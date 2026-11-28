import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CostReport } from "../integration/events.ts";
import {
	type CostInput,
	costReportOf,
	newestRows,
	type SettledAsk,
	sumUsage,
	type UsageRow,
	usageRowOf,
} from "../integration/usage.ts";
import type { UsageTotals } from "../types.ts";

const SESSION = "session-1";
const OTHER_SESSION = "session-2";
const RUN = "wf-0123456789ab";
const AGENT_KEY = "n-reviewer-2d70999a";
const LABEL = "Review the tests of the store";

const NOTHING: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

const LIVE: UsageTotals = { input: 120, output: 30, cacheRead: 800, cacheWrite: 64, cost: 0.012, turns: 3 };

const PARENT: UsageTotals = { input: 1_000, output: 200, cacheRead: 9_000, cacheWrite: 500, cost: 0.2, turns: 7 };

/** A usage whose fields tell one another apart: every field depends on `input` in its own way. */
function usage(input: number, turns = 1): UsageTotals {
	return { input, output: input * 2, cacheRead: input * 10, cacheWrite: input / 2, cost: input / 1000, turns };
}

/** The usage of two totals added field by field. */
function added(first: UsageTotals, second: UsageTotals): UsageTotals {
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		cost: first.cost + second.cost,
		turns: first.turns + second.turns,
	};
}

function settled(overrides: Partial<SettledAsk> = {}): SettledAsk {
	return {
		runId: RUN,
		askId: "ask-1",
		agent: "reviewer",
		agentKey: AGENT_KEY,
		label: LABEL,
		phase: "Review",
		usage: { ...LIVE },
		state: "done",
		cwd: "/work/proj",
		...overrides,
	};
}

function row(overrides: Partial<UsageRow> = {}): UsageRow {
	return {
		version: 1,
		at: 1_000,
		sessionId: SESSION,
		runId: RUN,
		askId: "ask-1",
		agent: "reviewer",
		agentKey: AGENT_KEY,
		label: LABEL,
		phase: "Review",
		usage: { ...LIVE },
		state: "done",
		billed: true,
		cwd: "/work/proj",
		...overrides,
	};
}

function report(rows: UsageRow[], parent: UsageTotals = PARENT, sessionId = SESSION): CostReport {
	return costReportOf({ sessionId, parent, rows });
}

describe("sumUsage", () => {
	it("is nothing when there is nothing to sum", () => {
		assert.deepEqual(sumUsage([]), NOTHING);
	});

	it("adds every field of every total", () => {
		const totals = [usage(10), usage(100, 4), NOTHING, usage(5, 2)];
		assert.deepEqual(sumUsage(totals), {
			input: 115,
			output: 230,
			cacheRead: 1_150,
			cacheWrite: 57.5,
			cost: 0.115,
			turns: 7,
		});
	});

	it("shares nothing with what it summed", () => {
		const total = usage(10);
		const sum = sumUsage([total]);
		assert.deepEqual(sum, total);
		total.input = 9999;
		sum.turns = 9999;
		assert.equal(sum.input, 10);
		assert.equal(total.turns, 1);
	});
});

describe("usageRowOf", () => {
	it("writes a live ask as billed, with the usage it reported, in the ledger order", () => {
		const live = usageRowOf(
			settled({
				askId: "ask-live",
				model: "anthropic/claude-sonnet-4-5",
				provider: "anthropic",
				sessionFile: "sessions/n-reviewer-2d70999a.jsonl",
			}),
			{ sessionId: SESSION, at: 5_000 },
		);
		assert.deepEqual(live, {
			version: 1,
			at: 5_000,
			sessionId: SESSION,
			runId: RUN,
			askId: "ask-live",
			agent: "reviewer",
			agentKey: AGENT_KEY,
			label: LABEL,
			phase: "Review",
			model: "anthropic/claude-sonnet-4-5",
			provider: "anthropic",
			usage: LIVE,
			state: "done",
			billed: true,
			sessionFile: "sessions/n-reviewer-2d70999a.jsonl",
			cwd: "/work/proj",
		});
		assert.deepEqual(Object.keys(live), [
			"version",
			"at",
			"sessionId",
			"runId",
			"askId",
			"agent",
			"agentKey",
			"label",
			"phase",
			"model",
			"provider",
			"usage",
			"state",
			"billed",
			"sessionFile",
			"cwd",
		]);
	});

	it("leaves out a model, a provider, and a session file the ask does not have", () => {
		const live = usageRowOf(settled(), { sessionId: SESSION, at: 1_000 });
		assert.equal("model" in live, false);
		assert.equal("provider" in live, false);
		assert.equal("sessionFile" in live, false);
	});

	it("writes a failed ask and a cancelled ask as billed too, with what each reported", () => {
		const failed = usageRowOf(settled({ state: "failed", usage: usage(40, 1) }), { sessionId: SESSION, at: 1_000 });
		const cancelled = usageRowOf(settled({ state: "cancelled", usage: usage(60, 2) }), { sessionId: SESSION, at: 1_000 });
		assert.equal(failed.billed, true);
		assert.equal(cancelled.billed, true);
		assert.deepEqual(failed.usage, usage(40, 1));
		assert.deepEqual(cancelled.usage, usage(60, 2));
	});

	it("writes a replayed ask as not billed and without usage, whatever usage it is given", () => {
		const replayed = usageRowOf(settled({ state: "replayed" }), { sessionId: SESSION, at: 1_000 });
		assert.equal(replayed.billed, false);
		assert.equal(replayed.state, "replayed");
		assert.deepEqual(replayed.usage, NOTHING, "the first run of the ask was billed where it ran");
	});

	it("writes a cached ask the same way", () => {
		const cached = usageRowOf(settled({ state: "cached" }), { sessionId: SESSION, at: 1_000 });
		assert.equal(cached.billed, false);
		assert.equal(cached.state, "cached");
		assert.deepEqual(cached.usage, NOTHING);
	});

	it("refuses an ask that has not settled, naming its state", () => {
		for (const state of ["queued", "running", "paused", "waiting-provider", "waiting-answer"] as const) {
			const write = (): unknown => usageRowOf(settled({ state }), { sessionId: SESSION, at: 1_000 });
			assert.throws(write, RangeError, state);
			assert.throws(write, new RegExp(`this one is ${state}`));
		}
	});

	it("shares nothing with the ask it was given", () => {
		const ask = settled();
		const live = usageRowOf(ask, { sessionId: SESSION, at: 1_000 });
		ask.usage.input = 9999;
		live.usage.output = 9999;
		assert.equal(live.usage.input, 120);
		assert.equal(ask.usage.output, 30);
	});
});

describe("newestRows", () => {
	it("returns nothing for nothing", () => {
		assert.deepEqual(newestRows([]), []);
	});

	it("keeps the newer of two rows for an ask, whichever comes first", () => {
		const older = row({ at: 1_000, usage: usage(10) });
		const newer = row({ at: 2_000, usage: usage(20, 2) });
		assert.deepEqual(newestRows([older, newer]), [newer], "the newer row written after the older one");
		assert.deepEqual(newestRows([newer, older]), [newer], "the newer row written before the older one");
	});

	it("keeps the one that comes later of two rows with the same time", () => {
		const first = row({ at: 1_000, usage: usage(10) });
		const second = row({ at: 1_000, usage: usage(20, 2) });
		assert.deepEqual(newestRows([first, second]), [second]);
		assert.deepEqual(newestRows([second, first]), [first]);
	});

	it("keeps asks apart by their id and by their run", () => {
		const rows = [
			row({ askId: "ask-1", at: 1_000 }),
			row({ askId: "ask-2", at: 2_000 }),
			row({ runId: "wf-bbbbbbbbbbbb", askId: "ask-1", at: 3_000 }),
		];
		assert.deepEqual(newestRows(rows), rows);
	});

	it("keeps a row where its ask first appeared, and hands the rows out as they were given", () => {
		const firstAskOlder = row({ askId: "ask-1", at: 1_000 });
		const secondAsk = row({ askId: "ask-2", at: 1_500 });
		const thirdAsk = row({ askId: "ask-3", at: 1_600 });
		const firstAskNewer = row({ askId: "ask-1", at: 2_000 });
		const newest = newestRows([firstAskOlder, secondAsk, thirdAsk, firstAskNewer]);
		assert.deepEqual(
			newest.map((kept) => [kept.askId, kept.at]),
			[
				["ask-1", 2_000],
				["ask-2", 1_500],
				["ask-3", 1_600],
			],
		);
		assert.equal(newest[0], firstAskNewer);
		assert.equal(newest[1], secondAsk);
	});

	it("does not let a row that was not billed supersede the one that was: a replay or a cache spends nothing and takes nothing away", () => {
		const spent = row({ askId: "ask-1", at: 1_000 });
		const replayed = row({ askId: "ask-1", at: 2_000, state: "replayed", billed: false, usage: NOTHING });
		const cached = row({ askId: "ask-2", at: 3_000, state: "cached", billed: false, usage: NOTHING });
		const kept = newestRows([spent, replayed, cached]);
		assert.deepEqual(
			kept.map((keptRow) => [keptRow.askId, keptRow.state, keptRow.billed, keptRow.usage]),
			[
				["ask-1", "done", true, LIVE],
				["ask-2", "cached", false, NOTHING],
			],
			"the replayed ask keeps what its first run spent, and the ask that only ever ran from the cache is still listed",
		);
		assert.equal(kept[0], spent, "as the row it was, where the ask first appeared");
		// Whichever order the ledger hands them over in.
		assert.deepEqual(newestRows([replayed, spent]), [spent]);
		// A later attempt that was billed is still the newer word on the ask.
		const again = row({ askId: "ask-1", at: 3_000, usage: usage(40, 1) });
		assert.deepEqual(newestRows([spent, replayed, again]), [again]);
	});
});

describe("costReportOf", () => {
	it("lists a live ask as billed and a replayed and a cached ask as visible and not billed", () => {
		const live = row({
			askId: "ask-live",
			usage: usage(100, 2),
			model: "anthropic/claude-sonnet-4-5",
			provider: "anthropic",
			sessionFile: "sessions/reviewer.jsonl",
		});
		const replayed = row({ askId: "ask-replayed", state: "replayed", billed: false, usage: NOTHING });
		const cached = row({ askId: "ask-cached", state: "cached", billed: false, usage: NOTHING });
		const cost = report([live, replayed, cached]);
		assert.deepEqual(cost, {
			version: 1,
			sessionId: SESSION,
			parent: PARENT,
			children: [
				{
					runId: RUN,
					askId: "ask-live",
					label: LABEL,
					agent: "reviewer",
					phase: "Review",
					model: "anthropic/claude-sonnet-4-5",
					provider: "anthropic",
					usage: usage(100, 2),
					sessionFile: "sessions/reviewer.jsonl",
					state: "done",
					billed: true,
				},
				{
					runId: RUN,
					askId: "ask-replayed",
					label: LABEL,
					agent: "reviewer",
					phase: "Review",
					usage: NOTHING,
					state: "replayed",
					billed: false,
				},
				{
					runId: RUN,
					askId: "ask-cached",
					label: LABEL,
					agent: "reviewer",
					phase: "Review",
					usage: NOTHING,
					state: "cached",
					billed: false,
				},
			],
			childTotal: usage(100, 2),
			total: added(PARENT, usage(100, 2)),
			unresolvedAsyncChildren: 0,
		});
	});

	it("names no label for a row written before the ledger kept one", () => {
		const { label, ...old } = row();
		assert.equal(label, LABEL);
		assert.deepEqual(report([old]).children[0]?.label, "");
	});

	it("keeps a cancelled ask that reported usage, billed", () => {
		const cancelled = row({ askId: "ask-cancelled", state: "cancelled", usage: usage(60, 2) });
		const cost = report([cancelled]);
		assert.deepEqual(cost.children[0]?.usage, usage(60, 2));
		assert.equal(cost.children[0]?.billed, true);
		assert.equal(cost.children[0]?.state, "cancelled");
		assert.equal(cost.unresolvedAsyncChildren, 0);
		assert.deepEqual(cost.childTotal, usage(60, 2));
	});

	it("counts a cancelled ask that reported nothing and leaves it out of the children and the sums", () => {
		const cancelled = row({ askId: "ask-cancelled", state: "cancelled", usage: NOTHING });
		const live = row({ askId: "ask-live", usage: usage(100, 2) });
		const cost = report([cancelled, live]);
		assert.equal(cost.unresolvedAsyncChildren, 1);
		assert.deepEqual(
			cost.children.map((child) => child.askId),
			["ask-live"],
		);
		assert.deepEqual(cost.childTotal, usage(100, 2));
	});

	it("counts a failed ask that reported nothing the same way", () => {
		const failed = row({ askId: "ask-failed", state: "failed", usage: NOTHING });
		const cost = report([failed, row({ askId: "ask-failed", at: 2_000, state: "failed", usage: NOTHING })]);
		assert.equal(cost.unresolvedAsyncChildren, 1, "two rows of one ask are one ask");
		assert.deepEqual(cost.children, []);
		assert.deepEqual(cost.total, PARENT);
	});

	it("takes an ask that reported one field of usage alone as having reported", () => {
		for (const field of ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"] as const) {
			const sparse = { ...NOTHING, [field]: 1 };
			const cost = report([row({ askId: `ask-${field}`, state: "cancelled", usage: sparse })]);
			assert.equal(cost.unresolvedAsyncChildren, 0, field);
			assert.deepEqual(
				cost.children.map((child) => child.askId),
				[`ask-${field}`],
				field,
			);
		}
	});

	it("leaves out the rows of another session", () => {
		const own = row({ askId: "ask-own", usage: usage(10) });
		const foreign = row({ askId: "ask-foreign", sessionId: OTHER_SESSION, usage: usage(500) });
		const foreignUnresolved = row({ askId: "ask-foreign-2", sessionId: OTHER_SESSION, state: "cancelled", usage: NOTHING });
		const cost = report([own, foreign, foreignUnresolved]);
		assert.deepEqual(
			cost.children.map((child) => child.askId),
			["ask-own"],
		);
		assert.equal(cost.unresolvedAsyncChildren, 0);
		assert.deepEqual(cost.total, added(PARENT, usage(10)));
	});

	it("sums the children into childTotal and adds the parent into total", () => {
		const cost = report([
			row({ askId: "ask-1", usage: usage(10) }),
			row({ askId: "ask-2", usage: usage(100, 3) }),
			row({ askId: "ask-3", state: "replayed", billed: false, usage: NOTHING }),
		]);
		assert.deepEqual(cost.childTotal, added(usage(10), usage(100, 3)));
		assert.deepEqual(cost.total, added(PARENT, added(usage(10), usage(100, 3))));
	});

	it("counts an ask once when the ledger holds two rows for it", () => {
		const cost = report([
			row({ askId: "ask-1", at: 1_000, usage: usage(10) }),
			row({ askId: "ask-1", at: 2_000, usage: usage(20, 2) }),
		]);
		assert.equal(cost.children.length, 1);
		assert.deepEqual(cost.childTotal, usage(20, 2), "the newer row is the one that counts");
	});

	it("reports what was spent before an interruption once the run is resumed: the replay of an ask costs nothing and hides nothing", () => {
		const spent: UsageTotals = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 };
		const cost = report([
			row({ askId: "ask-one", at: 1_000, usage: spent }),
			// The run was stopped while the second ask went on, and resumed: the first ask is answered from the journal.
			row({ askId: "ask-one", at: 2_000, state: "replayed", billed: false, usage: NOTHING }),
			row({ askId: "ask-two", at: 3_000, usage: usage(500, 2) }),
		]);
		assert.deepEqual(
			cost.children.map((child) => [child.askId, child.state, child.billed, child.usage]),
			[
				["ask-one", "done", true, spent],
				["ask-two", "done", true, usage(500, 2)],
			],
		);
		assert.deepEqual(cost.childTotal, added(spent, usage(500, 2)));
		assert.deepEqual(cost.total, added(PARENT, added(spent, usage(500, 2))));
	});

	it("adds nothing for an unbilled row that carries usage it was not billed for", () => {
		const handWritten = row({ askId: "ask-1", state: "replayed", billed: false, usage: usage(500) });
		const cost = report([handWritten]);
		assert.deepEqual(
			cost.children.map((child) => [child.askId, child.billed]),
			[["ask-1", false]],
		);
		assert.deepEqual(cost.childTotal, NOTHING);
		assert.deepEqual(cost.total, PARENT);
	});

	it("shares nothing with the rows and the parent it was given", () => {
		const live = row({ usage: usage(10) });
		const parent = { ...PARENT };
		const cost = report([live], parent);
		live.usage.input = 9999;
		live.agent = "changed";
		parent.turns = 9999;
		assert.equal(cost.children[0]?.usage.input, 10);
		assert.equal(cost.children[0]?.agent, "reviewer");
		assert.equal(cost.parent.turns, 7);
	});

	it("is an empty report for a session that settled nothing", () => {
		assert.deepEqual(report([]), {
			version: 1,
			sessionId: SESSION,
			parent: PARENT,
			children: [],
			childTotal: NOTHING,
			total: PARENT,
			unresolvedAsyncChildren: 0,
		});
	});

	it("takes the rows from anything that can be iterated", () => {
		const input: CostInput = {
			sessionId: SESSION,
			parent: PARENT,
			rows: new Set([row({ askId: "ask-1" }), row({ askId: "ask-2" })]),
		};
		assert.equal(costReportOf(input).children.length, 2);
	});
});
