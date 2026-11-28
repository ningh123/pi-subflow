/**
 * The journal of a run: what was delivered to the script, in the order it was delivered.
 *
 * Every result the host hands to the sandbox is written to `journal.jsonl` first, one JSON line per
 * result. A resume then runs the script again and answers it from the journal instead of from the
 * world: `ReplayPlan` says in which order the recorded results may be handed back, so the script
 * behaves as it did the first time. An amend runs a changed script and reuses what it can from the
 * journal of its predecessor: `buildCacheIndex` hands out each recorded result once, by key.
 *
 * A process that dies between two writes leaves a partial line behind. That line is ignored when
 * the journal is read, and nothing else is: a journal whose sequence numbers are not exactly
 * `1..n` is refused, because a replay from it would not be the run that was recorded.
 */

import { type FileHandle, open, readFile } from "node:fs/promises";

/** What the host answered a request with: a value, or a failure the script can catch. */
export type Outcome = { ok: true; value: unknown } | { ok: false; message: string; code?: string };

/** One delivered result: what was answered, under which key, and when. */
export interface JournalEntry {
	/** The position of the result among all the results of the run, counted from 1. */
	seq: number;
	/** When the result was ready, in ms since the epoch. */
	now: number;
	/** The operation of the request, such as `"ask"` or `"run"`. */
	op: string;
	/** The key of the request (`runtime/keys.ts`), by which a replay or a cache recognizes it. */
	key: string;
	outcome: Outcome;
	/** What the run shows about the step, such as the agent or the usage of an ask. */
	meta?: Record<string, unknown>;
}

/** The result of reading a journal: its entries, or the reason none can be used. */
export interface ParsedJournal {
	/** The entries of a journal that can be used, `seq` `1..n`; empty when there is a `problem`. */
	entries: JournalEntry[];
	/** Why the journal is refused, when it is. */
	problem?: string;
}

/**
 * The journal of one run. `open` reads the file if it exists and starts an empty one otherwise.
 * Nothing that was written whole is ever removed: `append` writes one line at the end and records
 * the entry once the line is written.
 */
export class Journal {
	/** The path of `journal.jsonl`. */
	readonly path: string;
	private readonly recorded: JournalEntry[];
	private readonly handle: FileHandle;
	private tail: Promise<void> = Promise.resolve();
	private closed = false;
	/** The first write that failed. */
	private failure: unknown;

	private constructor(path: string, recorded: JournalEntry[], handle: FileHandle) {
		this.path = path;
		this.recorded = recorded;
		this.handle = handle;
	}

	/** The entries written so far, in order: those the file held when it was opened, then the appended ones. */
	get entries(): JournalEntry[] {
		return this.recorded;
	}

	/**
	 * Opens the journal at `path`. A file that does not exist starts an empty journal; one that
	 * exists is read back, without its partial last line, which is cut off the file so that nothing
	 * is appended after it.
	 *
	 * @throws An `Error` naming the problem when the file holds a journal that cannot be used, and
	 *   what `fs` reports when the file can be read but not opened for writing.
	 */
	static async open(path: string): Promise<Journal> {
		let text = "";
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			if (!missing(error)) throw error;
		}
		const { entries, problem } = parseJournal(text);
		if (problem !== undefined) throw new Error(`The journal at ${path} cannot be used: ${problem}`);
		const handle = await open(path, "a");
		const partial = text.slice(text.lastIndexOf("\n") + 1);
		if (partial !== "") {
			try {
				await handle.truncate(Buffer.byteLength(text) - Buffer.byteLength(partial));
			} catch (error) {
				await handle.close().catch(nothing);
				throw error;
			}
		}
		return new Journal(path, entries, handle);
	}

	/**
	 * Appends a result. The sequence number is the next one; it is given back with the entry once
	 * the line is written. Appends are written one after another in the order they were made,
	 * however long each takes and whatever order they are awaited in.
	 *
	 * @throws A `TypeError` when the entry has no JSON, an `Error` when the journal is closed or one
	 *   of its writes failed before, and what `fs` reports when the line cannot be written.
	 */
	append(entry: Omit<JournalEntry, "seq">): Promise<JournalEntry> {
		if (this.closed) return Promise.reject(new Error(`The journal at ${this.path} is closed.`));
		if (this.failure !== undefined) return Promise.reject(this.stopped());
		// Each write waits for the one before it, so the queue is the order of the calls.
		const written = this.tail.then(() => this.write(entry));
		this.tail = written.then(nothing, nothing);
		return written;
	}

	/** Resolves when every line appended so far is written and the file is flushed to the disk. */
	async flush(): Promise<void> {
		if (!this.closed) await this.settle();
	}

	/** Flushes and closes the file. A journal that is closed refuses to append. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		try {
			await this.settle();
		} finally {
			await this.handle.close();
		}
	}

	/** Waits for the queue, names a write that failed, and flushes the file. */
	private async settle(): Promise<void> {
		await this.tail;
		if (this.failure !== undefined) throw this.stopped();
		await this.handle.sync();
	}

	/** The error that every later append and flush gets after a write failed. */
	private stopped(): Error {
		return new Error(`The journal at ${this.path} stopped after a write failed: ${messageOf(this.failure)}`);
	}

	/**
	 * Writes one whole line, then records the entry: a line that is not written is not an entry. A
	 * line that cannot be written to its end ends the journal: a torn line is left as the last one,
	 * which a reader ignores, and no entry is recorded for a result the script may not have got.
	 */
	private async write(entry: Omit<JournalEntry, "seq">): Promise<JournalEntry> {
		const seq = this.recorded.length + 1;
		// The same order on every line, whatever order the driver built the entry in.
		const { now, op, key, outcome, meta } = entry;
		const line = JSON.stringify({ seq, now, op, key, outcome, meta });
		if (line === undefined) throw new TypeError(`The journal entry for "${key}" has no JSON.`);
		const bytes = Buffer.from(`${line}\n`, "utf8");
		try {
			// A write may take only part of the line, so it is repeated from where it stopped.
			for (let offset = 0; offset < bytes.length; ) {
				const { bytesWritten } = await this.handle.write(bytes, offset, bytes.length - offset);
				if (bytesWritten === 0) throw new Error("The file took none of the line.");
				offset += bytesWritten;
			}
		} catch (error) {
			this.failure ??= error;
			throw error;
		}
		const full = { seq, ...entry } as JournalEntry;
		this.recorded.push(full);
		return full;
	}
}

/** Does nothing: keeps a rejection of the write queue from being one nobody handles. */
function nothing(): void {}

/** Whether `error` says that a file does not exist. */
function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** The message of an error, or its text. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Whether `value` is an object and not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` reads as an outcome. */
function isOutcome(value: unknown): value is Outcome {
	if (!isRecord(value)) return false;
	if (value.ok === true) return true;
	return value.ok === false && typeof value.message === "string" && (value.code === undefined || typeof value.code === "string");
}

/** Why a parsed line is not an entry, or `undefined` when it is one. */
function entryProblem(value: Record<string, unknown>): string | undefined {
	if (typeof value.seq !== "number" || !Number.isInteger(value.seq) || value.seq < 1) return "seq is not a whole number from 1";
	if (typeof value.now !== "number" || !Number.isFinite(value.now)) return "now is not a finite number";
	if (typeof value.op !== "string" || value.op === "") return "op is not a text";
	if (typeof value.key !== "string" || value.key === "") return "key is not a text";
	if (!isOutcome(value.outcome)) return "outcome is not an outcome";
	if (value.meta !== undefined && !isRecord(value.meta)) return "meta is not an object";
	return undefined;
}

/**
 * Reads the text of a journal. A last line without its line break is left alone: it is what a
 * process that died in the middle of a write leaves, and it is not an entry. Anything else that is
 * not an entry, and sequence numbers that are not exactly `1..n` in order, refuse the whole journal.
 */
export function parseJournal(text: string): ParsedJournal {
	const lines = text.split("\n");
	// What follows the last line break is a partial line, or nothing.
	lines.pop();
	const entries: JournalEntry[] = [];
	for (const [index, line] of lines.entries()) {
		const at = `line ${index + 1}`;
		if (line === "") return { entries: [], problem: `The journal has an empty line at ${at}.` };
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch (error) {
			return { entries: [], problem: `The journal has ${at} that is not JSON: ${messageOf(error)}.` };
		}
		if (!isRecord(value)) return { entries: [], problem: `The journal has ${at} that is not an object.` };
		const problem = entryProblem(value);
		if (problem !== undefined) return { entries: [], problem: `The journal has ${at} where ${problem}.` };
		const entry = value as unknown as JournalEntry;
		if (entry.seq !== entries.length + 1) {
			return { entries: [], problem: `The journal has ${at} with seq ${entry.seq} where ${entries.length + 1} was expected.` };
		}
		entries.push(entry);
	}
	return { entries };
}

/** What an amend uses to reuse the results of its predecessor: each recorded result once, by key. */
export interface CacheIndex {
	/**
	 * The first recorded result that has this key and was not taken yet, in the order they were
	 * recorded; `undefined` when the call has to run.
	 */
	take(key: string): JournalEntry | undefined;
}

/** The entries of one key, and how many of them `take` has handed out already. */
interface KeyGroup {
	entries: JournalEntry[];
	/** Entries before this one were taken, so `take` reads from here rather than shifting the array. */
	taken: number;
}

/** The operations whose results an amend reuses: asks, commands, reads, and artifact publications. */
export const CACHEABLE_OPS: readonly string[] = ["ask", "run", "glob", "read", "grep", "git", "artifact"];

/**
 * Groups the entries of a journal by key, in the order they were recorded. Only the operations whose
 * results are worth reusing are indexed, `ops` when it is given and `CACHEABLE_OPS` otherwise: a
 * notification or a phase marker is made again by the script itself.
 */
export function buildCacheIndex(entries: readonly JournalEntry[], ops: Iterable<string> = CACHEABLE_OPS): CacheIndex {
	const wanted = new Set(ops);
	const groups = new Map<string, KeyGroup>();
	for (const entry of entries) {
		if (!wanted.has(entry.op)) continue;
		const group = groups.get(entry.key);
		if (group === undefined) groups.set(entry.key, { entries: [entry], taken: 0 });
		else group.entries.push(entry);
	}
	return {
		take(key) {
			const group = groups.get(key);
			if (group === undefined) return undefined;
			const entry = group.entries[group.taken];
			if (entry === undefined) return undefined;
			group.taken++;
			return entry;
		},
	};
}

/** What `ReplayPlan.claim` hands back: a recorded result, and when it may be delivered. */
export interface ReplayClaim {
	/** The recorded result that answers the call. */
	entry: JournalEntry;
	/** Resolves when every result recorded before `entry` has been delivered, which is when `entry` itself may be. */
	ready: Promise<void>;
}

/** The entries of one key: their positions in recorded order, with the cursors that keep the scans of `claim` and `markDelivered` off the positions they passed. */
interface KeyEntries {
	positions: number[];
	/** Positions before this one are claimed or delivered, so `claim` scans from here. */
	scanned: number;
	/** Positions before this one are delivered, so `markDelivered` scans from here. */
	delivered: number;
}

/**
 * The delivery order of a resume.
 *
 * The sandbox applies results strictly in the order the host numbers them, and a replay has to
 * number them as they were recorded. So a call that matches a recorded result claims it: the result
 * may be delivered once everything recorded before it is delivered, even when the script made this
 * call first, as it does when two branches run in parallel. A call that matches nothing is live.
 *
 * After delivering, the driver reports the key with `markDelivered`, which lets the next claims
 * through. The entries are indexed by their key once, and both methods scan a key's positions from
 * where they stopped last time, so a resume of a journal with thousands of entries never reads the
 * whole journal per call.
 */
export class ReplayPlan {
	private readonly entries: JournalEntry[];
	private readonly claimed: boolean[];
	private readonly delivered: boolean[];
	private deliveredCount = 0;
	/** The positions of the entries of each key, in recorded order, with the cursors of the scans. */
	private readonly byKey = new Map<string, KeyEntries>();
	/** What the claims that wait for their predecessors resolve with, by the position each waits for. */
	private readonly waiting: Array<Array<() => void> | undefined>;
	/** Everything before this position is delivered: the frontier a waiting claim is let through at. */
	private frontier = 0;
	/** Positions before this one have had the claims that wait for them resolved already. */
	private resolvedThrough = 0;

	/** The entries are used as given; a journal read with `parseJournal` or `Journal.open` is in recorded order. */
	constructor(entries: readonly JournalEntry[]) {
		this.entries = [...entries];
		this.claimed = entries.map(() => false);
		this.delivered = entries.map(() => false);
		this.waiting = entries.map(() => undefined);
		for (const [index, entry] of this.entries.entries()) {
			const group = this.byKey.get(entry.key);
			if (group === undefined) this.byKey.set(entry.key, { positions: [index], scanned: 0, delivered: 0 });
			else group.positions.push(index);
		}
	}

	/** How many results the journal recorded. */
	get total(): number {
		return this.entries.length;
	}

	/** Whether every recorded result has been delivered. */
	get drained(): boolean {
		return this.deliveredCount === this.entries.length;
	}

	/**
	 * The first recorded result that was not taken and has the key, to answer a call with;
	 * `undefined` when the call has to run live.
	 */
	claim(key: string): ReplayClaim | undefined {
		const group = this.byKey.get(key);
		if (group === undefined) return undefined;
		const { positions } = group;
		let at = group.scanned;
		while (at < positions.length && (this.claimed[positions[at]] || this.delivered[positions[at]])) at++;
		group.scanned = at;
		if (at >= positions.length) return undefined;
		const index = positions[at];
		this.claimed[index] = true;
		return { entry: this.entries[index], ready: this.readyAfter(index) };
	}

	/**
	 * Reports that the first recorded result with the key that is still undelivered was delivered.
	 * Returns whether there was one.
	 */
	markDelivered(key: string): boolean {
		const group = this.byKey.get(key);
		if (group === undefined) return false;
		const { positions } = group;
		let at = group.delivered;
		while (at < positions.length && this.delivered[positions[at]]) at++;
		group.delivered = at;
		if (at >= positions.length) return false;
		this.delivered[positions[at]] = true;
		this.deliveredCount++;
		// A claim is let through by the results recorded before it and by no other: over the frontier
		// everything is delivered, so the claims it reached are ready now.
		while (this.frontier < this.delivered.length && this.delivered[this.frontier]) this.frontier++;
		for (let position = this.resolvedThrough; position <= this.frontier && position < this.waiting.length; position++) {
			const resolve = this.waiting[position];
			this.waiting[position] = undefined;
			if (resolve !== undefined) for (const one of resolve) one();
		}
		this.resolvedThrough = this.frontier + 1;
		return true;
	}

	/**
	 * The key of the recorded result that is next in order and still undelivered: the one a diverged
	 * replay failed to ask for. `undefined` when the journal is drained.
	 */
	expectedKey(): string | undefined {
		return this.entries[this.firstUndelivered()]?.key;
	}

	/**
	 * Whether the recorded result that is next in order is still waiting for a call to claim it. No
	 * delivery can move the replay forward until one does, so a script that has asked for everything
	 * it is going to ask for and left this result unclaimed has diverged from the journal.
	 */
	waitingForCall(): boolean {
		const index = this.firstUndelivered();
		return index !== -1 && !this.claimed[index];
	}

	/** The position of the first recorded result that is not delivered, or `-1`. The frontier moves only in `markDelivered`, where alone a result is delivered. */
	private firstUndelivered(): number {
		return this.frontier < this.entries.length ? this.frontier : -1;
	}

	/** A promise that resolves once every result recorded before `index` is delivered. */
	private readyAfter(index: number): Promise<void> {
		// Over the frontier everything is delivered, so a claim there waits for nothing.
		if (index <= this.frontier) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const waiting = this.waiting[index];
			if (waiting === undefined) this.waiting[index] = [resolve];
			else waiting.push(resolve);
		});
	}
}
