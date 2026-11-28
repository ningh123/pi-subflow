import assert from "node:assert/strict";
import { type FileHandle, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { buildCacheIndex, Journal, type JournalEntry, parseJournal, type ReplayClaim, ReplayPlan } from "../runtime/journal.ts";

let root = "";

before(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-subflow-journal-"));
});

after(async () => {
	await rm(root, { recursive: true, force: true });
});

/** The path of the journal of a test, so that no two tests share a file. */
const pathOf = (name: string): string => join(root, `${name}.jsonl`);

/** The time every entry of these tests was ready. */
const NOW = 1_000;

/** An entry without its sequence number, as the driver hands it to `append`. */
function result(key: string, extra: Partial<Omit<JournalEntry, "seq" | "key">> = {}): Omit<JournalEntry, "seq"> {
	return { now: NOW, op: "log", key, outcome: { ok: true, value: null }, ...extra };
}

/** The text of an entry of a journal file. */
function line(seq: number, key = `k${seq}`, fields: Record<string, unknown> = {}): string {
	return JSON.stringify({ seq, now: NOW, op: "log", key, outcome: { ok: true, value: null }, ...fields });
}

/** An entry as `parseJournal` reads it back. */
function recorded(seq: number, key = `k${seq}`, op = "log"): JournalEntry {
	return { seq, now: NOW, op, key, outcome: { ok: true, value: null } };
}

describe("parseJournal", () => {
	it("reads the entries of a journal in order", () => {
		const parsed = parseJournal(`${line(1)}\n${line(2, "k2", { op: "ask", meta: { agent: "scout" } })}\n`);
		assert.equal(parsed.problem, undefined);
		assert.deepEqual(parsed.entries, [recorded(1), { ...recorded(2), op: "ask", meta: { agent: "scout" } }]);
	});

	it("starts empty from an empty text", () => {
		assert.deepEqual(parseJournal(""), { entries: [] });
	});

	it("ignores a partial last line, which is what a process that died while writing leaves", () => {
		assert.deepEqual(parseJournal(line(1)), { entries: [] }, "a file that is one partial line holds nothing");
		assert.deepEqual(parseJournal(`${line(1)}\n${line(2).slice(0, 12)}`), { entries: [recorded(1)] });
	});

	it("refuses a journal whose sequence numbers are not 1..n", () => {
		const refuses = (text: string, expected: string): void => {
			const parsed = parseJournal(text);
			assert.equal(parsed.entries.length, 0, "nothing of a refused journal is handed out");
			assert.match(parsed.problem ?? "", new RegExp(expected));
		};
		// Every text ends with its line break: a last line without one is a partial line and is not read.
		refuses(`${line(1)}\n${line(3)}\n`, "seq 3 where 2 was expected");
		refuses(`${line(2)}\n`, "seq 2 where 1 was expected");
		refuses(`${line(1)}\n${line(2)}\n${line(2)}\n`, "seq 2 where 3 was expected");
		refuses(`${line(2)}\n${line(1)}\n`, "seq 2 where 1 was expected");
		refuses(`${line(0)}\n`, "seq is not a whole number from 1");
		refuses(`${line(1.5)}\n`, "seq is not a whole number from 1");
	});

	it("refuses a line that is not JSON or not an entry", () => {
		const refuses = (text: string, expected: string): void => {
			assert.match(parseJournal(text).problem ?? "", new RegExp(expected));
		};
		refuses(`${line(1)}\n{\n`, "line 2 that is not JSON");
		refuses("null\n", "line 1 that is not an object");
		refuses("[]\n", "line 1 that is not an object");
		refuses(`${line(1)}\n\n`, "empty line at line 2");
		refuses(`${JSON.stringify({ seq: 1, now: 1, op: "log", outcome: { ok: true } })}\n`, "line 1 where key is not a text");
		refuses(`${line(1, "k1", { now: "yesterday" })}\n`, "now is not a finite number");
		refuses(`${line(1, "k1", { op: "" })}\n`, "op is not a text");
		refuses(`${line(1, "k1", { outcome: { ok: false } })}\n`, "outcome is not an outcome");
		refuses(`${line(1, "k1", { outcome: { ok: "yes" } })}\n`, "outcome is not an outcome");
		refuses(`${line(1, "k1", { outcome: { ok: false, message: "nope", code: 7 } })}\n`, "outcome is not an outcome");
		refuses(`${line(1, "k1", { meta: [] })}\n`, "meta is not an object");
	});

	it("reads every outcome the driver writes", () => {
		const outcomes = [
			{ ok: true },
			{ ok: true, value: [1, "two", null] },
			{ ok: false, message: "The subagent gave up." },
			{ ok: false, message: "The answer does not match the schema.", code: "ResultValidation" },
		];
		const text = outcomes
			.map((outcome, at) => JSON.stringify({ seq: at + 1, now: 5, op: "ask", key: `k${at}`, outcome }))
			.join("\n");
		const parsed = parseJournal(`${text}\n`);
		assert.equal(parsed.problem, undefined);
		assert.deepEqual(
			parsed.entries.map((entry) => entry.outcome),
			outcomes,
		);
		assert.equal(
			parsed.entries[0]?.outcome.ok && parsed.entries[0].outcome.value,
			undefined,
			"a value left out reads as undefined",
		);
	});
});

describe("Journal", () => {
	it("starts empty where there is no file and appends one line per result", async () => {
		const path = pathOf("fresh");
		const journal = await Journal.open(path);
		try {
			assert.deepEqual(journal.entries, []);
			const first = await journal.append(result("k1"));
			assert.deepEqual(first, recorded(1, "k1"));
			const second = await journal.append(result("k2", { op: "ask", meta: { agent: "scout" } }));
			assert.equal(second.seq, 2);
			assert.deepEqual(journal.entries, [first, second]);
			assert.equal(await readFile(path, "utf8"), `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
		} finally {
			await journal.close();
		}
	});

	it("reads back what a journal holds when it is opened again, and goes on where it stopped", async () => {
		const path = pathOf("again");
		const first = await Journal.open(path);
		const appended = [
			await first.append(result("k1", { op: "ask", meta: { agent: "scout", usage: { turns: 2 } } })),
			await first.append(result("k2", { op: "run", outcome: { ok: false, message: "It timed out.", code: "WorldError" } })),
			await first.append(result("k3", { op: "read", outcome: { ok: true, value: "the text of a file" } })),
		];
		await first.close();

		const second = await Journal.open(path);
		try {
			assert.deepEqual(second.entries, appended);
			const next = await second.append(result("k4"));
			assert.equal(next.seq, 4);
			assert.equal(second.entries.length, 4);
		} finally {
			await second.close();
		}
		assert.deepEqual(parseJournal(await readFile(path, "utf8")).entries.length, 4);
	});

	it("ignores the partial last line of the file it opens and appends after the last whole line", async () => {
		const path = pathOf("partial");
		await writeFile(path, `${line(1)}\n${line(2).slice(0, 15)}`);
		const journal = await Journal.open(path);
		try {
			assert.deepEqual(journal.entries, [recorded(1)]);
			const next = await journal.append(result("k9", { now: 9 }));
			assert.equal(next.seq, 2, "the partial line is not an entry");
		} finally {
			await journal.close();
		}
		const parsed = parseJournal(await readFile(path, "utf8"));
		assert.equal(parsed.problem, undefined);
		assert.deepEqual(
			parsed.entries.map((entry) => entry.key),
			["k1", "k9"],
		);
	});

	it("refuses to open a journal whose sequence numbers are not 1..n", async () => {
		const path = pathOf("torn");
		await writeFile(path, `${line(1)}\n${line(3)}\n`);
		await assert.rejects(Journal.open(path), /cannot be used: .*seq 3 where 2 was expected/);
	});

	it("writes appends that are made out of order in the order they were made", async () => {
		const path = pathOf("out-of-order");
		const journal = await Journal.open(path);
		const count = 50;
		try {
			const appends = Array.from({ length: count }, (_, at) => journal.append(result(`k${at}`, { meta: { at } })));
			for (const append of [...appends].reverse()) await append;
			assert.deepEqual(
				journal.entries.map((entry) => [entry.seq, entry.meta?.at]),
				Array.from({ length: count }, (_, at) => [at + 1, at]),
			);
		} finally {
			await journal.close();
		}
		const parsed = parseJournal(await readFile(path, "utf8"));
		assert.deepEqual(
			parsed.entries.map((entry) => entry.meta?.at),
			Array.from({ length: count }, (_, at) => at),
		);
	});

	it("records an entry only once its line is written", async () => {
		const journal = await Journal.open(pathOf("recorded"));
		try {
			const pending = journal.append(result("k1"));
			assert.equal(journal.entries.length, 0);
			await pending;
			assert.equal(journal.entries.length, 1);
		} finally {
			await journal.close();
		}
	});

	it("rejects an entry that has no JSON, without using a sequence number, and goes on appending", async () => {
		const journal = await Journal.open(pathOf("no-json"));
		try {
			await assert.rejects(journal.append(result("k1", { outcome: { ok: true, value: 1n } })), TypeError);
			const loop: Record<string, unknown> = {};
			loop.itself = loop;
			await assert.rejects(journal.append(result("k2", { meta: loop })), TypeError);
			const next = await journal.append(result("k3"));
			assert.equal(next.seq, 1);
			assert.equal(journal.entries.length, 1);
		} finally {
			await journal.close();
		}
	});

	it("stops appending once a write failed, so that a torn line stays the last one", async () => {
		const path = pathOf("failed-write");
		const journal = await Journal.open(path);
		await journal.append(result("k1"));
		// The file is closed under the journal to make its next write fail.
		await (journal as unknown as { handle: FileHandle }).handle.close();
		await assert.rejects(journal.append(result("k2")));
		await assert.rejects(journal.append(result("k3")), /stopped after a write failed/);
		await assert.rejects(journal.flush(), /stopped after a write failed/);
		assert.deepEqual(journal.entries, [recorded(1)]);
		await assert.rejects(journal.close(), /stopped after a write failed/);
		assert.equal(parseJournal(await readFile(path, "utf8")).entries.length, 1);
	});

	it("flush leaves every line so far in the file", async () => {
		const path = pathOf("flush");
		const journal = await Journal.open(path);
		await Promise.all([journal.append(result("k1")), journal.append(result("k2"))]);
		await journal.flush();
		assert.deepEqual(
			parseJournal(await readFile(path, "utf8")).entries.map((entry) => entry.key),
			["k1", "k2"],
		);
		await journal.close();
	});

	it("refuses to append once it is closed, and closing it twice is harmless", async () => {
		const journal = await Journal.open(pathOf("closed"));
		await journal.append(result("k1"));
		await journal.close();
		await journal.close();
		await journal.flush();
		await assert.rejects(journal.append(result("k2")), /is closed/);
		assert.equal(journal.entries.length, 1);
	});
});

describe("buildCacheIndex", () => {
	const entries = [
		recorded(1, "k1", "ask"),
		recorded(2, "k2", "run"),
		recorded(3, "k1", "ask"),
		recorded(4, "k3", "log"),
		recorded(5, "k4", "read"),
		recorded(6, "k5", "phase"),
		recorded(7, "k6", "artifact"),
	];

	it("hands out each recorded entry once, in the order they were recorded", () => {
		const cache = buildCacheIndex(entries);
		assert.equal(cache.take("k1"), entries[0]);
		assert.equal(cache.take("k1"), entries[2]);
		assert.equal(cache.take("k1"), undefined);
		assert.equal(cache.take("k2"), entries[1]);
		assert.equal(cache.take("k2"), undefined);
	});

	it("answers undefined for a key that was never recorded", () => {
		assert.equal(buildCacheIndex(entries).take("elsewhere"), undefined);
	});

	it("indexes the asks, the commands, the reads, and the publications, and nothing else", () => {
		const cache = buildCacheIndex(entries);
		assert.equal(cache.take("k3"), undefined, "a message is not reused");
		assert.equal(cache.take("k5"), undefined, "a phase marker is not reused");
		assert.equal(cache.take("k4"), entries[4]);
		assert.equal(cache.take("k6"), entries[6]);
	});

	it("takes the operations to index from the caller", () => {
		const cache = buildCacheIndex(entries, ["log"]);
		assert.equal(cache.take("k3"), entries[3]);
		assert.equal(cache.take("k1"), undefined);
		assert.equal(buildCacheIndex(entries, []).take("k1"), undefined);
	});
});

describe("ReplayPlan", () => {
	/** Three recorded results: two reaches of one call and another between them. */
	const entries = [recorded(1, "kA", "ask"), recorded(2, "kB", "run"), recorded(3, "kA", "ask")];

	it("answers undefined when the journal is empty", () => {
		const plan = new ReplayPlan([]);
		assert.equal(plan.drained, true);
		assert.equal(plan.expectedKey(), undefined);
		assert.equal(plan.waitingForCall(), false);
		assert.equal(plan.claim("kA"), undefined);
	});

	it("has the first recorded result ready at once", async () => {
		const plan = new ReplayPlan(entries);
		const claim = plan.claim("kA");
		assert.ok(claim);
		assert.equal(claim.entry, entries[0]);
		await claim.ready;
		assert.equal(plan.drained, false);
	});

	it("does not make a later recorded entry ready until the one before it is delivered", async () => {
		const plan = new ReplayPlan(entries);
		const claim = plan.claim("kB");
		assert.ok(claim);
		let ready = false;
		void claim.ready.then(() => (ready = true));
		await Promise.resolve();
		assert.equal(ready, false);
		plan.markDelivered("kA");
		await claim.ready;
		assert.equal(ready, true);
	});

	it("leaves a call live whose key was never recorded", () => {
		const plan = new ReplayPlan(entries);
		assert.equal(plan.claim("kZ"), undefined);
		assert.equal(plan.drained, false);
		assert.equal(plan.expectedKey(), "kA");
	});

	it("lets a claim made before an earlier one wait for it, as two branches run in parallel", async () => {
		const plan = new ReplayPlan(entries);
		const later = plan.claim("kB");
		const earlier = plan.claim("kA");
		assert.ok(later && earlier);
		let ready = false;
		void later.ready.then(() => (ready = true));
		await Promise.resolve();
		assert.equal(ready, false, "the result recorded second waits for the first");
		plan.markDelivered("kA");
		await later.ready;
	});

	it("hands the reaches of one key their recorded results in order", async () => {
		const plan = new ReplayPlan(entries);
		const first = plan.claim("kA");
		const other = plan.claim("kB");
		const second = plan.claim("kA");
		assert.ok(first && other && second);
		assert.equal(second.entry, entries[2]);
		let ready = false;
		void second.ready.then(() => (ready = true));
		plan.markDelivered("kA");
		await Promise.resolve();
		assert.equal(ready, false, "the second reach waits for the result recorded between");
		plan.markDelivered("kB");
		await second.ready;
	});

	it("is drained once every recorded result is delivered, and not before", () => {
		const plan = new ReplayPlan(entries);
		plan.claim("kA");
		assert.equal(plan.drained, false);
		assert.equal(plan.markDelivered("kA"), true);
		assert.equal(plan.drained, false);
		plan.markDelivered("kB");
		assert.equal(plan.drained, false);
		plan.markDelivered("kA");
		assert.equal(plan.drained, true);
		assert.equal(plan.expectedKey(), undefined);
	});

	it("names the recorded result that is next in order and still undelivered", () => {
		const plan = new ReplayPlan(entries);
		assert.equal(plan.expectedKey(), "kA");
		plan.markDelivered("kA");
		assert.equal(plan.expectedKey(), "kB");
		plan.markDelivered("kB");
		assert.equal(plan.expectedKey(), "kA", "the second reach of kA is still owed");
		plan.markDelivered("kA");
		assert.equal(plan.expectedKey(), undefined);
	});

	it("says whether the next recorded result still waits for a call to claim it", () => {
		const plan = new ReplayPlan(entries);
		assert.equal(plan.waitingForCall(), true);
		plan.claim("kA");
		assert.equal(plan.waitingForCall(), false);
		plan.markDelivered("kA");
		assert.equal(plan.waitingForCall(), true, "nothing has asked for kB yet");
		plan.claim("kB");
		assert.equal(plan.waitingForCall(), false);
		plan.markDelivered("kB");
		assert.equal(plan.waitingForCall(), true, "the second reach of kA is not claimed");
	});

	it("answers whether a key had a recorded result left to deliver", () => {
		const plan = new ReplayPlan(entries);
		assert.equal(plan.markDelivered("kZ"), false);
		assert.equal(plan.markDelivered("kB"), true);
		assert.equal(plan.markDelivered("kB"), false);
		assert.equal(plan.total, 3);
	});

	it("keeps claims and deliveries in recorded order over many interleaved keys", async () => {
		const keys = ["kA", "kB", "kC"];
		const many = Array.from({ length: 90 }, (_, at) => recorded(at + 1, keys[at % keys.length] ?? "kA", "ask"));
		const plan = new ReplayPlan(many);
		// Branches of a parallel script claim in any order: every reach takes the next result of its key.
		const claims = many.map((entry) => plan.claim(entry.key));
		assert.ok(
			claims.every((claim) => claim !== undefined),
			"every recorded result is claimed once",
		);
		assert.deepEqual(
			claims.map((claim) => claim?.entry),
			many,
			"each reach is handed its own recorded result, in the order the key was recorded",
		);
		assert.equal(plan.claim("kA"), undefined, "nothing is claimed twice");
		// The replay delivers in the order the results were recorded, whatever order the claims came in.
		for (const [at, claim] of claims.entries()) {
			assert.ok(claim);
			await claim.ready;
			assert.equal(plan.markDelivered(many[at]?.key ?? ""), true);
			assert.equal(plan.expectedKey(), many[at + 1]?.key, "the result recorded next is the one still owed");
		}
		assert.equal(plan.drained, true);
		assert.equal(plan.expectedKey(), undefined);
		assert.equal(plan.waitingForCall(), false);
	});

	it("holds the claims past a gap in the deliveries until the gap itself is delivered", async () => {
		// Six recorded results, of which a parallel replay claims five and leaves the fourth out: its
		// calls claim around the gap, and deliver past it, before the gap is ever asked for.
		const entries = [
			recorded(1, "kA", "ask"),
			recorded(2, "kB", "run"),
			recorded(3, "kC", "read"),
			recorded(4, "kD", "ask"),
			recorded(5, "kE", "run"),
			recorded(6, "kF", "read"),
		];
		const plan = new ReplayPlan(entries);
		const claimed: ReplayClaim[] = [];
		for (const key of ["kA", "kB", "kC", "kE", "kF"]) {
			const claim = plan.claim(key);
			assert.ok(claim, `the key ${key} has a recorded result left to claim`);
			claimed.push(claim);
		}
		const [first, second, third, fifth, sixth] = claimed;
		await first.ready;
		assert.equal(plan.expectedKey(), "kA");
		assert.equal(plan.waitingForCall(), false, "the result next in order was asked for, and only waits for its turn");

		plan.markDelivered("kA");
		await second.ready;
		plan.markDelivered("kB");
		await third.ready;
		plan.markDelivered("kC");
		assert.equal(plan.waitingForCall(), true, "the result at the gap is the one no call has asked for yet");

		// The gap holds the frontier: the claims past it wait, and the gap is what the replay owes,
		// however much was delivered behind it.
		let fifthReady = false;
		void fifth.ready.then(() => (fifthReady = true));
		let sixthReady = false;
		void sixth.ready.then(() => (sixthReady = true));
		await Promise.resolve();
		assert.equal(fifthReady, false, "a claim past the gap waits for the gap, not for its own predecessors");
		assert.equal(sixthReady, false);
		assert.equal(plan.expectedKey(), "kD");

		// Delivering a result past the gap moves nothing: the claim of that very result waits for the gap too.
		plan.markDelivered("kE");
		await Promise.resolve();
		assert.equal(fifthReady, false);
		assert.equal(plan.expectedKey(), "kD", "the gap is next in order even though a later result was delivered");

		// The gap fills, and everything past it comes ready at once. The claim at the gap itself waits
		// only for what was recorded before it, which is delivered already.
		const atGap = plan.claim("kD");
		assert.ok(atGap);
		await atGap.ready;
		plan.markDelivered("kD");
		await fifth.ready;
		await sixth.ready;
		assert.equal(plan.expectedKey(), "kF", "only the last result is owed now");
		plan.markDelivered("kF");
		assert.equal(plan.drained, true);
		assert.equal(plan.expectedKey(), undefined);
		assert.equal(plan.waitingForCall(), false);
	});
});
