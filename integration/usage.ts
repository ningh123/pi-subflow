/**
 * Usage accounting: what an ask consumed and whether it was billed for it.
 *
 * A live ask consumes provider tokens and is billed for them. A replayed or a cached ask is
 * answered from the journal or from the cache of a predecessor, so it consumed nothing this time:
 * its row says `billed: false` and carries no usage, which keeps every sum over the ledger right
 * without looking at `billed`. An ask that ended without reporting any usage is neither among the
 * children of a report nor summed: it is counted instead, so that a reader knows the total is a
 * lower bound.
 *
 * Everything here is a pure function of the usage and of the rows it is given. Nothing reads a
 * file or a clock: `integration/ledger.ts` keeps the file, and the caller stamps a row.
 */

import type { StepState, UsageTotals } from "../types.ts";
import type { ChildUsage, CostReport } from "./events.ts";
import { isSettledAsk } from "./events.ts";

/** One line of `usage.jsonl`: what an ask consumed when it settled. */
export interface UsageRow {
	version: 1;
	/** When the ask settled, in ms since the epoch. */
	at: number;
	sessionId: string;
	runId: string;
	askId: string;
	/** The display name of the subagent. */
	agent: string;
	agentKey: string;
	/** The instructions of the ask, at most 200 characters, as the step record holds them. Left out by a row written before the ledger kept it. */
	label?: string;
	phase: string;
	model?: string;
	provider?: string;
	/** What this settlement consumed: nothing for a replayed or cached ask, which was billed where it first ran. */
	usage: UsageTotals;
	state: string;
	/** True when the ask ran live; false when it was replayed or cached. */
	billed: boolean;
	/** Relative to the run directory. */
	sessionFile?: string;
	cwd: string;
}

/** A settled ask as the driver reports it: the row without what `usageRowOf` fills in. `usage` is what the ask reported. */
export type SettledAsk = Omit<UsageRow, "version" | "at" | "sessionId" | "state" | "billed" | "label"> & {
	state: StepState;
	label: string;
};

/** What a report is computed from: the session, the usage of the parent, and the rows of the ledger. */
export interface CostInput {
	sessionId: string;
	/** Of the parent session's own assistant turns. */
	parent: UsageTotals;
	/** The rows of the ledger, of every session; a report keeps those of `sessionId`. */
	rows: Iterable<UsageRow>;
}

/** The usage of nothing: six zeros. */
const NOTHING: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

/** The usage of nothing, as a fresh object. */
function nothing(): UsageTotals {
	return { ...NOTHING };
}

/** Whether the ask reported any usage: a turn, a token, or a cost. */
function reported(usage: UsageTotals): boolean {
	return usage.turns > 0 || usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0 || usage.cost > 0;
}

/** The usage a row or a report carries for an ask: what was billed, and nothing for an ask that was not. */
function billedUsage(usage: UsageTotals, billed: boolean): UsageTotals {
	return billed ? { ...usage } : nothing();
}

/** The key an ask is known by in a ledger: its run and its id, which no separator of theirs can blur. */
function askKey(runId: string, askId: string): string {
	return JSON.stringify([runId, askId]);
}

/**
 * The usage of zero or more asks together. The result is a fresh object and shares nothing with
 * what was summed.
 */
export function sumUsage(totals: Iterable<UsageTotals>): UsageTotals {
	const sum = nothing();
	for (const total of totals) {
		sum.input += total.input;
		sum.output += total.output;
		sum.cacheRead += total.cacheRead;
		sum.cacheWrite += total.cacheWrite;
		sum.cost += total.cost;
		sum.turns += total.turns;
	}
	return sum;
}

/**
 * The row of a settled ask. A live ask is billed for the usage it reported; a replayed or cached
 * one is not, and its row carries no usage even when what it is given repeats what the first run
 * consumed, so that no sum over the ledger bills an ask twice.
 *
 * @throws A `RangeError` when the ask has not settled: a row is written when an ask settles, and
 *   never for one that is still going on.
 */
export function usageRowOf(ask: SettledAsk, context: { sessionId: string; at: number }): UsageRow {
	if (!isSettledAsk(ask.state)) {
		throw new RangeError(`A usage row is written for an ask that settled; this one is ${ask.state}.`);
	}
	const billed = ask.state !== "replayed" && ask.state !== "cached";
	return {
		version: 1,
		at: context.at,
		sessionId: context.sessionId,
		runId: ask.runId,
		askId: ask.askId,
		agent: ask.agent,
		agentKey: ask.agentKey,
		label: ask.label,
		phase: ask.phase,
		...(ask.model === undefined ? {} : { model: ask.model }),
		...(ask.provider === undefined ? {} : { provider: ask.provider }),
		usage: billedUsage(ask.usage, billed),
		state: ask.state,
		billed,
		...(ask.sessionFile === undefined ? {} : { sessionFile: ask.sessionFile }),
		cwd: ask.cwd,
	};
}

/**
 * The rows without a second one for the same ask. Of two rows for an ask the newer one is kept,
 * by `at`, and of two with the same `at` the one that comes later, as the last line written is
 * the one to trust. The one exception is a row that was not billed, the replay or the cached
 * answer of an ask that ran before: it spent nothing, so it never supersedes the row that was
 * billed, whatever their times. What the first run spent stays what the ask cost, and a resumed
 * run reports it. A kept row stands where the ask first appeared, and the rows are handed out as
 * they were given, not copied.
 */
export function newestRows(rows: Iterable<UsageRow>): UsageRow[] {
	const kept = new Map<string, UsageRow>();
	for (const row of rows) {
		const key = askKey(row.runId, row.askId);
		const seen = kept.get(key);
		if (seen === undefined) kept.set(key, row);
		else if (row.billed !== seen.billed) kept.set(key, row.billed ? row : seen);
		else if (row.at >= seen.at) kept.set(key, row);
	}
	return [...kept.values()];
}

/**
 * The accounting of a session. Of the rows of the session, an ask that was
 * billed and reported usage and an ask that was replayed or cached are among `children`; an ask
 * that was billed and reported nothing is counted in `unresolvedAsyncChildren` and left out of
 * the sums. A row written by hand that carries usage it was not billed for adds nothing.
 */
export function costReportOf(input: CostInput): CostReport {
	const own: UsageRow[] = [];
	for (const row of input.rows) {
		if (row.sessionId === input.sessionId) own.push(row);
	}
	const children: ChildUsage[] = [];
	let unresolvedAsyncChildren = 0;
	for (const row of newestRows(own)) {
		if (row.billed && !reported(row.usage)) {
			unresolvedAsyncChildren++;
			continue;
		}
		children.push({
			runId: row.runId,
			askId: row.askId,
			// A row written before the ledger kept labels has none to give.
			label: row.label ?? "",
			agent: row.agent,
			phase: row.phase,
			...(row.model === undefined ? {} : { model: row.model }),
			...(row.provider === undefined ? {} : { provider: row.provider }),
			usage: billedUsage(row.usage, row.billed),
			...(row.sessionFile === undefined ? {} : { sessionFile: row.sessionFile }),
			state: row.state,
			billed: row.billed,
		});
	}
	const parent = { ...input.parent };
	const childTotal = sumUsage(children.map((child) => child.usage));
	return {
		version: 1,
		sessionId: input.sessionId,
		parent,
		children,
		childTotal,
		total: sumUsage([parent, childTotal]),
		unresolvedAsyncChildren,
	};
}
