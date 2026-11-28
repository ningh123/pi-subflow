import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	appendUsageRow,
	parseUsageLedger,
	planRepair,
	readUsageLedger,
	repairLedger,
	writeLedger,
} from "../integration/ledger.ts";
import { type UsageRow, usageRowOf } from "../integration/usage.ts";
import { usageLedgerPath, workflowRoot } from "../store/paths.ts";

const SESSION = "session-1";

let root = "";

before(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-subflow-ledger-"));
});

after(async () => {
	await rm(root, { recursive: true, force: true });
});

/** A row as the driver writes one for a settled ask. `input` tells two rows of one ask apart. */
function row(askId: string, at = 1_000, input = 100): UsageRow {
	return usageRowOf(
		{
			runId: "wf-0123456789ab",
			askId,
			agent: "reviewer",
			agentKey: "n-reviewer-2d70999a",
			label: "Review the tests",
			phase: "Review",
			model: "anthropic/claude-sonnet-4-5",
			provider: "anthropic",
			usage: { input, output: 20, cacheRead: 800, cacheWrite: 64, cost: 0.01, turns: 1 },
			state: "done",
			sessionFile: "sessions/n-reviewer-2d70999a.jsonl",
			cwd: "/work/proj",
		},
		{ sessionId: SESSION, at },
	);
}

/** The text of a row as the ledger holds it. */
function line(askId: string, at = 1_000, input = 100): string {
	return JSON.stringify(row(askId, at, input));
}

/** Makes a directory for a test and returns the path of its ledger, holding `text` when one is given. */
async function ledger(name: string, text?: string): Promise<string> {
	const dir = join(root, name);
	await mkdir(dir, { recursive: true });
	const path = usageLedgerPath(workflowRoot(dir, ""));
	assert.equal(path, join(dir, "subflow", "usage.jsonl"));
	if (text !== undefined) {
		await mkdir(join(dir, "subflow"), { recursive: true });
		await writeFile(path, text);
	}
	return path;
}

/** A row with one field changed, as JSON text. */
function changed(askId: string, field: string, value: unknown): string {
	return JSON.stringify({ ...row(askId), [field]: value });
}

describe("parseUsageLedger", () => {
	it("reads the rows in the order they were written", () => {
		const read = parseUsageLedger(`${line("ask-1")}\n${line("ask-2", 2_000)}\n`);
		assert.deepEqual(read, { rows: [row("ask-1"), row("ask-2", 2_000)], corrupt: [], partial: false });
	});

	it("is an empty ledger for an empty text", () => {
		assert.deepEqual(parseUsageLedger(""), { rows: [], corrupt: [], partial: false });
	});

	it("ignores a partial last line, which is what a process that died while writing leaves", () => {
		assert.deepEqual(
			parseUsageLedger(line("ask-1")),
			{ rows: [], corrupt: [], partial: true },
			"a file that is one partial line",
		);
		assert.deepEqual(parseUsageLedger(`${line("ask-1")}\n${line("ask-2").slice(0, 12)}`), {
			rows: [row("ask-1")],
			corrupt: [],
			partial: true,
		});
	});

	it("counts a corrupt line, names it, and keeps the rows around it", () => {
		const broken = [
			"{ not json",
			"42",
			"null",
			"[]",
			changed("ask-x", "version", 2),
			changed("ask-x", "usage", { input: "many" }),
			changed("ask-x", "billed", "yes"),
		];
		const read = parseUsageLedger(`${[line("ask-1"), ...broken, line("ask-2")].join("\n")}\n`);
		assert.deepEqual(read.rows, [row("ask-1"), row("ask-2")], "a corrupt line refuses nothing but itself");
		assert.equal(read.corrupt.length, broken.length, "every corrupt line is counted");
		assert.match(read.corrupt[0] ?? "", /^line 2 is not JSON: /);
		assert.equal(read.corrupt[1], "line 3 is not an object");
		assert.equal(read.corrupt[2], "line 4 is not an object");
		assert.equal(read.corrupt[3], "line 5 is not an object");
		assert.equal(read.corrupt[4], "line 6: version is not 1");
		assert.equal(read.corrupt[5], "line 7: usage is not a usage");
		assert.equal(read.corrupt[6], "line 8: billed is not true or false");
	});

	it("refuses as corrupt every field of a row that is wrong, naming the field", () => {
		const wrong: [string, unknown, string][] = [
			["at", "yesterday", "at is not a finite number"],
			["at", Number.NaN, "at is not a finite number"],
			["sessionId", "", "sessionId is not a text"],
			["runId", 7, "runId is not a text"],
			["askId", undefined, "askId is not a text"],
			["agent", 7, "agent is not a text"],
			["agentKey", null, "agentKey is not a text"],
			["phase", 7, "phase is not a text"],
			["cwd", undefined, "cwd is not a text"],
			["state", "", "state is not a text"],
			["state", undefined, "state is not a text"],
			["label", 7, "label is not a text"],
			["model", 7, "model is not a text"],
			["provider", {}, "provider is not a text"],
			["sessionFile", false, "sessionFile is not a text"],
			["usage", undefined, "usage is not a usage"],
			["usage", { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, cost: 1 }, "usage is not a usage"],
			[
				"usage",
				{ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, cost: 1, turns: Number.POSITIVE_INFINITY },
				"usage is not a usage",
			],
			["billed", undefined, "billed is not true or false"],
			["billed", 1, "billed is not true or false"],
		];
		for (const [field, value, problem] of wrong) {
			const read = parseUsageLedger(`${changed("ask-1", field, value)}\n`);
			assert.deepEqual(read.rows, [], `${field}: ${JSON.stringify(value)}`);
			assert.deepEqual(read.corrupt, [`line 1: ${problem}`], `${field}: ${JSON.stringify(value)}`);
		}
	});

	it("takes a row that leaves out every field it may leave out", () => {
		const { label, model, provider, sessionFile, ...bare } = row("ask-1");
		const read = parseUsageLedger(`${JSON.stringify(bare)}\n`);
		assert.deepEqual(read.rows, [bare]);
		assert.deepEqual(read.corrupt, []);
	});

	it("passes over a line that holds nothing", () => {
		const read = parseUsageLedger(`\n${line("ask-1")}\n\n   \n${line("ask-2")}\n\n`);
		assert.deepEqual(read.rows, [row("ask-1"), row("ask-2")]);
		assert.deepEqual(read.corrupt, []);
		assert.equal(read.partial, false);
	});

	it("keeps a field it does not know, so that a repair writes it back", () => {
		const read = parseUsageLedger(`${JSON.stringify({ ...row("ask-1"), future: { note: "kept" } })}\n`);
		assert.deepEqual((read.rows[0] as unknown as { future: unknown }).future, { note: "kept" });
		assert.deepEqual(read.corrupt, []);
	});
});

describe("readUsageLedger", () => {
	it("reads an empty ledger where there is no file", async () => {
		assert.deepEqual(await readUsageLedger(join(root, "no-such-dir", "usage.jsonl")), {
			rows: [],
			corrupt: [],
			partial: false,
		});
	});

	it("reads a file as parseUsageLedger reads its text", async () => {
		const path = await ledger("read", `${line("ask-1")}\nbroken\n${line("ask-2").slice(0, 8)}`);
		const read = await readUsageLedger(path);
		assert.deepEqual(read.rows, [row("ask-1")]);
		assert.equal(read.corrupt.length, 1);
		assert.equal(read.partial, true);
	});

	it("throws what the file system reports when the file cannot be read", async () => {
		const path = await ledger("unreadable");
		await mkdir(path, { recursive: true });
		await assert.rejects(readUsageLedger(path), { code: "EISDIR" });
		await assert.rejects(appendUsageRow(path, row("ask-1")), { code: "EISDIR" });
		await assert.rejects(repairLedger(path, [row("ask-1")]), { code: "EISDIR" });
	});
});

describe("appendUsageRow", () => {
	it("creates the file with the row as one line where there is none", async () => {
		const path = await ledger("create");
		await appendUsageRow(path, row("ask-1"));
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n`);
	});

	it("appends a line and rewrites nothing", async () => {
		const path = await ledger("append", `${line("ask-1")}\n`);
		const before = await stat(path);
		await appendUsageRow(path, row("ask-2", 2_000));
		const after = await stat(path);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2", 2_000)}\n`);
		assert.equal(after.ino, before.ino, "the same file is written to, not a new one renamed over it");
	});

	it("writes one line per append, in the order of the appends", async () => {
		const path = await ledger("several");
		await appendUsageRow(path, row("ask-1"));
		await appendUsageRow(path, row("ask-2"));
		await appendUsageRow(path, row("ask-3"));
		assert.deepEqual((await readUsageLedger(path)).rows, [row("ask-1"), row("ask-2"), row("ask-3")]);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2")}\n${line("ask-3")}\n`);
	});

	it("starts a new line after a partial last line instead of gluing the row to it", async () => {
		const path = await ledger("after-partial", `${line("ask-1")}\n{"version":1,"at":1`);
		await appendUsageRow(path, row("ask-2"));
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n{"version":1,"at":1\n${line("ask-2")}\n`);
		const read = await readUsageLedger(path);
		assert.deepEqual(read.rows, [row("ask-1"), row("ask-2")], "the new row is whole");
		assert.equal(read.corrupt.length, 1, "what the crash left is now a line that is not JSON");
		assert.equal(read.partial, false);
	});

	it("leaves nothing behind but the file", async () => {
		const path = await ledger("clean-append");
		await appendUsageRow(path, row("ask-1"));
		assert.deepEqual(await readdir(join(root, "clean-append", "subflow")), ["usage.jsonl"]);
	});

	it("refuses a row that is not a row and writes nothing", async () => {
		const path = await ledger("refused");
		const notARow = { ...row("ask-1"), billed: "yes", usage: undefined } as unknown as UsageRow;
		await assert.rejects(appendUsageRow(path, notARow), {
			name: "TypeError",
			message: /"ask-1" is not written: usage is not a usage/,
		});
		await assert.rejects(stat(path), { code: "ENOENT" });
	});

	it("refuses a row that is not a row without touching what the file holds", async () => {
		const path = await ledger("refused-full", `${line("ask-1")}\n`);
		await assert.rejects(appendUsageRow(path, { ...row("ask-2"), version: 2 } as unknown as UsageRow), TypeError);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n`);
	});

	it("refuses a number that JSON cannot write, which would leave a corrupt line behind", async () => {
		const path = await ledger("refused-numbers");
		await assert.rejects(appendUsageRow(path, { ...row("ask-1"), at: Number.NaN }), {
			name: "TypeError",
			message: /at is not a finite number/,
		});
		const endless = row("ask-1");
		endless.usage.cost = Number.POSITIVE_INFINITY;
		await assert.rejects(appendUsageRow(path, endless), { name: "TypeError", message: /usage is not a usage/ });
		await assert.rejects(stat(path), { code: "ENOENT" });
	});
});

describe("repairLedger", () => {
	it("rewrites the file without its corrupt lines and its partial last line", async () => {
		const path = await ledger("corrupt", `${line("ask-1")}\nnot json\n${line("ask-2")}\n${line("ask-3").slice(0, 10)}`);
		assert.deepEqual(await repairLedger(path), { rows: 2, corrupt: 1, duplicates: 0, added: 0, rewritten: true });
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2")}\n`);
		assert.deepEqual(await readUsageLedger(path), { rows: [row("ask-1"), row("ask-2")], corrupt: [], partial: false });
	});

	it("keeps the newest of two rows for an ask, whichever was written last", async () => {
		const later = await ledger("duplicate-later", `${line("ask-1", 1_000)}\n${line("ask-2")}\n${line("ask-1", 2_000)}\n`);
		assert.deepEqual(await repairLedger(later), { rows: 2, corrupt: 0, duplicates: 1, added: 0, rewritten: true });
		assert.equal(await readFile(later, "utf8"), `${line("ask-1", 2_000)}\n${line("ask-2")}\n`);
		const earlier = await ledger("duplicate-earlier", `${line("ask-1", 2_000)}\n${line("ask-2")}\n${line("ask-1", 1_000)}\n`);
		await repairLedger(earlier);
		assert.equal(await readFile(earlier, "utf8"), `${line("ask-1", 2_000)}\n${line("ask-2")}\n`);
	});

	it("keeps the row that comes later of two with the same time", async () => {
		const path = await ledger(
			"duplicate-same-time",
			`${line("ask-1", 1_000, 100)}\n${line("ask-2")}\n${line("ask-1", 1_000, 50)}\n`,
		);
		await repairLedger(path);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1", 1_000, 50)}\n${line("ask-2")}\n`);
	});

	it("adds the rows it is given for asks the ledger lacks", async () => {
		const path = await ledger("add", `${line("ask-1")}\n`);
		assert.deepEqual(await repairLedger(path, [row("ask-2", 2_000)]), {
			rows: 2,
			corrupt: 0,
			duplicates: 0,
			added: 1,
			rewritten: true,
		});
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2", 2_000)}\n`);
	});

	it("keeps the row the ledger holds against an older addition for the same ask, and takes a newer one", async () => {
		const older = await ledger("older-addition", `${line("ask-1", 2_000)}\n`);
		assert.deepEqual(await repairLedger(older, [row("ask-1", 1_000)]), {
			rows: 1,
			corrupt: 0,
			duplicates: 1,
			added: 0,
			rewritten: true,
		});
		assert.equal(await readFile(older, "utf8"), `${line("ask-1", 2_000)}\n`);
		const newer = await ledger("newer-addition", `${line("ask-1", 1_000)}\n`);
		assert.deepEqual(await repairLedger(newer, [row("ask-1", 2_000)]), {
			rows: 1,
			corrupt: 0,
			duplicates: 1,
			added: 1,
			rewritten: true,
		});
		assert.equal(await readFile(newer, "utf8"), `${line("ask-1", 2_000)}\n`);
	});

	it("leaves a clean file as it is", async () => {
		const path = await ledger("clean", `${line("ask-1")}\n${line("ask-2")}\n`);
		const before = await stat(path);
		assert.deepEqual(await repairLedger(path), { rows: 2, corrupt: 0, duplicates: 0, added: 0, rewritten: false });
		const after = await stat(path);
		assert.equal(after.ino, before.ino);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2")}\n`);
	});

	it("writes no file where there is none and nothing to add", async () => {
		const path = await ledger("nothing");
		assert.deepEqual(await repairLedger(path), { rows: 0, corrupt: 0, duplicates: 0, added: 0, rewritten: false });
		await assert.rejects(stat(path), { code: "ENOENT" });
		assert.deepEqual(await readdir(join(root, "nothing")), [], "and no directory is made");
	});

	it("creates the file from the additions where there is none", async () => {
		const path = await ledger("created");
		assert.deepEqual(await repairLedger(path, [row("ask-1"), row("ask-2")]), {
			rows: 2,
			corrupt: 0,
			duplicates: 0,
			added: 2,
			rewritten: true,
		});
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2")}\n`);
	});

	it("leaves one addition of two for the same ask, the newer", async () => {
		const path = await ledger("duplicate-additions");
		assert.deepEqual(await repairLedger(path, [row("ask-1", 2_000), row("ask-1", 1_000)]), {
			rows: 1,
			corrupt: 0,
			duplicates: 1,
			added: 1,
			rewritten: true,
		});
		assert.equal(await readFile(path, "utf8"), `${line("ask-1", 2_000)}\n`);
	});

	it("empties a file whose every line is corrupt", async () => {
		const path = await ledger("all-corrupt", "garbage\n[1, 2]\n");
		assert.deepEqual(await repairLedger(path), { rows: 0, corrupt: 2, duplicates: 0, added: 0, rewritten: true });
		assert.equal(await readFile(path, "utf8"), "");
	});

	it("cuts a partial last line off a file that is otherwise clean", async () => {
		const path = await ledger("partial", `${line("ask-1")}\n${line("ask-2").slice(0, 5)}`);
		assert.deepEqual(await repairLedger(path), { rows: 1, corrupt: 0, duplicates: 0, added: 0, rewritten: true });
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n`);
	});

	it("writes back every field a row was written with", async () => {
		const future = JSON.stringify({ ...row("ask-1"), future: { note: "kept" } });
		const path = await ledger("future-field", `${future}\n`);
		await repairLedger(path, [row("ask-2")]);
		assert.equal(await readFile(path, "utf8"), `${future}\n${line("ask-2")}\n`);
	});

	it("leaves nothing behind but the file", async () => {
		const path = await ledger("clean-repair", `${line("ask-1")}\nbroken\n`);
		await repairLedger(path);
		assert.deepEqual(await readdir(join(root, "clean-repair", "subflow")), ["usage.jsonl"]);
	});

	it("refuses an addition that is not a row and touches nothing", async () => {
		const path = await ledger("refused-addition", `${line("ask-1")}\n`);
		await assert.rejects(repairLedger(path, [row("ask-2"), { ...row("ask-3"), state: 7 } as unknown as UsageRow]), {
			name: "TypeError",
			message: /"ask-3" is not a row: state is not a text/,
		});
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n`);
	});

	it("refuses an addition with a number that JSON cannot write and touches nothing", async () => {
		const path = await ledger("refused-addition-number", `${line("ask-1")}\n`);
		await assert.rejects(repairLedger(path, [row("ask-2"), { ...row("ask-3"), at: Number.NaN }]), {
			name: "TypeError",
			message: /"ask-3" is not a row: at is not a finite number/,
		});
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n`);
	});

	it("puts right what a crash and an append left behind", async () => {
		const path = await ledger("crash", `${line("ask-1")}\n${line("ask-2").slice(0, 20)}`);
		await appendUsageRow(path, row("ask-3"));
		const read = await readUsageLedger(path);
		assert.equal(read.corrupt.length, 1);
		await repairLedger(path, [row("ask-2")]);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-3")}\n${line("ask-2")}\n`);
	});

	it("prunes the rows that `keep` refuses, as the rows of a run the retention deleted, and leaves the others in their order", async () => {
		const other = changed("ask-3", "runId", "wf-baaaaaaaaaaa");
		const path = await ledger("prune", `${line("ask-1")}\n${other}\n${line("ask-2", 2_000)}\n`);
		const keep = (row: UsageRow): boolean => row.runId === "wf-0123456789ab";
		assert.deepEqual(await repairLedger(path, [], { keep }), { rows: 2, corrupt: 0, duplicates: 0, added: 0, rewritten: true });
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2", 2_000)}\n`);

		// Nothing to prune leaves the file as it is, as does the option left out.
		const whole = await ledger("prune-nothing", `${line("ask-1")}\n`);
		assert.deepEqual(await repairLedger(whole, [], { keep: () => true }), {
			rows: 1,
			corrupt: 0,
			duplicates: 0,
			added: 0,
			rewritten: false,
		});
		const untold = await ledger("prune-untold", `${line("ask-1")}\n${other}\n`);
		assert.deepEqual(await repairLedger(untold), { rows: 2, corrupt: 0, duplicates: 0, added: 0, rewritten: false });
	});

	it("takes an addition only for an ask the ledger lacks when asked, and leaves the row the ledger wrote itself", async () => {
		const path = await ledger("only-missing", `${line("ask-1", 1_000, 100)}\n`);
		// What the record of the run holds for the ask, read at a later time: nothing is missing, and nothing is rewritten.
		const kept = await repairLedger(path, [row("ask-1", 2_000, 100)], { onlyMissing: true });
		assert.deepEqual(kept, { rows: 1, corrupt: 0, duplicates: 0, added: 0, rewritten: false });
		assert.equal(await readFile(path, "utf8"), `${line("ask-1", 1_000, 100)}\n`);
		// Left out, the newer addition is a duplicate that stays, as ever.
		assert.deepEqual(await repairLedger(path, [row("ask-1", 2_000, 100)]), {
			rows: 1,
			corrupt: 0,
			duplicates: 1,
			added: 1,
			rewritten: true,
		});
		assert.equal(await readFile(path, "utf8"), `${line("ask-1", 2_000, 100)}\n`);

		// An ask the ledger lacks is added, beside one it has.
		const hole = await ledger("hole", `${line("ask-1")}\n`);
		assert.deepEqual(await repairLedger(hole, [row("ask-1", 2_000, 100), row("ask-2", 2_000)], { onlyMissing: true }), {
			rows: 2,
			corrupt: 0,
			duplicates: 0,
			added: 1,
			rewritten: true,
		});
		assert.equal(await readFile(hole, "utf8"), `${line("ask-1")}\n${line("ask-2", 2_000)}\n`);
	});

	it("prunes and adds in one pass, as a session start does", async () => {
		const other = changed("ask-3", "runId", "wf-baaaaaaaaaaa");
		const path = await ledger("pass", `${line("ask-1")}\n${other}\nnot json\n`);
		assert.deepEqual(
			await repairLedger(path, [row("ask-1", 2_000, 100), row("ask-2", 2_000)], {
				keep: (row) => row.runId === "wf-0123456789ab",
				onlyMissing: true,
			}),
			{
				rows: 2,
				corrupt: 1,
				duplicates: 0,
				added: 1,
				rewritten: true,
			},
		);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2", 2_000)}\n`);
	});
});

describe("planRepair and writeLedger", () => {
	it("plan from what was read and write what was planned, so that a file is parsed once", async () => {
		const path = await ledger("plan", `${line("ask-1")}\n{"partial":`);
		const read = await readUsageLedger(path);
		const plan = planRepair(read, [row("ask-2")]);
		assert.deepEqual(plan, {
			rows: [row("ask-1"), row("ask-2")],
			pruned: 0,
			repair: { rows: 2, corrupt: 0, duplicates: 0, added: 1, rewritten: true },
		});
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n{"partial":`, "planning touches nothing");
		await writeLedger(path, plan.rows);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2")}\n`);

		// What a pass leaves is planned again from itself without a change, as a file that stood still is.
		const again = planRepair({ rows: plan.rows, corrupt: [], partial: false }, [row("ask-2")], { onlyMissing: true });
		assert.equal(again.repair.rewritten, false);
		assert.equal(again.pruned, 0);
	});

	it("says how many rows a plan prunes, and plans nothing where there is no file", () => {
		const other = changed("ask-3", "runId", "wf-baaaaaaaaaaa");
		const plan = planRepair(parseUsageLedger(`${line("ask-1")}\n${other}\n`), [], {
			keep: (row) => row.runId === "wf-0123456789ab",
		});
		assert.equal(plan.pruned, 1);
		assert.deepEqual(plan.rows, [row("ask-1")]);
		const empty = planRepair(parseUsageLedger(""), []);
		assert.deepEqual(empty, { rows: [], pruned: 0, repair: { rows: 0, corrupt: 0, duplicates: 0, added: 0, rewritten: false } });
	});

	it("refuses an addition that is not a row before planning anything", () => {
		assert.throws(() => planRepair(parseUsageLedger(""), [{ ...row("ask-2"), usage: "none" } as unknown as UsageRow]), {
			name: "TypeError",
			message: /"ask-2" is not a row: usage is not a usage/,
		});
	});

	it("writes the ledger where there is no directory yet, as one line per row", async () => {
		const dir = join(root, "written");
		const path = usageLedgerPath(workflowRoot(dir, ""));
		await writeLedger(path, [row("ask-1"), row("ask-2")]);
		assert.equal(await readFile(path, "utf8"), `${line("ask-1")}\n${line("ask-2")}\n`);
	});
});
