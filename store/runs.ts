/**
 * Run records: making a run directory with the files it starts with, reading and rewriting its
 * record, listing the runs of a project, and the two passes a session makes over them when it
 * starts.
 *
 * Every run is addressed by the runs directory of its project and its id, which is refused when it
 * is not a single name, so an id that came in through a tool call can never climb out of it. The
 * record is rewritten atomically. A run is made under a name of its own in the directory
 * `MAKING_DIRECTORY` and moved into place once its files are all there, so a pass over the runs
 * never sees a run half made. A directory without a usable record is never thrown at such a pass:
 * it is skipped, returned as damaged for the doctor, and left alone by retention. Nothing here
 * reads the clock: a function that needs the time takes `now`.
 */

import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

import type { CompiledScript } from "../compiler/types.ts";
import { sha256Hex } from "../runtime/keys.ts";
import { removeWorktree } from "../runtime/worktrees.ts";
import type { WorkflowSettings } from "../settings.ts";
import type { RunRecord, RunStatus, StepState, StopReason } from "../types.ts";
import { ensureDir, isPidAlive, pathExists, readText, removeDir, writeFileAtomic } from "./fs.ts";
import { compiledPath, effectivePath, originalPath, runDirPath, runJsonPath } from "./paths.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The directory under the runs directory that a run is made in, under a name of its own, before it
 * is moved to the name of the run. No pass over the runs looks in it: what a process that stopped
 * in the middle of a creation left there is read by nothing, and is small.
 */
const MAKING_DIRECTORY = ".new";

/** Random bytes in the name of the directory a run is made in before it takes its own name. */
const STAGING_RANDOM_BYTES = 6;

/** The longest text of a value in a problem message. */
const DESCRIBED_LENGTH = 80;

const STATUSES: ReadonlySet<string> = new Set<RunStatus>(["running", "paused", "completed", "errored", "stopped", "superseded"]);
const STOP_REASONS: ReadonlySet<string> = new Set<StopReason>(["user", "model", "interrupted", "provider", "budget", "discard"]);
const SOURCE_KINDS: ReadonlySet<string> = new Set(["script", "path", "saved", "delegate"]);

/** The statuses of a run that is not over: it holds its place among the active runs and can still be interrupted. */
const UNSETTLED: ReadonlySet<string> = new Set<RunStatus>(["running", "paused"]);

/** The states of a step that a stop ends without a result. */
const IN_FLIGHT: ReadonlySet<string> = new Set<StepState>(["queued", "running", "paused", "waiting-provider", "waiting-answer"]);

const STOP_REASON_INTERRUPTED: StopReason = "interrupted";
const STOP_REASON_DISCARD: StopReason = "discard";

/** What a top-level field of a record must hold. */
type Kind = "text" | "instant" | "count" | "list" | "record";

/** Whether a value holds what its kind asks. */
type Check = (value: unknown) => boolean;

const KIND_CHECKS: Record<Kind, Check> = {
	text: (value) => typeof value === "string",
	instant: (value) => typeof value === "string" && Number.isFinite(Date.parse(value)),
	count: (value) => typeof value === "number" && Number.isFinite(value),
	list: Array.isArray,
	record: isRecord,
};

const KIND_PROBLEMS: Record<Kind, string> = {
	text: "not a text",
	instant: "not a date",
	count: "not a number",
	list: "not a list",
	record: "not an object",
};

/** The fields of a record but `version`, `status`, `stopReason`, and `source`, which are checked one by one. */
type PlainField = Exclude<keyof RunRecord, "version" | "status" | "stopReason" | "source">;

/** What every field of a record holds but the four that are checked one by one. */
const FIELDS = {
	id: "text",
	name: "text",
	createdAt: "instant",
	startedAt: "instant",
	endedAt: "instant",
	cwd: "text",
	sessionId: "text",
	ownerPid: "count",
	scriptPath: "text",
	originalPath: "text",
	effectivePath: "text",
	scriptHash: "text",
	importedFrom: "text",
	resumedFrom: "text",
	options: "record",
	limits: "record",
	args: "record",
	worktreeAgents: "list",
	spawns: "count",
	pausedAt: "count",
	pausedMs: "count",
	activeMs: "count",
	phases: "list",
	phaseStates: "list",
	steps: "list",
	agents: "list",
	logs: "list",
	logsDropped: "count",
	reports: "list",
	artifacts: "list",
	holes: "list",
	questions: "list",
	usage: "record",
	result: "record",
	error: "record",
	notified: "list",
} as const satisfies Record<PlainField, Kind>;

/** The fields a record may leave out; every other one has to be there. */
const OPTIONAL_FIELDS: ReadonlySet<string> = new Set<PlainField>([
	"startedAt",
	"endedAt",
	"importedFrom",
	"resumedFrom",
	"pausedAt",
	"activeMs",
	"args",
	"logsDropped",
	"result",
	"error",
]);

/** The files a run directory starts with, beside `run.json`. */
export interface RunFiles {
	/** The script as it was first compiled, which a resume replays against: `original.ts`. */
	original: string;
	/**
	 * The script with every fill spliced in: `effective.ts`. The same text as `original` until a
	 * fill, and what an amend copies from its predecessor beside `original` and `compiled`.
	 */
	effective?: string;
	/** What compiling `original` produced, which a resume loads instead of compiling again: `compiled.json`. */
	compiled: CompiledScript;
}

/** A directory in the runs directory that holds no record this version can use. */
export interface DamagedRun {
	/** The name of the directory, which is the id of the run it was to hold. */
	id: string;
	path: string;
	/** Why its record cannot be used. */
	reason: string;
}

/** What a pass over the runs of a project finds. */
export interface RunListing {
	/** The runs, newest first, the ones that are running or paused before the settled ones. */
	runs: RunRecord[];
	damaged: DamagedRun[];
}

/** A run whose owner is gone or that was stopped as interrupted, and when that happened. */
export interface InterruptedRun {
	/** The run as its record stands. */
	run: RunRecord;
	/**
	 * When the run was interrupted, in ms since the epoch: when it was stopped as interrupted, and
	 * for a run whose owner died the last write of its record, which is the last sign of life of
	 * that owner.
	 */
	interruptedAt: number;
}

/** What a session start, or a reload, does with the interrupted runs of a project. */
export interface ResumeOptions {
	/** `resumePolicy` when a session starts and `resumeOnReload` after a reload. */
	policy: WorkflowSettings["resumePolicy"];
	/** `resumeWindowHours`: only runs interrupted this many hours ago or less are kept. */
	windowHours: number;
	/** Now, in ms since the epoch. */
	now: number;
	/**
	 * The session that starts or reloads. Only the runs it owns are looked at when it is given, by
	 * this rule: another session may list a run but does not take it over.
	 */
	sessionId?: string;
}

/** What `applyResumePolicy` found and did. */
export interface ResumeOutcome {
	/** The kept runs, which the caller asks about under `ask` and resumes under `auto`. Empty under `discard`. */
	runs: InterruptedRun[];
	/** The kept runs that `discard` marked stopped, as their records stand now. Empty under the other policies. */
	discarded: RunRecord[];
	/** The interrupted runs outside the window. Nothing was done with them. */
	expired: InterruptedRun[];
	/** Run directories without a usable record. Nothing was done with them. */
	damaged: DamagedRun[];
}

/** What retention works with. */
export interface RetentionOptions {
	/** `retentionDays`: runs older than this are deleted. */
	retentionDays: number;
	/** Now, in ms since the epoch. */
	now: number;
}

/** A run past its retention that stays where it is. */
export interface RetentionFailure {
	run: RunRecord;
	/** Why it was not deleted: a worktree of the run could not be removed, or the directory could not go. */
	reason: string;
}

/** What `applyRetention` did. */
export interface RetentionResult {
	/** The runs that were deleted, each after its worktrees were removed. */
	deleted: RunRecord[];
	/** Runs past their retention that stay, with the reason. */
	failed: RetentionFailure[];
	/** Run directories without a usable record. Retention never deletes one. */
	damaged: DamagedRun[];
}

/**
 * Makes the directory of a run with the four files it starts with: `original.ts`, `effective.ts`
 * (`files.effective`, or the original until a fill), `compiled.json`, and `run.json`.
 *
 * The record is completed in place, written, and returned: `originalPath`, `effectivePath`, and
 * `scriptHash` are set on it, so the object given is the record the run goes on with. The script
 * and what it compiled to have to agree, and the record has to be one `readRun` reads back.
 *
 * The files are made in `MAKING_DIRECTORY` under a temporary name and moved to the run's name
 * once they are all there, so a pass over the runs never sees a run half made; a creation that
 * fails leaves nothing behind.
 *
 * @throws An `Error` when the id is not a single name, when the script and the compiled script do
 *   not agree, when the record cannot be used, or when a directory stands at the run's path
 *   already; a `TypeError` when the record or the compiled script has no JSON; what `fs` reports
 *   when the files cannot be written.
 */
export async function createRun(runsDir: string, record: RunRecord, files: RunFiles): Promise<RunRecord> {
	const dir = runDirPath(runsDir, record.id);
	const scriptHash = sha256Hex(files.original);
	if (files.compiled.scriptHash !== scriptHash) {
		throw new Error(`The compiled script was not built from the script of run ${quote(record.id)}: their hashes differ.`);
	}
	record.originalPath = originalPath(dir);
	record.effectivePath = effectivePath(dir);
	record.scriptHash = scriptHash;
	const problem = recordProblem(record);
	if (problem !== undefined) throw new Error(`The record of run ${quote(record.id)} cannot be written: ${problem}.`);
	// The JSON is made before anything is made on the disk, so a value without JSON leaves no half-made run.
	const runJson = jsonOf(record);
	const compiledJson = jsonOf(files.compiled);
	if (await pathExists(dir)) {
		throw new Error(`A directory is already at ${dir}; a run is never made over one.`);
	}
	const making = join(runsDir, MAKING_DIRECTORY);
	await ensureDir(making);
	const staging = join(making, `${process.pid}.${randomBytes(STAGING_RANDOM_BYTES).toString("hex")}`);
	try {
		await mkdir(staging);
		await writeFileAtomic(originalPath(staging), files.original);
		await writeFileAtomic(effectivePath(staging), files.effective ?? files.original);
		await writeFileAtomic(compiledPath(staging), compiledJson);
		await writeFileAtomic(runJsonPath(staging), runJson);
		await rename(staging, dir);
	} catch (error) {
		await removeDir(staging);
		throw error;
	}
	return record;
}

/**
 * The record of one run, or `undefined` when no run by that id has a record. A record that is
 * there but cannot be used is an error that names the run and the reason: a damaged run must not
 * read as a run that is not there.
 *
 * @throws An `Error` when the id is not a single name or when the record cannot be used.
 */
export async function readRun(runsDir: string, runId: string): Promise<RunRecord | undefined> {
	const entry = await readRunEntry(runDirPath(runsDir, runId), runId);
	if ("record" in entry) return entry.record;
	if (entry.missing) return undefined;
	throw new Error(unusable(entry));
}

/**
 * Rewrites `run.json` of the run in one step: a reader sees the whole old
 * record or the whole new one. The directory of the run has to exist, and the record has to be one
 * `readRun` reads back; one that is not is refused before anything is written.
 *
 * @throws An `Error` when the id is not a single name or when the record cannot be used; a
 *   `TypeError` when the record has no JSON; what `fs` reports when the file cannot be replaced.
 */
export async function writeRun(runsDir: string, record: RunRecord): Promise<void> {
	const problem = recordProblem(record);
	if (problem !== undefined) throw new Error(`The record of run ${quote(record.id)} cannot be written: ${problem}.`);
	// Made before anything is written, so a record without JSON leaves the old file as it is.
	const text = jsonOf(record);
	await writeFileAtomic(runJsonPath(runDirPath(runsDir, record.id)), text);
}

/**
 * The runs of a project, newest first, the ones that are running or paused before the settled
 * ones. A directory without a usable record is left out of `runs` and returned in `damaged`.
 * Never throws because of a run directory.
 *
 * @throws What `fs` reports when the runs directory cannot be read.
 */
export async function listRuns(runsDir: string): Promise<RunListing> {
	const listing: RunListing = { runs: [], damaged: [] };
	for (const entry of await readRuns(runsDir)) {
		if ("record" in entry) listing.runs.push(entry.record);
		else listing.damaged.push(toDamaged(entry));
	}
	listing.runs.sort(newestFirst);
	return listing;
}

/**
 * Marks a run `superseded`, which an amend does to its predecessor once nothing runs in it any
 * more. Nothing else of the record changes, and a run that is superseded already is left as it is.
 *
 * The record is read from the disk, changed, and written back: a driver that still owns the run
 * has to have settled before, or its last write undoes this one.
 *
 * @throws An `Error` when the id is not a single name, when no run by that id has a record, or
 *   when the record cannot be used or written.
 */
export async function markSuperseded(runsDir: string, runId: string): Promise<RunRecord> {
	const record = await existingRun(runsDir, runId);
	record.status = "superseded";
	await writeRun(runsDir, record);
	return record;
}

/**
 * Marks an interrupted run `stopped` with the stop reason `discard`: what
 * `resumePolicy: "discard"` does with every kept run, what Discard all does with the runs a dialog
 * lists, and what the `discard` action of the tool does with a run that nothing drives. The run ends
 * at `now` when it has not ended, its pause is lifted, and every step that was in flight and every
 * hole that was waiting is `cancelled`, as a stop leaves them.
 *
 * The pid of the record is not looked at. By the time a run is discarded its owner may be long
 * gone and its pid may belong to another process, so the pid says nothing about whether something
 * drives the run: a run that reads as running or paused is discarded whatever the record says, and
 * a run that was stopped as interrupted as well. The caller knows what it drives, and stops that.
 *
 * A run that is over any other way is refused: it is not discarded.
 *
 * @throws An `Error` when the id is not a single name, when no run by that id has a record, when
 *   the run is over, or when the record cannot be written; a `RangeError` when `now` is not a time.
 */
export async function discardRun(runsDir: string, runId: string, now: number): Promise<RunRecord> {
	const record = await existingRun(runsDir, runId);
	if (!canBeDiscarded(record)) {
		throw new Error(`Run ${quote(runId)} is over and is not discarded: it is ${describe(record.status)}.`);
	}
	discard(record, now);
	await writeRun(runsDir, record);
	return record;
}

/**
 * Finds the interrupted runs of a project and keeps the ones inside the resume window. A run is interrupted when it is still running or paused and its owner is gone,
 * or when it was stopped as interrupted.
 *
 * Under `ask` and `auto` the kept runs are returned for the caller to ask about or to resume, and
 * nothing is written. Under `discard` every kept run is marked as `discardRun` marks one and
 * returned in `discarded`. The interrupted runs outside the window are returned in `expired` and
 * left alone. A directory without a usable record is returned in `damaged`; it never throws.
 *
 * @throws An `Error` when a kept run cannot be written under `discard`; what `fs` reports when the
 *   runs directory cannot be read.
 */
export async function applyResumePolicy(runsDir: string, options: ResumeOptions): Promise<ResumeOutcome> {
	const outcome: ResumeOutcome = { runs: [], discarded: [], expired: [], damaged: [] };
	const windowMs = options.windowHours * HOUR_MS;
	for (const entry of await readRuns(runsDir)) {
		if ("record" in entry) {
			const { record } = entry;
			if (!isInterrupted(record) || (options.sessionId !== undefined && record.sessionId !== options.sessionId)) continue;
			const at = await interruptedAt(record, entry.dir);
			// Undefined when the run was removed while it was read: it is nobody's now.
			if (at === undefined) continue;
			const found: InterruptedRun = { run: record, interruptedAt: at };
			// A run interrupted later than now, by a clock that was wrong, is inside the window.
			if (options.now - at <= windowMs) outcome.runs.push(found);
			else outcome.expired.push(found);
		} else {
			outcome.damaged.push(toDamaged(entry));
		}
	}
	outcome.runs.sort(byNewestRun);
	outcome.expired.sort(byNewestRun);
	if (options.policy === "discard") {
		for (const { run } of outcome.runs) {
			discard(run, options.now);
			await writeRun(runsDir, run);
			outcome.discarded.push(run);
		}
		outcome.runs = [];
	}
	return outcome;
}

/**
 * Deletes the runs that are older than `retentionDays`, each after its worktrees
 * are removed, so nothing stale stays in `.git/worktrees/` of the user's
 * repository; a run whose worktree cannot be removed stays and is returned in `failed`.
 *
 * A finished run, `completed`, `errored`, `stopped`, or `superseded`, is counted from `endedAt` and
 * from `createdAt` when the run never ended: whatever its age, the pid of its record is never looked
 * at, since by then it may belong to another process. A run that is still running or
 * paused is kept while its owner is alive; once the owner is dead nothing will ever drive it, so it
 * goes when its record has not changed for the retention, counted from the last write of `run.json`.
 * A directory without a usable record is never touched.
 *
 * One run that cannot be deleted stops nothing: the others are still deleted.
 *
 * @throws What `fs` reports when the runs directory cannot be read.
 */
export async function applyRetention(runsDir: string, options: RetentionOptions): Promise<RetentionResult> {
	const result: RetentionResult = { deleted: [], failed: [], damaged: [] };
	const retentionMs = options.retentionDays * DAY_MS;
	for (const entry of await readRuns(runsDir)) {
		if (!("record" in entry)) {
			result.damaged.push(toDamaged(entry));
			continue;
		}
		const { record } = entry;
		if (!(await pastRetention(record, entry.dir, retentionMs, options.now))) continue;
		try {
			for (const agent of record.agents) {
				if (agent.worktree !== undefined) await removeWorktree(record.cwd, agent.worktree, entry.dir);
			}
			await removeDir(entry.dir);
		} catch (error) {
			result.failed.push({ run: record, reason: messageOf(error) });
			continue;
		}
		result.deleted.push(record);
	}
	return result;
}

// Everything below is shared by the functions above.

/**
 * Whether a run is past its retention and may be deleted: a finished one by the time
 * it ended or was made, a running or paused one by the time its record was last written, and only
 * when the owner of that one is dead.
 */
async function pastRetention(record: RunRecord, dir: string, retentionMs: number, now: number): Promise<boolean> {
	if (!UNSETTLED.has(record.status)) return now - Date.parse(record.endedAt ?? record.createdAt) > retentionMs;
	if (isPidAlive(record.ownerPid)) return false;
	// The last write of the record is the last sign of life of an owner that is gone: `undefined`
	// when the run was removed while it was read, which is nobody's now. A record whose time cannot
	// be read is kept, like a run whose worktree cannot be removed.
	let changedAt: number | undefined;
	try {
		changedAt = await interruptedAt(record, dir);
	} catch {
		return false;
	}
	return changedAt !== undefined && now - changedAt > retentionMs;
}

/** Whether `discardRun` may discard a run: one that reads as running or paused, whatever its record says of its owner, or one that was stopped as interrupted. */
function canBeDiscarded(record: RunRecord): boolean {
	return UNSETTLED.has(record.status) || (record.status === "stopped" && record.stopReason === STOP_REASON_INTERRUPTED);
}

/**
 * One directory of the runs directory: the run it holds, or why it holds none this version can
 * use. `missing` when it holds no `run.json` at all.
 */
type RunEntry = { id: string; dir: string; record: RunRecord } | { id: string; dir: string; reason: string; missing?: true };

/** Reads the record of the directory `dir`, whose name is `id`. Never throws because of what the directory holds. */
async function readRunEntry(dir: string, id: string): Promise<RunEntry> {
	let text: string | undefined;
	try {
		text = await readText(runJsonPath(dir));
	} catch (error) {
		return { id, dir, reason: `its run.json cannot be read: ${messageOf(error)}` };
	}
	if (text === undefined) return { id, dir, missing: true, reason: "it holds no run.json." };
	let value: unknown;
	try {
		value = JSON.parse(text) as unknown;
	} catch (error) {
		return { id, dir, reason: `its run.json holds no JSON: ${messageOf(error)}` };
	}
	const problem = recordProblem(value);
	if (problem !== undefined) return { id, dir, reason: `its run.json is not the record of a run: ${problem}.` };
	const record = value as RunRecord;
	return record.id === id ? { id, dir, record } : { id, dir, reason: `its run.json names the run ${quote(record.id)}.` };
}

/**
 * Reads every directory of the runs directory but `MAKING_DIRECTORY`, where runs are made. A
 * directory that is not there, or that is a file, holds no runs; an entry that is not a directory
 * is not a run, and a link is not followed. Never throws because of what a run directory holds.
 */
async function readRuns(runsDir: string): Promise<RunEntry[]> {
	let entries: Dirent[];
	try {
		entries = await readdir(runsDir, { withFileTypes: true });
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
	const found: RunEntry[] = [];
	for (const entry of entries) {
		if (entry.isDirectory() && entry.name !== MAKING_DIRECTORY) {
			found.push(await readRunEntry(join(runsDir, entry.name), entry.name));
		}
	}
	return found;
}

/** The record of the run `runId`, and an error that says so when no run by that id has a record. */
async function existingRun(runsDir: string, runId: string): Promise<RunRecord> {
	const record = await readRun(runsDir, runId);
	if (record === undefined) throw new Error(`There is no run ${quote(runId)} under ${runsDir}.`);
	return record;
}

/**
 * Why a value that was read as a record is not one this version can use, or `undefined` when it
 * is. Only the top level is checked: the steps, logs, and reports of a run are the driver's to
 * write, and the store never decides anything from what is inside them.
 */
function recordProblem(value: unknown): string | undefined {
	if (!isRecord(value)) return "it is not an object";
	if (value.version !== 1) return `it is written in version ${describe(value.version)}, and this version reads version 1 only`;
	if (!STATUSES.has(value.status as string)) return `its status is ${describe(value.status)}`;
	if (value.stopReason !== undefined && !STOP_REASONS.has(value.stopReason as string)) {
		return `its stop reason is ${describe(value.stopReason)}`;
	}
	for (const [field, kind] of Object.entries(FIELDS) as [PlainField, Kind][]) {
		const held = value[field];
		if (held === undefined) {
			if (!OPTIONAL_FIELDS.has(field)) return `it has no ${field}`;
		} else if (!KIND_CHECKS[kind](held)) {
			return `its ${field} is ${describe(held)}, ${KIND_PROBLEMS[kind]}`;
		}
	}
	if (!isRecord(value.source)) return "its source is not an object";
	if (!SOURCE_KINDS.has(value.source.kind as string)) return `its source is of the kind ${describe(value.source.kind)}`;
	if (value.source.name !== undefined && typeof value.source.name !== "string") return "the name of its source is not a text";
	return undefined;
}

/** Turns an interrupted run into one that was discarded: stopped with the reason `discard`, as a stop leaves it. */
function discard(record: RunRecord, now: number): void {
	record.status = "stopped";
	record.stopReason = STOP_REASON_DISCARD;
	// A run that was stopped as interrupted keeps the time it ended; the discard does not move it.
	record.endedAt ??= new Date(now).toISOString();
	delete record.pausedAt;
	for (const step of record.steps) {
		if (IN_FLIGHT.has(step.state)) step.state = "cancelled";
	}
	for (const hole of record.holes) {
		if (hole.status === "waiting") hole.status = "cancelled";
	}
}

/** Whether a run is interrupted. */
function isInterrupted(record: RunRecord): boolean {
	if (record.status === "stopped") return record.stopReason === STOP_REASON_INTERRUPTED;
	return UNSETTLED.has(record.status) && !isPidAlive(record.ownerPid);
}

/**
 * When a run was interrupted, in ms since the epoch. A run that was stopped as interrupted ended
 * then; a run whose owner died left no time but the last write of its record, whatever an ended
 * time of an earlier stop of the same run says. `undefined` when the record is gone, because the
 * run was removed meanwhile.
 */
async function interruptedAt(record: RunRecord, dir: string): Promise<number | undefined> {
	if (record.status === "stopped" && record.endedAt !== undefined) return Date.parse(record.endedAt);
	try {
		return (await stat(runJsonPath(dir))).mtimeMs;
	} catch (error) {
		if (!isMissing(error)) throw error;
		return undefined;
	}
}

/** The order of a listing: running and paused before settled, then the newest first; two made at the same moment by their id. */
function newestFirst(a: RunRecord, b: RunRecord): number {
	const active = Number(UNSETTLED.has(b.status)) - Number(UNSETTLED.has(a.status));
	if (active !== 0) return active;
	const age = Date.parse(b.createdAt) - Date.parse(a.createdAt);
	if (age !== 0) return age;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The order of a listing, for what an interrupted run is returned as. */
function byNewestRun(a: InterruptedRun, b: InterruptedRun): number {
	return newestFirst(a.run, b.run);
}

/** The damaged run a directory without a usable record is returned as. */
function toDamaged(entry: { id: string; dir: string; reason: string }): DamagedRun {
	return { id: entry.id, path: entry.dir, reason: entry.reason };
}

/** The message `readRun` throws for a directory that holds no usable record. */
function unusable(entry: { id: string; reason: string }): string {
	return `The run ${quote(entry.id)} cannot be used: ${entry.reason}`;
}

/** The JSON of a record as it is written: compact, and with a line break at the end. */
function jsonOf(value: object): string {
	return `${JSON.stringify(value)}\n`;
}

/** Whether `value` is an object and not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether an error says that a path is not there: nothing has that name, or a parent is a file. */
function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * A value as a short text for a problem message: its JSON, cut when it is long. A number that is
 * not one is its text, since JSON has none for it, and a value without JSON is named by its type.
 */
function describe(value: unknown): string {
	const text = describeValue(value);
	return text.length > DESCRIBED_LENGTH ? `${text.slice(0, DESCRIBED_LENGTH)}…` : text;
}

/** The JSON of a value, its text when it has no JSON, and never an error. */
function describeValue(value: unknown): string {
	if (typeof value === "number" && !Number.isFinite(value)) return String(value);
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return `a value of type ${typeof value}`;
	}
}

function quote(value: string): string {
	return JSON.stringify(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
