import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { compileScript } from "../compiler/index.ts";
import type { CompiledScript } from "../compiler/types.ts";
import { sha256Hex } from "../runtime/keys.ts";
import { allocateWorktree } from "../runtime/worktrees.ts";
import { gitStatus } from "../runtime/world.ts";
import {
	compiledPath,
	effectivePath,
	originalPath,
	projectDir,
	runDirPath,
	runJsonPath,
	runsDir as runsDirectoryOf,
	workflowRoot,
} from "../store/paths.ts";
import {
	applyResumePolicy,
	applyRetention,
	createRun,
	discardRun,
	listRuns,
	markSuperseded,
	type RunListing,
	readRun,
	writeRun,
} from "../store/runs.ts";
import type { HoleRecord, RunRecord, RunStatus, StepRecord, StepState, WorktreeRecord } from "../types.ts";

/** Changing what stands in a directory needs a privilege that a test run does not have everywhere. */
const cannotChangePermissions = process.platform === "win32" || process.getuid?.() === 0;

const RUN_ID = "wf-0123456789ab";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A fixed "now", so that no age depends on when the tests run. */
const NOW = Date.parse("2026-11-24T12:00:00.000Z");

/** A time `ms` before now, as a record writes it. */
function ago(ms: number): string {
	return new Date(NOW - ms).toISOString();
}

/** The id of the run number `index` of a test. */
function idOf(index: number): string {
	return `wf-${String(index).padStart(12, "0")}`;
}

const SCRIPT =
	'phase("Review")\nconst review = await agent(undefined, "You review code.").ask("Review the changes.");\nreturn review;\n';

/** Ids that are not a single name: empty, a dot, and a few that hold a path. */
const NOT_A_NAME = ["", ".", "..", "../escape", "/etc", "a/b", "a\\b", "a\0b"];

const directories: string[] = [];

/** The script of the tests, compiled once. */
let script: CompiledScript;

/** The id of a process that has exited. */
let deadPid = 0;

before(async () => {
	const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
	await new Promise<void>((resolve) => child.on("exit", () => resolve()));
	deadPid = child.pid ?? 0;
	assert.notEqual(deadPid, 0);

	const result = await compileScript({ text: SCRIPT, path: "/virtual/review.ts" }, "run");
	assert.ok(result.ok, `the script of the tests did not compile: ${JSON.stringify(result.ok ? undefined : result.diagnostics)}`);
	script = result.script;
});

after(async () => {
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-runs-"));
	directories.push(dir);
	return dir;
}

/** The runs directory of a project in a temporary root; the directory itself is not made. */
async function runsDirectory(): Promise<string> {
	return runsDirectoryOf(projectDir(workflowRoot(await temporary(), ""), "key-1"));
}

/** A record as a driver makes one when a run is created: every field a record must have, with `changes` over it. */
function makeRun(changes: Partial<RunRecord> = {}): RunRecord {
	const record: RunRecord = {
		version: 1,
		id: RUN_ID,
		name: "Review the checkout",
		status: "completed",
		createdAt: ago(3 * DAY),
		startedAt: ago(3 * DAY),
		endedAt: ago(3 * DAY - 300_000),
		cwd: "/work/proj",
		sessionId: "session-1",
		ownerPid: deadPid,
		scriptPath: "/work/proj/drafts/review-wf-0123456789ab.workflow.ts",
		originalPath: "",
		effectivePath: "",
		scriptHash: "",
		source: { kind: "script" },
		options: { maxConcurrency: 8, mcp: false },
		limits: {},
		worktreeAgents: [],
		spawns: 1,
		pausedMs: 0,
		phases: [],
		phaseStates: [],
		steps: [],
		agents: [],
		logs: [],
		reports: [],
		artifacts: [],
		holes: [],
		questions: [],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		notified: [],
		...changes,
	};
	// A run that is still going has not ended, whatever time it was stopped at before it was resumed.
	if (record.status === "running" || record.status === "paused") delete record.endedAt;
	return record;
}

/** The files a run starts with for the compiled script of the tests. */
function files(): { original: string; compiled: CompiledScript } {
	return { original: SCRIPT, compiled: script };
}

/** Puts a record on the disk by hand, in the directory of its id, without going through the store. */
async function putRun(
	runsDir: string,
	changes: Partial<RunRecord> = {},
): Promise<{ record: RunRecord; dir: string; path: string }> {
	const record = makeRun(changes);
	const dir = runDirPath(runsDir, record.id);
	await mkdir(dir, { recursive: true });
	const path = runJsonPath(dir);
	await writeFile(path, `${JSON.stringify(record)}\n`);
	return { record, dir, path };
}

/** A record with a log line that makes its JSON long, so that writing it takes the file system many steps. */
function longRecord(record: RunRecord): RunRecord {
	return { ...record, logs: [{ at: NOW, phase: "Review", message: "a log line that makes the record long. ".repeat(50_000) }] };
}

/** A shallow copy of a record, of a step, or of a hole without the keys named, for comparing what else a change left as it was. */
function without(record: object, keys: string[]): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...record };
	for (const key of keys) delete copy[key];
	return copy;
}

/** The size of the JSON of a record as the store writes it. */
function sizeOf(record: RunRecord): number {
	return Buffer.byteLength(`${JSON.stringify(record)}\n`);
}

/**
 * Looks at the size of `path` while `writing` is under way, and returns every size that was seen,
 * `-1` for a look that found no file. The looking ends when the write has ended, well or badly, so
 * that a write that never makes its file fails the test instead of hanging it.
 */
async function sizesWhile(path: string, writing: Promise<unknown>): Promise<number[]> {
	let ended = false;
	void writing.then(
		() => (ended = true),
		() => (ended = true),
	);
	const sizes: number[] = [];
	while (!ended) {
		try {
			sizes.push((await stat(path)).size);
		} catch (error) {
			assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
			sizes.push(-1);
		}
	}
	await writing;
	return sizes;
}

/** Sets the time of the last write of the record of a run to `ms` before now, as a dead owner leaves no other time. */
async function writtenAgo(runsDir: string, id: string, ms: number): Promise<void> {
	const time = (NOW - ms) / 1000;
	await utimes(runJsonPath(runDirPath(runsDir, id)), time, time);
}

/** The text of every record under a runs directory, by id. */
async function texts(runsDir: string): Promise<Record<string, string>> {
	const found: Record<string, string> = {};
	for (const entry of await readdir(runsDir, { withFileTypes: true })) {
		if (entry.isDirectory()) found[entry.name] = (await readFile(runJsonPath(join(runsDir, entry.name)), "utf8")) ?? "";
	}
	return found;
}

/** The ids of the directories under a directory, sorted; none when the directory is not there. */
async function entriesOf(dir: string): Promise<string[]> {
	try {
		return (await readdir(dir)).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function gitIn(dir: string, args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A git repository with an identity and one commit. */
async function repository(): Promise<string> {
	const workspace = await temporary();
	gitIn(workspace, ["init", "-q"]);
	gitIn(workspace, ["config", "user.name", "Workflow Test"]);
	gitIn(workspace, ["config", "user.email", "workflow@example.com"]);
	gitIn(workspace, ["config", "commit.gpgsign", "false"]);
	await writeFile(join(workspace, "base.txt"), "base\n");
	gitIn(workspace, ["add", "-A"]);
	gitIn(workspace, ["commit", "-q", "-m", "initial commit"]);
	return workspace;
}

function exists(dir: string, ref: string): boolean {
	try {
		gitIn(dir, ["rev-parse", "--verify", "--quiet", ref]);
		return true;
	} catch {
		return false;
	}
}

describe("createRun", () => {
	it("makes the directory of the run with run.json, original.ts, effective.ts, and compiled.json", async () => {
		const runsDir = await runsDirectory();
		const record = makeRun();
		const created = await createRun(runsDir, record, files());
		// The record given is the record of the run: it is completed with where the run lives.
		assert.equal(created, record);
		const dir = runDirPath(runsDir, record.id);
		assert.deepEqual(await entriesOf(dir), ["compiled.json", "effective.ts", "original.ts", "run.json"]);
		assert.equal(await readFile(originalPath(dir), "utf8"), SCRIPT);
		// Until a fill, the effective script is the script the run started with.
		assert.equal(await readFile(effectivePath(dir), "utf8"), SCRIPT);
		assert.deepEqual(JSON.parse(await readFile(compiledPath(dir), "utf8")), script);
		assert.deepEqual(JSON.parse(await readFile(runJsonPath(dir), "utf8")), record);
		assert.equal(record.originalPath, originalPath(dir));
		assert.equal(record.effectivePath, effectivePath(dir));
		assert.equal(record.scriptHash, sha256Hex(SCRIPT));
		assert.equal(record.scriptHash, script.scriptHash);
	});

	it("gives the run the effective script of an amend, which is not the script it started with", async () => {
		const runsDir = await runsDirectory();
		const effective = `${SCRIPT}// a fill spliced in after the review\n`;
		await createRun(runsDir, makeRun(), { original: SCRIPT, effective, compiled: script });
		const dir = runDirPath(runsDir, RUN_ID);
		assert.equal(await readFile(originalPath(dir), "utf8"), SCRIPT);
		assert.equal(await readFile(effectivePath(dir), "utf8"), effective);
	});

	it("makes a record that readRun reads back as it was written", async () => {
		const runsDir = await runsDirectory();
		const record = makeRun({
			importedFrom: "wf-ba9876543210",
			pausedAt: NOW - 1000,
			result: { value: { approved: true, files: ["a.ts", "b.ts"] } },
			worktreeAgents: ["n-worker-1a2b3c4d"],
		});
		await createRun(runsDir, record, files());
		assert.deepEqual(await readRun(runsDir, RUN_ID), record);
	});

	it("keeps the arguments a run was created with, reads a record that has none, and refuses arguments that are no object", async () => {
		const runsDir = await runsDirectory();
		const args = { task: "review", options: { strict: true }, tries: [1, 2] };
		const withArgs = makeRun({ args });
		await createRun(runsDir, withArgs, files());
		assert.deepEqual((await readRun(runsDir, RUN_ID))?.args, args, "the arguments are read back with the record");
		assert.deepEqual(JSON.parse(await readFile(runJsonPath(runDirPath(runsDir, RUN_ID)), "utf8")), withArgs);

		const plain = makeRun({ id: idOf(1) });
		await createRun(runsDir, plain, files());
		assert.deepEqual(await readRun(runsDir, idOf(1)), plain, "a record written without arguments is as valid as before");
		assert.equal(Object.hasOwn(plain, "args"), false);

		for (const bad of [[], "none", 7]) {
			const shown = JSON.stringify(bad).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			await assert.rejects(
				createRun(runsDir, makeRun({ id: idOf(2), args: bad as unknown as Record<string, unknown> }), files()),
				new RegExp(`its args is ${shown}, not an object`),
			);
		}
		await assert.rejects(stat(runDirPath(runsDir, idOf(2))));
	});

	it("refuses an id that is not a single name and makes nothing", async () => {
		const runsDir = await runsDirectory();
		for (const id of NOT_A_NAME) {
			await assert.rejects(createRun(runsDir, { ...makeRun(), id }, files()), /run id/, JSON.stringify(id));
		}
		await assert.rejects(stat(runsDir));
	});

	it("refuses a compiled script that was not built from the script, and makes nothing", async () => {
		const runsDir = await runsDirectory();
		const another = { ...script, scriptHash: sha256Hex('phase("Another")\nawait world.run("ls");\n') };
		await assert.rejects(createRun(runsDir, makeRun(), { original: SCRIPT, compiled: another }), /hashes differ/);
		await assert.rejects(stat(runsDir));
	});

	it("refuses a record that is not one readRun reads back, and makes nothing", async () => {
		const runsDir = await runsDirectory();
		await assert.rejects(
			createRun(runsDir, { ...makeRun(), status: "runnin" as RunStatus }, files()),
			/cannot be written: its status is "runnin"/,
		);
		await assert.rejects(createRun(runsDir, { ...makeRun(), version: 2 as 1 }, files()), /cannot be written: .*version 2/);
		await assert.rejects(
			createRun(runsDir, { ...makeRun(), steps: undefined as unknown as [] }, files()),
			/cannot be written: it has no steps/,
		);
		await assert.rejects(stat(runsDir));
	});

	it("refuses a record without JSON before it makes anything", async () => {
		const runsDir = await runsDirectory();
		const loop: Record<string, unknown> = {};
		loop.self = loop;
		await assert.rejects(createRun(runsDir, { ...makeRun(), result: { value: loop } }, files()), TypeError);
		await assert.rejects(stat(runsDir));
	});

	it("refuses to make a run where a directory stands already, and leaves what is in it", async () => {
		const runsDir = await runsDirectory();
		const dir = runDirPath(runsDir, RUN_ID);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "keep.txt"), "keep");
		await assert.rejects(createRun(runsDir, makeRun(), files()), (error: Error) => {
			assert.match(error.message, /A directory is already at/);
			assert.ok(error.message.includes(dir));
			return true;
		});
		assert.equal(await readFile(join(dir, "keep.txt"), "utf8"), "keep");
		// The refusal comes before anything is made: not even the directory runs are made in is there.
		assert.deepEqual(await entriesOf(runsDir), [RUN_ID]);
	});

	it("refuses to make a run where an empty directory stands already, which the move into place would replace in silence", async () => {
		const runsDir = await runsDirectory();
		const dir = runDirPath(runsDir, RUN_ID);
		await mkdir(dir, { recursive: true });
		await assert.rejects(createRun(runsDir, makeRun(), files()), /A directory is already at/);
		assert.equal(await readRun(runsDir, RUN_ID), undefined);
		assert.deepEqual(await entriesOf(dir), []);
		assert.deepEqual(await entriesOf(join(runsDir, ".new")), []);
	});

	it("leaves nothing behind when a file of the run cannot be written", async () => {
		const runsDir = await runsDirectory();
		const notText = 7 as unknown as string;
		await assert.rejects(createRun(runsDir, makeRun(), { original: SCRIPT, effective: notText, compiled: script }));
		assert.deepEqual(await entriesOf(runsDir), [".new"]);
		assert.deepEqual(await entriesOf(join(runsDir, ".new")), []);
		assert.equal(await readRun(runsDir, RUN_ID), undefined);
	});

	it("never shows a run half made to a pass over the runs", async () => {
		const runsDir = await runsDirectory();
		const records = Array.from({ length: 16 }, (_, index) => makeRun({ id: idOf(index) }));
		let looking = true;
		const passes: RunListing[] = [];
		const looker = (async () => {
			while (looking) passes.push(await listRuns(runsDir));
		})();
		await Promise.all(records.map((record) => createRun(runsDir, record, files())));
		looking = false;
		await looker;
		// Every pass saw whole runs only: a directory without a record would have been returned as damaged.
		assert.ok(passes.length > 0, "no pass over the runs was made while the runs were made");
		for (const pass of passes) assert.deepEqual(pass.damaged, []);
		const last = await listRuns(runsDir);
		assert.deepEqual(last.damaged, []);
		assert.equal(last.runs.length, records.length);
	});
});

describe("readRun", () => {
	it("is undefined when no run by that id has a record", async () => {
		const runsDir = await runsDirectory();
		assert.equal(await readRun(runsDir, RUN_ID), undefined);
		await mkdir(runDirPath(runsDir, RUN_ID), { recursive: true });
		assert.equal(await readRun(runsDir, RUN_ID), undefined);
	});

	it("refuses an id that is not a single name", async () => {
		const runsDir = await runsDirectory();
		for (const id of NOT_A_NAME) {
			await assert.rejects(readRun(runsDir, id), /run id/, JSON.stringify(id));
		}
	});

	it("throws, naming the run and the reason, for a record that cannot be used", async () => {
		const runsDir = await runsDirectory();
		const { dir } = await putRun(runsDir);
		const completed = makeRun();
		const cases: [what: string, text: string, reason: RegExp][] = [
			["text that is not JSON", "{not json", /its run\.json holds no JSON/],
			["an empty file", "", /its run\.json holds no JSON/],
			["an array", "[]", /its run\.json is not the record of a run: it is not an object/],
			["an object without the fields of a record", "{}", /it is written in version undefined/],
			["a record of another version", JSON.stringify({ ...completed, version: 2 }), /it is written in version 2/],
			["a status that is not one of a run", JSON.stringify({ ...completed, status: "done" }), /its status is "done"/],
			["a stop reason that is not one", JSON.stringify({ ...completed, stopReason: "later" }), /its stop reason is "later"/],
			["a field that is not there", JSON.stringify({ ...completed, agents: undefined }), /it has no agents/],
			["a field of another type", JSON.stringify({ ...completed, ownerPid: "123" }), /its ownerPid is "123", not a number/],
			["a number that is not one", JSON.stringify({ ...completed, spawns: null }), /its spawns is null, not a number/],
			[
				"a time that is not a date",
				JSON.stringify({ ...completed, createdAt: "yesterday" }),
				/its createdAt is "yesterday", not a date/,
			],
			[
				"a source of a kind there is not",
				JSON.stringify({ ...completed, source: { kind: "snippet" } }),
				/its source is of the kind "snippet"/,
			],
			["a start time that is not a date", JSON.stringify({ ...completed, startedAt: 7 }), /its startedAt is 7, not a date/],
			["a source that is not an object", JSON.stringify({ ...completed, source: "script" }), /its source is not an object/],
			[
				"a source whose name is not a text",
				JSON.stringify({ ...completed, source: { kind: "script", name: 7 } }),
				/the name of its source is not a text/,
			],
			["an array where an object belongs", JSON.stringify({ ...completed, usage: [] }), /its usage is \[\], not an object/],
			["arguments that are no object", JSON.stringify({ ...completed, args: "none" }), /its args is "none", not an object/],
			["an object where a list belongs", JSON.stringify({ ...completed, logs: {} }), /its logs is \{\}, not a list/],
			["a list of another kind", JSON.stringify({ ...completed, notified: "none" }), /its notified is "none", not a list/],
		];
		for (const [what, text, reason] of cases) {
			await writeFile(runJsonPath(dir), text);
			await assert.rejects(readRun(runsDir, RUN_ID), (error: Error) => {
				assert.match(error.message, new RegExp(`^The run "${RUN_ID}" cannot be used: `), what);
				assert.match(error.message, reason, what);
				return true;
			});
		}
	});

	it("throws for a record that names another run than the directory it is in", async () => {
		const runsDir = await runsDirectory();
		// The record of one run copied into the directory of another is nobody's run.
		await putRun(runsDir);
		await writeFile(runJsonPath(runDirPath(runsDir, RUN_ID)), JSON.stringify(makeRun({ id: "wf-ba9876543210" })));
		await assert.rejects(readRun(runsDir, RUN_ID), /cannot be used: its run\.json names the run "wf-ba9876543210"/);
	});

	it("throws for a record that cannot be read at all", async () => {
		const runsDir = await runsDirectory();
		await mkdir(join(runDirPath(runsDir, RUN_ID), "run.json"), { recursive: true });
		await assert.rejects(readRun(runsDir, RUN_ID), /cannot be used: its run\.json cannot be read/);
	});

	it("reads a record that leaves out every optional field", async () => {
		const runsDir = await runsDirectory();
		const { path } = await putRun(runsDir, { startedAt: undefined, endedAt: undefined, error: undefined });
		const text = await readFile(path, "utf8");
		for (const field of ["startedAt", "endedAt", "error"]) assert.ok(!text.includes(field), `the record has no ${field}`);
		assert.deepEqual(await readRun(runsDir, RUN_ID), JSON.parse(text));
	});
});

describe("writeRun", () => {
	it("replaces the record with the new one, in a new file that takes the name", async () => {
		const runsDir = await runsDirectory();
		const record = makeRun({ status: "running" });
		await createRun(runsDir, record, files());
		const path = runJsonPath(runDirPath(runsDir, RUN_ID));
		const before = await stat(path);
		record.status = "completed";
		record.endedAt = ago(HOUR);
		record.logs.push({ at: NOW, phase: "Review", message: "done" });
		await writeRun(runsDir, record);
		// Written in one step: the new content is a new file that was renamed over the old one.
		assert.notEqual((await stat(path)).ino, before.ino);
		assert.deepEqual(await readRun(runsDir, RUN_ID), record);
	});

	it("a reader never sees half of a record while it is rewritten", async () => {
		const runsDir = await runsDirectory();
		const record = makeRun({ status: "running" });
		await createRun(runsDir, record, files());
		const path = runJsonPath(runDirPath(runsDir, RUN_ID));
		const oldSize = (await stat(path)).size;
		const long = longRecord(record);
		const newSize = sizeOf(long);
		assert.ok(newSize > oldSize * 100, "the new record is long enough to be written in many steps");
		const sizes = await sizesWhile(path, writeRun(runsDir, long));
		// Every look found the whole old record or the whole new one, never a part of either.
		assert.ok(sizes.length > 1, "the reader looked more than once while the record was written");
		assert.deepEqual(
			sizes.filter((size) => size !== oldSize && size !== newSize),
			[],
		);
		assert.deepEqual(await readRun(runsDir, RUN_ID), long);
	});

	it("a write that cannot be made leaves the old record, and no other file", { skip: cannotChangePermissions }, async () => {
		const runsDir = await runsDirectory();
		const record = makeRun();
		await createRun(runsDir, record, files());
		const dir = runDirPath(runsDir, RUN_ID);
		await chmod(dir, 0o500);
		try {
			await assert.rejects(writeRun(runsDir, longRecord(record)));
			assert.deepEqual(await readRun(runsDir, RUN_ID), record);
			assert.deepEqual(await entriesOf(dir), ["compiled.json", "effective.ts", "original.ts", "run.json"]);
		} finally {
			await chmod(dir, 0o700);
		}
	});

	it("refuses a record that readRun would refuse, and leaves the old record", async () => {
		const runsDir = await runsDirectory();
		const record = makeRun();
		await createRun(runsDir, record, files());
		await assert.rejects(
			writeRun(runsDir, { ...record, status: "finished" as RunStatus }),
			/cannot be written: its status is "finished"/,
		);
		await assert.rejects(
			writeRun(runsDir, { ...record, holes: "none" as unknown as [] }),
			/cannot be written: its holes is "none", not a list/,
		);
		await assert.rejects(writeRun(runsDir, { ...record, id: "" }), /run id/);
		assert.deepEqual(await readRun(runsDir, RUN_ID), record);
	});

	it("refuses a record without JSON, and leaves the old record", async () => {
		const runsDir = await runsDirectory();
		const record = makeRun();
		await createRun(runsDir, record, files());
		const loop: Record<string, unknown> = {};
		loop.self = loop;
		await assert.rejects(writeRun(runsDir, { ...record, result: { value: loop } }), TypeError);
		assert.deepEqual(await readRun(runsDir, RUN_ID), record);
	});

	it("does not make the directory of a run that is not there", async () => {
		const runsDir = await runsDirectory();
		await assert.rejects(writeRun(runsDir, makeRun()), { code: "ENOENT" });
		await assert.rejects(stat(runsDir));
	});
});

describe("listRuns", () => {
	it("lists the runs newest first, whatever order their directories are in", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { id: idOf(2), createdAt: ago(2 * DAY), endedAt: ago(2 * DAY) });
		await putRun(runsDir, { id: idOf(0), createdAt: ago(5 * DAY), endedAt: ago(5 * DAY) });
		await putRun(runsDir, { id: idOf(1), createdAt: ago(HOUR), endedAt: ago(HOUR) });
		assert.deepEqual(
			(await listRuns(runsDir)).runs.map((run) => run.id),
			[idOf(1), idOf(2), idOf(0)],
		);
	});

	it("lists the runs that are running or paused before the settled ones, each group newest first", async () => {
		const runsDir = await runsDirectory();
		const made: [status: RunStatus, hours: number][] = [
			["completed", 7],
			["errored", 2],
			["paused", 4],
			["stopped", 1],
			["superseded", 5],
			["running", 9],
		];
		for (const [index, [status, hours]] of made.entries()) {
			await putRun(runsDir, { id: idOf(index), status, createdAt: ago(hours * HOUR), endedAt: ago(hours * HOUR) });
		}
		assert.deepEqual(
			(await listRuns(runsDir)).runs.map((run) => run.status),
			["paused", "running", "stopped", "errored", "superseded", "completed"],
		);
	});

	it("keeps the order of two runs made at the same moment by their id", async () => {
		const runsDir = await runsDirectory();
		for (const id of ["wf-cccccccccccc", "wf-aaaaaaaaaaaa", "wf-bbbbbbbbbbbb"]) {
			await putRun(runsDir, { id, createdAt: ago(HOUR), endedAt: ago(HOUR) });
		}
		assert.deepEqual(
			(await listRuns(runsDir)).runs.map((run) => run.id),
			["wf-aaaaaaaaaaaa", "wf-bbbbbbbbbbbb", "wf-cccccccccccc"],
		);
	});

	it("returns a directory without a usable record as damaged, with its reason, and leaves it out of the runs", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { id: idOf(0) });
		await mkdir(runDirPath(runsDir, idOf(1)), { recursive: true });
		await putRun(runsDir, { id: idOf(2) });
		await writeFile(join(runDirPath(runsDir, idOf(2)), "original.ts"), SCRIPT);
		await rm(runJsonPath(runDirPath(runsDir, idOf(2))));
		await putRun(runsDir, { id: idOf(3) });
		await writeFile(runJsonPath(runDirPath(runsDir, idOf(3))), "{not json");
		await putRun(runsDir, { id: idOf(4) });
		await writeFile(runJsonPath(runDirPath(runsDir, idOf(4))), "{}");
		await putRun(runsDir, { id: idOf(5) });
		await writeFile(runJsonPath(runDirPath(runsDir, idOf(5))), JSON.stringify(makeRun({ id: idOf(5), version: 2 as 1 })));
		// The record of the run number 0 copied into the directory of the run number 6.
		await putRun(runsDir, { id: idOf(6) });
		await writeFile(runJsonPath(runDirPath(runsDir, idOf(6))), JSON.stringify(makeRun({ id: idOf(0) })));
		await mkdir(join(runDirPath(runsDir, idOf(7)), "run.json"), { recursive: true });

		const listing = await listRuns(runsDir);
		const reasons: Record<string, string> = {};
		for (const damaged of listing.damaged) {
			assert.equal(damaged.path, runDirPath(runsDir, damaged.id));
			reasons[damaged.id] = damaged.reason;
		}
		assert.deepEqual(Object.keys(reasons).sort(), [1, 2, 3, 4, 5, 6, 7].map(idOf).sort());
		assert.match(reasons[idOf(1)], /it holds no run\.json/);
		assert.match(reasons[idOf(2)], /it holds no run\.json/);
		assert.match(reasons[idOf(3)], /its run\.json holds no JSON/);
		assert.match(reasons[idOf(4)], /it is written in version undefined/);
		assert.match(reasons[idOf(5)], /it is written in version 2/);
		assert.match(reasons[idOf(6)], /its run\.json names the run "wf-000000000000"/);
		assert.match(reasons[idOf(7)], /its run\.json cannot be read/);
		assert.deepEqual(
			listing.runs.map((run) => run.id),
			[idOf(0)],
		);
	});

	it("never looks into the directory runs are made in, so what a creation that did not finish left there is no damaged run", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir);
		await mkdir(join(runsDir, ".new", "4242.9f1c2a3b4c5d"), { recursive: true });
		await writeFile(join(runsDir, ".new", "4242.9f1c2a3b4c5d", "run.json"), "{not json");
		const listing = await listRuns(runsDir);
		assert.deepEqual(
			listing.runs.map((run) => run.id),
			[RUN_ID],
		);
		assert.deepEqual(listing.damaged, []);
	});

	it("ignores an entry of the runs directory that is not a directory", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir);
		await writeFile(join(runsDir, ".DS_Store"), "finder");
		await writeFile(join(runsDir, idOf(1)), "a file where a directory should be");
		const listing = await listRuns(runsDir);
		assert.deepEqual(
			listing.runs.map((run) => run.id),
			[RUN_ID],
		);
		assert.deepEqual(listing.damaged, []);
	});

	it("is empty when the runs directory is not there, and when a file stands where it should be", async () => {
		const runsDir = await runsDirectory();
		assert.deepEqual(await listRuns(runsDir), { runs: [], damaged: [] });
		const root = await temporary();
		await writeFile(join(root, "runs"), "not a directory");
		assert.deepEqual(await listRuns(join(root, "runs")), { runs: [], damaged: [] });
	});

	it("throws when the runs directory cannot be listed", async () => {
		await assert.rejects(listRuns("a\0b"), TypeError);
	});
});

describe("markSuperseded", () => {
	it("marks the run superseded on the disk and changes nothing else", async () => {
		const runsDir = await runsDirectory();
		const record = makeRun({ status: "stopped", stopReason: "user" });
		await putRun(runsDir, record);
		const marked = await markSuperseded(runsDir, RUN_ID);
		assert.deepEqual(marked, { ...record, status: "superseded" });
		// What the run stopped with is not wiped out by the amend that replaced it.
		assert.equal(marked.stopReason, "user");
		assert.equal(marked.endedAt, record.endedAt);
		assert.deepEqual(await readRun(runsDir, RUN_ID), marked);
	});

	it("is nothing more to a run that is superseded already", async () => {
		const runsDir = await runsDirectory();
		const record = makeRun({ status: "superseded" });
		await putRun(runsDir, record);
		const marked = await markSuperseded(runsDir, RUN_ID);
		assert.deepEqual(marked, record);
		assert.deepEqual(await readRun(runsDir, RUN_ID), record);
	});

	it("refuses a run that is not there, and one whose record cannot be used", async () => {
		const runsDir = await runsDirectory();
		await assert.rejects(markSuperseded(runsDir, idOf(1)), /There is no run/);
		const { dir } = await putRun(runsDir, { id: idOf(1) });
		await writeFile(runJsonPath(dir), "{not json");
		await assert.rejects(markSuperseded(runsDir, idOf(1)), /cannot be used/);
	});
});

describe("discardRun", () => {
	/** A run that is going: a step in every state a stop ends and two that are over, and a hole of every status. */
	function going(): RunRecord {
		const states: StepState[] = ["running", "done", "queued", "waiting-answer", "replayed", "paused", "failed"];
		const steps: StepRecord[] = states.map((state, index) => ({
			id: index + 1,
			kind: "ask",
			phase: "Review",
			site: `L${index + 3}C1`,
			label: "Review the changes",
			state,
		}));
		const holes: HoleRecord[] = (["waiting", "filled", "cancelled"] as const).map((status, index) => ({
			id: `hole#${index}`,
			site: "L9C1",
			name: "plan",
			typeName: "string",
			prompt: "What comes next?",
			line: 9,
			column: 1,
			bindings: [],
			status,
			reaches: 1,
		}));
		return makeRun({ status: "paused", pausedAt: NOW - 60_000, steps, holes });
	}

	it("marks an interrupted run stopped with the reason discard, ends it at now, and cancels what was in flight", async () => {
		const runsDir = await runsDirectory();
		const record = going();
		await createRun(runsDir, record, files());
		const discarded = await discardRun(runsDir, RUN_ID, NOW);
		assert.equal(discarded.status, "stopped");
		assert.equal(discarded.stopReason, "discard");
		assert.equal(discarded.endedAt, ago(0));
		assert.equal(Object.hasOwn(discarded, "pausedAt"), false);
		// What was in flight is cancelled, as a stop leaves it; what is over stays as it was.
		assert.deepEqual(
			discarded.steps.map((step) => step.state),
			["cancelled", "done", "cancelled", "cancelled", "replayed", "cancelled", "failed"],
		);
		assert.deepEqual(
			discarded.holes.map((hole) => hole.status),
			["cancelled", "filled", "cancelled"],
		);
		// The rest of the run is as it was, step by step and hole by hole.
		const changed = ["status", "stopReason", "endedAt", "pausedAt"];
		assert.deepEqual(without(discarded, [...changed, "steps", "holes"]), without(record, [...changed, "steps", "holes"]));
		assert.deepEqual(
			discarded.steps.map((step) => without(step, ["state"])),
			record.steps.map((step) => without(step, ["state"])),
		);
		assert.deepEqual(
			discarded.holes.map((hole) => without(hole, ["status"])),
			record.holes.map((hole) => without(hole, ["status"])),
		);
		assert.deepEqual(await readRun(runsDir, RUN_ID), discarded);
	});

	it("keeps the time a run stopped as interrupted ended, and does not move it", async () => {
		const runsDir = await runsDirectory();
		const record = going();
		record.status = "stopped";
		record.stopReason = "interrupted";
		record.endedAt = ago(2 * HOUR);
		delete record.pausedAt;
		await putRun(runsDir, record);
		const discarded = await discardRun(runsDir, RUN_ID, NOW);
		assert.equal(discarded.stopReason, "discard");
		assert.equal(discarded.endedAt, ago(2 * HOUR));
		assert.deepEqual(await readRun(runsDir, RUN_ID), discarded);
	});

	it("discards a run that reads as running or paused whatever its record says of its owner: a live pid is no proof that something drives the run", async () => {
		const runsDir = await runsDirectory();
		const record = going();
		// Another process of the same session finds this record: still running, owner pid alive, recycled or not.
		record.ownerPid = process.pid;
		await createRun(runsDir, record, files());
		const discarded = await discardRun(runsDir, RUN_ID, NOW);
		assert.deepEqual([discarded.status, discarded.stopReason, discarded.endedAt], ["stopped", "discard", ago(0)]);
		assert.equal(Object.hasOwn(discarded, "pausedAt"), false);
		assert.deepEqual(
			discarded.steps.map((step) => step.state),
			["cancelled", "done", "cancelled", "cancelled", "replayed", "cancelled", "failed"],
		);
		assert.deepEqual(await readRun(runsDir, RUN_ID), discarded, "the record on the disk says the run is over");
		// What else the record says is as it was.
		const changed = ["status", "stopReason", "endedAt", "pausedAt"];
		assert.deepEqual(without(discarded, [...changed, "steps", "holes"]), without(record, [...changed, "steps", "holes"]));
	});

	it("refuses a run that is over and one that was stopped for another reason, and leaves their records as they are", async () => {
		const runsDir = await runsDirectory();
		const over: Partial<RunRecord>[] = [
			{ status: "stopped", stopReason: "user" },
			{ status: "stopped", stopReason: "discard" },
			{ status: "completed" },
			{ status: "errored" },
			{ status: "superseded" },
		];
		for (const [index, changes] of over.entries()) {
			await putRun(runsDir, { id: idOf(index), ...changes });
		}
		const before = await texts(runsDir);
		for (const [index, changes] of over.entries()) {
			await assert.rejects(
				discardRun(runsDir, idOf(index), NOW),
				new RegExp(`is over and is not discarded: it is ${JSON.stringify(changes.status)}`),
			);
		}
		assert.deepEqual(await texts(runsDir), before);
	});

	it("refuses a run that is not there", async () => {
		const runsDir = await runsDirectory();
		await assert.rejects(discardRun(runsDir, idOf(1), NOW), /There is no run/);
	});
});

describe("applyResumePolicy", () => {
	const ask = { policy: "ask", windowHours: 24, now: NOW } as const;

	it("finds a run that is still running, and one that is paused, when the owner of each is gone", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "running" });
		await putRun(runsDir, { id: idOf(1), status: "paused", createdAt: ago(HOUR) });
		const outcome = await applyResumePolicy(runsDir, ask);
		assert.deepEqual(
			outcome.runs.map((found) => found.run.id),
			[idOf(1), RUN_ID],
		);
		assert.deepEqual(outcome.discarded, []);
		assert.deepEqual(outcome.expired, []);
		assert.deepEqual(outcome.damaged, []);
	});

	it("finds a run that was stopped as interrupted, whoever owns it", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "stopped", stopReason: "interrupted", endedAt: ago(2 * HOUR) });
		await putRun(runsDir, {
			id: idOf(1),
			status: "stopped",
			stopReason: "interrupted",
			endedAt: ago(HOUR),
			ownerPid: process.pid,
		});
		assert.deepEqual(
			(await applyResumePolicy(runsDir, ask)).runs.map((found) => found.run.id),
			[idOf(1), RUN_ID],
		);
	});

	it("leaves out a run whose owner is alive, a run stopped by the user, and a run that is over", async () => {
		const runsDir = await runsDirectory();
		const notInterrupted: Partial<RunRecord>[] = [
			{ status: "running", ownerPid: process.pid },
			{ status: "paused", ownerPid: process.pid },
			{ status: "stopped", stopReason: "user" },
			{ status: "stopped", stopReason: "budget" },
			{ status: "stopped", stopReason: "model" },
			{ status: "stopped", stopReason: "provider" },
			{ status: "stopped", stopReason: "discard" },
			{ status: "completed" },
			{ status: "errored" },
			{ status: "superseded", stopReason: "interrupted" },
		];
		for (const [index, changes] of notInterrupted.entries()) {
			await putRun(runsDir, { id: idOf(index), ...changes });
		}
		assert.deepEqual(await applyResumePolicy(runsDir, ask), { runs: [], discarded: [], expired: [], damaged: [] });
	});

	it("keeps the runs interrupted inside the window and returns the others as expired", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "running", createdAt: ago(30 * DAY) });
		await writtenAgo(runsDir, RUN_ID, HOUR);
		await putRun(runsDir, { id: idOf(1), status: "paused" });
		await writtenAgo(runsDir, idOf(1), 24 * HOUR);
		await putRun(runsDir, { id: idOf(2), status: "running" });
		await writtenAgo(runsDir, idOf(2), 24 * HOUR + 1);
		await putRun(runsDir, { id: idOf(3), status: "stopped", stopReason: "interrupted", endedAt: ago(3 * DAY) });
		await putRun(runsDir, { id: idOf(4), status: "stopped", stopReason: "interrupted", endedAt: ago(2 * HOUR) });
		const outcome = await applyResumePolicy(runsDir, ask);
		assert.deepEqual(
			outcome.runs.map((found) => found.run.id),
			[idOf(1), RUN_ID, idOf(4)],
		);
		assert.deepEqual(
			outcome.expired.map((found) => found.run.id),
			[idOf(2), idOf(3)],
		);
	});

	it("goes by the window it is given", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "running" });
		await writtenAgo(runsDir, RUN_ID, 2 * HOUR);
		await putRun(runsDir, { id: idOf(1), status: "stopped", stopReason: "interrupted", endedAt: ago(30 * HOUR) });
		const narrow = await applyResumePolicy(runsDir, { policy: "ask", windowHours: 1, now: NOW });
		assert.deepEqual(
			narrow.expired.map((found) => found.run.id),
			[RUN_ID, idOf(1)],
		);
		const wide = await applyResumePolicy(runsDir, { policy: "auto", windowHours: 48, now: NOW });
		assert.deepEqual(
			wide.runs.map((found) => found.run.id),
			[RUN_ID, idOf(1)],
		);
	});

	it("takes the time a stopped run ended as the time it was interrupted, and the last write of the record of a run whose owner died", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "stopped", stopReason: "interrupted", endedAt: ago(2 * HOUR) });
		// Made twenty days ago and interrupted three hours ago: the making is not what counts.
		await putRun(runsDir, { id: idOf(1), status: "running", createdAt: ago(20 * DAY) });
		await writtenAgo(runsDir, idOf(1), 3 * HOUR);
		// The third was stopped ten days ago, resumed, and its owner died half an hour ago: the stop is not what counts.
		const { path } = await putRun(runsDir, { id: idOf(2), status: "running" });
		await writeFile(path, JSON.stringify({ ...makeRun({ id: idOf(2), status: "running" }), endedAt: ago(10 * DAY) }));
		await writtenAgo(runsDir, idOf(2), 30 * 60_000);
		const { runs } = await applyResumePolicy(runsDir, ask);
		const interruptedAt = (id: string) => runs.find((found) => found.run.id === id)?.interruptedAt;
		assert.equal(interruptedAt(RUN_ID), NOW - 2 * HOUR);
		const died = interruptedAt(idOf(1)) ?? 0;
		assert.ok(Math.abs(died - (NOW - 3 * HOUR)) < 5, `three hours before now, not ${NOW - died} ms before now`);
		const resumed = interruptedAt(idOf(2)) ?? 0;
		assert.ok(Math.abs(resumed - (NOW - 30 * 60_000)) < 5, `half an hour before now, not ${NOW - resumed} ms before now`);
	});

	it("keeps a run whose record says it was interrupted after now, by a clock that was wrong", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "stopped", stopReason: "interrupted", endedAt: new Date(NOW + HOUR).toISOString() });
		const outcome = await applyResumePolicy(runsDir, ask);
		assert.equal(outcome.runs.length, 1);
		assert.deepEqual(outcome.expired, []);
	});

	it("under ask returns the kept runs for the caller and writes nothing", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "running" });
		await putRun(runsDir, { id: idOf(1), status: "stopped", stopReason: "interrupted", endedAt: ago(2 * HOUR) });
		const before = await texts(runsDir);
		const outcome = await applyResumePolicy(runsDir, ask);
		assert.equal(outcome.runs.length, 2);
		assert.deepEqual(outcome.discarded, []);
		assert.deepEqual(await texts(runsDir), before);
	});

	it("under auto returns the kept runs to resume and writes nothing", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "running" });
		await putRun(runsDir, { id: idOf(1), status: "stopped", stopReason: "interrupted", endedAt: ago(2 * HOUR) });
		const before = await texts(runsDir);
		const outcome = await applyResumePolicy(runsDir, { policy: "auto", windowHours: 24, now: NOW });
		assert.deepEqual(
			outcome.runs.map((found) => found.run.id),
			[RUN_ID, idOf(1)],
		);
		assert.deepEqual(outcome.discarded, []);
		assert.deepEqual(await texts(runsDir), before);
	});

	it("under discard marks every kept run discarded on the disk, returns them, and leaves the others as they are", async () => {
		const runsDir = await runsDirectory();
		const steps: StepRecord[] = [
			{ id: 1, kind: "ask", phase: "Review", site: "L3C1", label: "Review", state: "running" },
			{ id: 2, kind: "run", phase: "Review", site: "L4C1", label: "ls", state: "done" },
		];
		await putRun(runsDir, { status: "running", steps, createdAt: ago(HOUR) });
		await putRun(runsDir, { id: idOf(1), status: "paused", createdAt: ago(2 * DAY) });
		await putRun(runsDir, { id: idOf(2), status: "stopped", stopReason: "interrupted", endedAt: ago(2 * HOUR) });
		await putRun(runsDir, { id: idOf(3), status: "running" });
		await writtenAgo(runsDir, idOf(3), 3 * DAY);
		await putRun(runsDir, { id: idOf(4), status: "running", ownerPid: process.pid });
		const before = await texts(runsDir);

		const outcome = await applyResumePolicy(runsDir, { policy: "discard", windowHours: 24, now: NOW });

		assert.deepEqual(outcome.runs, []);
		assert.deepEqual(
			outcome.discarded.map((run) => [run.id, run.status, run.stopReason, run.endedAt]),
			[
				[RUN_ID, "stopped", "discard", ago(0)],
				[idOf(1), "stopped", "discard", ago(0)],
				[idOf(2), "stopped", "discard", ago(2 * HOUR)],
			],
		);
		assert.deepEqual(
			outcome.expired.map((found) => found.run.id),
			[idOf(3)],
		);
		for (const id of [RUN_ID, idOf(1), idOf(2)]) {
			const record = await readRun(runsDir, id);
			assert.equal(record?.status, "stopped");
			assert.equal(record?.stopReason, "discard");
		}
		assert.deepEqual(
			(await readRun(runsDir, RUN_ID))?.steps.map((step) => step.state),
			["cancelled", "done"],
		);
		// The run outside the window and the run whose owner is alive are as they were.
		const after = await texts(runsDir);
		assert.equal(after[idOf(3)], before[idOf(3)]);
		assert.equal(after[idOf(4)], before[idOf(4)]);
	});

	it("looks only at the runs of the session it is given", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "running", sessionId: "session-1" });
		await putRun(runsDir, { id: idOf(1), status: "running", sessionId: "session-2" });
		// Without a session, every interrupted run of the project is found.
		assert.equal((await applyResumePolicy(runsDir, ask)).runs.length, 2);
		const outcome = await applyResumePolicy(runsDir, { ...ask, sessionId: "session-1" });
		assert.deepEqual(
			outcome.runs.map((found) => found.run.id),
			[RUN_ID],
		);
	});

	it("lists the kept runs as a listing does: running and paused before the stopped ones, the newest first", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "stopped", stopReason: "interrupted", createdAt: ago(HOUR), endedAt: ago(HOUR) });
		await putRun(runsDir, { id: idOf(1), status: "paused", createdAt: ago(5 * HOUR) });
		await putRun(runsDir, { id: idOf(2), status: "running", createdAt: ago(2 * HOUR) });
		await putRun(runsDir, {
			id: idOf(3),
			status: "stopped",
			stopReason: "interrupted",
			createdAt: ago(4 * HOUR),
			endedAt: ago(3 * HOUR),
		});
		assert.deepEqual(
			(await applyResumePolicy(runsDir, ask)).runs.map((found) => found.run.id),
			[idOf(2), idOf(1), RUN_ID, idOf(3)],
		);
	});

	it("returns a directory without a usable record, and goes on with the runs", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "running" });
		await mkdir(runDirPath(runsDir, idOf(9)), { recursive: true });
		const outcome = await applyResumePolicy(runsDir, { ...ask, policy: "discard" });
		assert.deepEqual(
			outcome.damaged.map(({ id, reason }) => [id, /it holds no run\.json/.test(reason)]),
			[[idOf(9), true]],
		);
		assert.deepEqual(
			outcome.discarded.map((run) => run.id),
			[RUN_ID],
		);
		assert.ok((await stat(runDirPath(runsDir, idOf(9)))).isDirectory());
	});

	it("is empty when the runs directory is not there", async () => {
		assert.deepEqual(await applyResumePolicy(await runsDirectory(), ask), { runs: [], discarded: [], expired: [], damaged: [] });
	});
});

describe("applyRetention", () => {
	const options = { retentionDays: 14, now: NOW };

	it("deletes a finished run that is older than the retention, whatever way it finished", async () => {
		const runsDir = await runsDirectory();
		const statuses: RunStatus[] = ["completed", "errored", "stopped", "superseded"];
		for (const [index, status] of statuses.entries()) {
			await putRun(runsDir, { id: idOf(index), status, endedAt: ago(20 * DAY) });
		}
		const result = await applyRetention(runsDir, options);
		assert.deepEqual(
			result.deleted.map((run) => [run.id, run.status]),
			statuses.map((status, index) => [idOf(index), status]),
		);
		assert.deepEqual(result.failed, []);
		assert.deepEqual(result.damaged, []);
		assert.deepEqual(await entriesOf(runsDir), []);
	});

	it("keeps a finished run that is not older than the retention", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { id: idOf(0), endedAt: ago(14 * DAY) });
		await putRun(runsDir, { id: idOf(1), endedAt: ago(14 * DAY - 1) });
		await putRun(runsDir, { id: idOf(2), endedAt: ago(14 * DAY + 1) });
		const result = await applyRetention(runsDir, options);
		// Exactly as old as the retention is not older than it; one millisecond more is.
		assert.deepEqual(
			result.deleted.map((run) => run.id),
			[idOf(2)],
		);
		assert.deepEqual(await entriesOf(runsDir), [idOf(0), idOf(1)]);
	});

	it("counts the age of a run that never ended from the time it was made", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { id: idOf(0), createdAt: ago(20 * DAY), status: "stopped", endedAt: undefined });
		await putRun(runsDir, { id: idOf(1), createdAt: ago(HOUR), status: "stopped", endedAt: undefined });
		const result = await applyRetention(runsDir, options);
		assert.deepEqual(
			result.deleted.map((run) => run.id),
			[idOf(0)],
		);
		assert.deepEqual(await entriesOf(runsDir), [idOf(1)]);
	});

	it("counts the age of a run that ended from the time it ended, not from the time it was made", async () => {
		const runsDir = await runsDirectory();
		// Made twenty days ago and ended an hour ago: the run is an hour old.
		await putRun(runsDir, { createdAt: ago(20 * DAY), endedAt: ago(HOUR) });
		const result = await applyRetention(runsDir, options);
		assert.deepEqual(result, { deleted: [], failed: [], damaged: [] });
		assert.deepEqual(await entriesOf(runsDir), [RUN_ID]);
	});

	it("deletes a run that is still running or paused once its owner is dead and its record has not changed for the retention, however it reads", async () => {
		const runsDir = await runsDirectory();
		// Interrupted an hour ago: a session start may still resume it, so it stays.
		await putRun(runsDir, { status: "running", createdAt: ago(100 * DAY) });
		await writtenAgo(runsDir, RUN_ID, HOUR);
		// Exactly as old as the retention is not older than it; one millisecond more is.
		await putRun(runsDir, { id: idOf(1), status: "paused", createdAt: ago(100 * DAY) });
		await writtenAgo(runsDir, idOf(1), DAY);
		await putRun(runsDir, { id: idOf(2), status: "running", createdAt: ago(HOUR) });
		await writtenAgo(runsDir, idOf(2), DAY + 1);
		await putRun(runsDir, { id: idOf(3), status: "paused", createdAt: ago(100 * DAY) });
		await writtenAgo(runsDir, idOf(3), 30 * DAY);
		const result = await applyRetention(runsDir, { retentionDays: 1, now: NOW });
		assert.deepEqual(
			result.deleted.map((run) => [run.id, run.status]),
			[
				[idOf(2), "running"],
				[idOf(3), "paused"],
			],
			"the last write of the record is what counts, not the time the run was made",
		);
		assert.deepEqual([result.failed, result.damaged], [[], []]);
		assert.deepEqual(await entriesOf(runsDir), [idOf(1), RUN_ID]);
	});

	it("keeps a run that is still running or paused while its owner is alive, however long its record has not changed", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { status: "running", ownerPid: process.pid, createdAt: ago(100 * DAY) });
		await writtenAgo(runsDir, RUN_ID, 100 * DAY);
		await putRun(runsDir, { id: idOf(1), status: "paused", ownerPid: process.pid, createdAt: ago(100 * DAY) });
		await writtenAgo(runsDir, idOf(1), 100 * DAY);
		const result = await applyRetention(runsDir, { retentionDays: 1, now: NOW });
		assert.deepEqual(result, { deleted: [], failed: [], damaged: [] });
		assert.deepEqual(await entriesOf(runsDir), [idOf(1), RUN_ID]);
	});

	it("never consults the owner of a finished run: an old one is deleted whatever process its pid belongs to now", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { ownerPid: process.pid, endedAt: ago(100 * DAY) });
		const result = await applyRetention(runsDir, { retentionDays: 1, now: NOW });
		assert.deepEqual(
			result.deleted.map((run) => run.id),
			[RUN_ID],
		);
		assert.deepEqual([result.failed, result.damaged], [[], []]);
		assert.deepEqual(await entriesOf(runsDir), []);
	});

	it("removes every worktree of the run before it deletes it, so nothing stale stays in the repository", async () => {
		const workspace = await repository();
		const runsDir = await runsDirectory();
		const keys = ["n-worker-1a2b3c4d", "n-reviewer-5e6f7a8b"];
		const record = makeRun({ status: "stopped", stopReason: "user", cwd: workspace, endedAt: ago(20 * DAY) });
		await createRun(runsDir, record, files());
		const dir = runDirPath(runsDir, RUN_ID);
		const worktrees: WorktreeRecord[] = [];
		for (const key of keys) {
			const worktree = await allocateWorktree({ workspace, runDir: dir, runId: RUN_ID, agentKey: key });
			await writeFile(join(dir, worktree.path, "base.txt"), "changed by the agent\n");
			worktrees.push(worktree);
		}
		record.agents = keys.map((key, index) => ({ key, name: key, asks: 1, state: "idle", worktree: worktrees[index] }));
		await writeRun(runsDir, record);
		const registered = join(workspace, ".git", "worktrees");
		assert.deepEqual(await entriesOf(registered), [...keys].sort());
		for (const key of keys) assert.ok(exists(workspace, `refs/heads/wf/${RUN_ID}/${key}`));

		const result = await applyRetention(runsDir, options);

		assert.deepEqual(
			result.deleted.map((run) => run.id),
			[RUN_ID],
		);
		assert.deepEqual(result.failed, []);
		await assert.rejects(stat(dir));
		assert.deepEqual(await entriesOf(registered), []);
		for (const key of keys) assert.equal(exists(workspace, `refs/heads/wf/${RUN_ID}/${key}`), false);
		assert.equal((await gitStatus(workspace)).clean, true);
	});

	it("removes the worktree of a finished run before it deletes it, whatever process the pid of its record belongs to now", async () => {
		const workspace = await repository();
		const runsDir = await runsDirectory();
		const key = "n-worker-1a2b3c4d";
		const record = makeRun({
			status: "stopped",
			stopReason: "user",
			cwd: workspace,
			endedAt: ago(20 * DAY),
			ownerPid: process.pid,
		});
		await createRun(runsDir, record, files());
		const dir = runDirPath(runsDir, RUN_ID);
		const worktree = await allocateWorktree({ workspace, runDir: dir, runId: RUN_ID, agentKey: key });
		record.agents = [{ key, name: "worker", asks: 1, state: "idle", worktree }];
		await writeRun(runsDir, record);

		const result = await applyRetention(runsDir, options);

		assert.deepEqual(result, { deleted: [record], failed: [], damaged: [] });
		await assert.rejects(stat(dir));
		assert.deepEqual(await entriesOf(join(workspace, ".git", "worktrees")), []);
		assert.equal(exists(workspace, `refs/heads/${worktree.branch}`), false);
		assert.equal((await gitStatus(workspace)).clean, true);
	});

	it("keeps the worktrees of an interrupted run while the run stays, for a resume, and removes them with the run", async () => {
		const workspace = await repository();
		const runsDir = await runsDirectory();
		const key = "n-worker-1a2b3c4d";
		const record = makeRun({ status: "running", cwd: workspace, createdAt: ago(40 * DAY) });
		await createRun(runsDir, record, files());
		const dir = runDirPath(runsDir, RUN_ID);
		const worktree = await allocateWorktree({ workspace, runDir: dir, runId: RUN_ID, agentKey: key });
		record.agents = [{ key, name: "worker", asks: 1, state: "running", worktree }];
		await writeRun(runsDir, record);
		await writtenAgo(runsDir, RUN_ID, 10 * DAY);

		assert.deepEqual(await applyRetention(runsDir, options), { deleted: [], failed: [], damaged: [] }, "inside the retention");
		assert.ok((await stat(join(dir, worktree.path))).isDirectory());
		assert.ok(exists(workspace, `refs/heads/${worktree.branch}`));

		await writtenAgo(runsDir, RUN_ID, 15 * DAY);
		const result = await applyRetention(runsDir, options);
		assert.deepEqual(
			result.deleted.map((run) => [run.id, run.status]),
			[[RUN_ID, "running"]],
		);
		assert.deepEqual([result.failed, result.damaged], [[], []]);
		await assert.rejects(stat(dir));
		assert.deepEqual(await entriesOf(join(workspace, ".git", "worktrees")), []);
		assert.equal(exists(workspace, `refs/heads/${worktree.branch}`), false);
		assert.equal((await gitStatus(workspace)).clean, true);
	});

	it("keeps a run whole, and says why, when a worktree of the run cannot be removed, and goes on with the other runs", async () => {
		const workspace = await repository();
		const runsDir = await runsDirectory();
		const key = "n-worker-1a2b3c4d";
		const stuck = makeRun({ id: idOf(0), status: "stopped", cwd: workspace, endedAt: ago(20 * DAY) });
		// A record that names a directory that is not a worktree of the run: nothing of it is removed.
		stuck.agents = [
			{
				key,
				name: "worker",
				asks: 1,
				state: "idle",
				worktree: {
					path: "..",
					branch: `wf/${idOf(0)}/${key}`,
					baseCommit: "0".repeat(40),
					patchPath: `worktrees/${key}.patch`,
					files: [],
				},
			},
		];
		await putRun(runsDir, stuck);
		await putRun(runsDir, { id: idOf(1), endedAt: ago(20 * DAY) });
		await putRun(runsDir, { id: idOf(2), endedAt: ago(HOUR) });

		const result = await applyRetention(runsDir, options);

		assert.deepEqual(
			result.deleted.map((run) => run.id),
			[idOf(1)],
		);
		assert.equal(result.failed.length, 1);
		assert.equal(result.failed[0]?.run.id, idOf(0));
		assert.match(result.failed[0]?.reason ?? "", /is not a worktree of/);
		assert.deepEqual(await entriesOf(runsDir), [idOf(0), idOf(2)]);
		// What the run holds is still there, to be looked at or removed later.
		assert.deepEqual(await readRun(runsDir, idOf(0)), JSON.parse(JSON.stringify(stuck)));
	});

	it("leaves a directory without a usable record alone and returns it", async () => {
		const runsDir = await runsDirectory();
		await putRun(runsDir, { endedAt: ago(20 * DAY) });
		await mkdir(runDirPath(runsDir, idOf(1)), { recursive: true });
		await putRun(runsDir, { id: idOf(2), endedAt: ago(20 * DAY) });
		await writeFile(runJsonPath(runDirPath(runsDir, idOf(2))), "{not json");
		const result = await applyRetention(runsDir, options);
		assert.deepEqual(
			result.deleted.map((run) => run.id),
			[RUN_ID],
		);
		assert.deepEqual(result.failed, []);
		assert.deepEqual(result.damaged.map((damaged) => damaged.id).sort(), [idOf(1), idOf(2)]);
		assert.deepEqual(await entriesOf(runsDir), [idOf(1), idOf(2)]);
	});

	it("is empty when the runs directory is not there", async () => {
		assert.deepEqual(await applyRetention(await runsDirectory(), options), { deleted: [], failed: [], damaged: [] });
	});

	it("throws when the runs directory cannot be listed", async () => {
		await assert.rejects(applyRetention("a\0b", options), TypeError);
	});
});
