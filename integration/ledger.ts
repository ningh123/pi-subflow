/**
 * The usage ledger, `usage.jsonl`: the durable accounting projection.
 *
 * One line is appended when an ask settles. Nothing is ever rewritten by hand: an append goes to
 * the end of the file and leaves what is there as it is, so a reader always sees either the lines
 * that were there or those and the new one. A process that dies in the middle of an append leaves
 * a partial last line behind; a reader ignores it, and an append starts a new line after it rather
 * than gluing a row to it.
 *
 * Anything else that is not a row is counted and named when the file is read, never hidden: the
 * reader decides what to tell the user. `repairLedger` is what puts the file right, as the repair
 * pass of a `session_start` runs it: the one write that rewrites, so it goes through
 * `writeFileAtomic`. It adds the rows that run records hold but the ledger lacks, and with `keep`
 * it prunes the rows of the runs that the retention deleted, since the ledger follows run retention.
 * A caller that reads the ledger for its own sake as well plans the repair with `planRepair` and
 * writes it with `writeLedger`, so the file is parsed once.
 *
 * A row is checked before it is written and after it is read, by the same rules, so a line that is
 * not a row can only come from a crash or from another writer.
 */

import { type FileHandle, mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../store/fs.ts";
import { newestRows, type UsageRow } from "./usage.ts";

/** What reading the ledger yields: its rows, the lines that are not a row, and whether its last line is partial. */
export interface LedgerRead {
	/** The rows of the file, in the order they were written. */
	rows: UsageRow[];
	/** One line per line of the file that is not a row, naming the line and what is wrong with it. Empty when the file is clean. */
	corrupt: string[];
	/** Whether the file ends with a line that has no line break: what a process that died while writing leaves. It is ignored. */
	partial: boolean;
}

/** What a repair did. */
export interface LedgerRepair {
	/** The rows of the ledger after the repair. */
	rows: number;
	/** Lines that were not a row and are gone now. */
	corrupt: number;
	/** Rows that shared an ask with a newer row and are gone now. */
	duplicates: number;
	/** Rows taken from the additions. */
	added: number;
	/** Whether the file was rewritten: false when there was nothing to change. */
	rewritten: boolean;
}

/** Whether `value` is an object and not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is a finite number. */
function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** The fields of a usage. */
const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"] as const;

/** Whether `value` reads as a usage: an object with six finite numbers. */
function isUsage(value: unknown): boolean {
	return isRecord(value) && USAGE_FIELDS.every((field) => isFiniteNumber(value[field]));
}

/** Why `value` does not read as a row, or `undefined` when it does. A field that is not known is left alone. */
function rowProblem(value: Record<string, unknown>): string | undefined {
	if (value.version !== 1) return "version is not 1";
	if (!isFiniteNumber(value.at)) return "at is not a finite number";
	for (const field of ["sessionId", "runId", "askId", "state"]) {
		if (typeof value[field] !== "string" || value[field] === "") return `${field} is not a text`;
	}
	for (const field of ["agent", "agentKey", "phase", "cwd"]) {
		if (typeof value[field] !== "string") return `${field} is not a text`;
	}
	for (const field of ["label", "model", "provider", "sessionFile"]) {
		if (value[field] !== undefined && typeof value[field] !== "string") return `${field} is not a text`;
	}
	if (!isUsage(value.usage)) return "usage is not a usage";
	if (typeof value.billed !== "boolean") return "billed is not true or false";
	return undefined;
}

/** The message of an error, or its text. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Whether `error` says that nothing is there by that name. */
function missing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** The text of a file, or an empty text when there is no file by that name. */
async function readText(path: string): Promise<string> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (missing(error)) return "";
		throw error;
	}
}

/** The ledger as it is written: one JSON line per row, each ending with a line break. */
function serialize(rows: readonly UsageRow[]): string {
	return rows.map((row) => `${JSON.stringify(row)}\n`).join("");
}

/**
 * Reads the text of a ledger. What follows the last line break is a partial line and is left
 * alone. A line that is not JSON, or not a row, is counted and named in `corrupt` and left out of
 * `rows`; the rows around it are kept. A line that holds nothing is passed over.
 */
export function parseUsageLedger(text: string): LedgerRead {
	const lines = text.split("\n");
	// What follows the last line break is a partial line, or nothing.
	const last = lines.pop() ?? "";
	const read: LedgerRead = { rows: [], corrupt: [], partial: last !== "" };
	for (const [index, line] of lines.entries()) {
		if (line.trim() === "") continue;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch (error) {
			read.corrupt.push(`line ${index + 1} is not JSON: ${messageOf(error)}`);
			continue;
		}
		if (!isRecord(value)) {
			read.corrupt.push(`line ${index + 1} is not an object`);
			continue;
		}
		const problem = rowProblem(value);
		if (problem !== undefined) {
			read.corrupt.push(`line ${index + 1}: ${problem}`);
			continue;
		}
		read.rows.push(value as unknown as UsageRow);
	}
	return read;
}

/** Reads the ledger at `path`. A file that is not there reads as an empty ledger. */
export async function readUsageLedger(path: string): Promise<LedgerRead> {
	return parseUsageLedger(await readText(path));
}

/** Whether the last byte of an open file is a line break. An empty file ends with one as far as an append is concerned. */
async function endsWithLineBreak(size: number, handle: FileHandle): Promise<boolean> {
	if (size === 0) return true;
	const last = Buffer.alloc(1);
	await handle.read(last, 0, 1, size - 1);
	return last[0] === 0x0a;
}

/**
 * Appends one row as one line. The file is never rewritten: the line goes to the end of it, after
 * a new line break when what is there ends with a partial line, so the row is never glued to what
 * a crash left behind. The directory of the file is made when it is not there.
 *
 * @throws A `TypeError` when the row is not a row, and nothing is written; what `fs` reports when
 *   the line cannot be written.
 */
export async function appendUsageRow(path: string, row: UsageRow): Promise<void> {
	const problem = rowProblem(row as unknown as Record<string, unknown>);
	if (problem !== undefined) {
		throw new TypeError(`The usage row of the ask ${JSON.stringify(row.askId)} is not written: ${problem}.`);
	}
	await mkdir(dirname(path), { recursive: true });
	const handle = await open(path, "a+");
	try {
		const { size } = await handle.stat();
		const prefix = (await endsWithLineBreak(size, handle)) ? "" : "\n";
		await handle.write(`${prefix}${JSON.stringify(row)}\n`);
	} finally {
		await handle.close();
	}
}

/** What a repair may do besides putting the file right. */
export interface LedgerRepairOptions {
	/**
	 * Whether a row of the file stays in the ledger. A row that does not is pruned: the rows of a
	 * run that the retention deleted go that way, since the ledger follows run retention. Left out, every row stays.
	 */
	keep?: (row: UsageRow) => boolean;
	/**
	 * Whether an addition is taken only for an ask the ledger lacks. A repair pass of a session
	 * start wants no more: it reads its additions off the run records, which say what the rows the
	 * ledger wrote itself say, and a file with nothing missing is left as it is. Left out, an
	 * addition for an ask the ledger has is a duplicate like any other, and the newer of the two stays.
	 */
	onlyMissing?: boolean;
}

/** What a repair comes to, with the rows it leaves, so that a caller reads the ledger as it stands without reading the file again. */
export interface LedgerPlan {
	/** The rows of the ledger as the repair leaves them, in their order. */
	rows: UsageRow[];
	/** What the repair changed, as `repairLedger` reports it. */
	repair: LedgerRepair;
	/** The rows that left the ledger because `keep` refused them. */
	pruned: number;
}

/** The key an ask is known by in a ledger: its run and its id. */
function askKey(row: UsageRow): string {
	return JSON.stringify([row.runId, row.askId]);
}

/**
 * Plans what `repairLedger` would do from what a reading of the ledger holds, without reading or
 * writing anything: the lines that are not a row and the partial last line are gone, of two rows
 * for one ask the newer one stays, the additions come in, and the rows that `keep` refuses go.
 * The rows keep their order and every field they were written with.
 *
 * @throws A `TypeError` when an addition is not a row; nothing is planned then.
 */
export function planRepair(read: LedgerRead, additions: readonly UsageRow[] = [], options: LedgerRepairOptions = {}): LedgerPlan {
	for (const row of additions) {
		const problem = rowProblem(row as unknown as Record<string, unknown>);
		if (problem !== undefined) {
			throw new TypeError(`The addition for the ask ${JSON.stringify(row.askId)} is not a row: ${problem}.`);
		}
	}
	const kept = options.keep === undefined ? read.rows : read.rows.filter(options.keep);
	const pruned = read.rows.length - kept.length;
	const present = new Set(kept.map(askKey));
	const taken = options.onlyMissing === true ? additions.filter((row) => !present.has(askKey(row))) : [...additions];
	const rows = newestRows([...kept, ...taken]);
	const added = rows.filter((row) => taken.includes(row)).length;
	const duplicates = kept.length + taken.length - rows.length;
	const rewritten = read.partial || read.corrupt.length > 0 || duplicates > 0 || added > 0 || pruned > 0;
	return {
		rows,
		pruned,
		repair: { rows: rows.length, corrupt: read.corrupt.length, duplicates, added, rewritten },
	};
}

/**
 * Rewrites the ledger with `rows` in one atomic write, each as one JSON line. The directory of
 * the file is made when the file is written.
 *
 * @throws What `fs` reports when the file cannot be rewritten.
 */
export async function writeLedger(path: string, rows: readonly UsageRow[]): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFileAtomic(path, serialize(rows));
}

/**
 * Puts the ledger right, in one atomic write: the lines that are not a row and the partial last
 * line are gone, and of two rows for one ask the newer one stays. `additions` are rows that run
 * records hold and the ledger lacks, as a repair pass of a `session_start` finds them; one for an
 * ask the ledger already has is a duplicate like any other, and the newer of the two stays, unless
 * `options` says otherwise. With `options.keep`, a row it refuses is pruned: the ledger follows
 * run retention.
 *
 * A file with nothing to change is left as it is, and where there is no file and nothing to add,
 * none is written. The directory of the file is made when the file is written.
 *
 * @throws A `TypeError` when an addition is not a row, and nothing is written; what `fs` reports
 *   when the file cannot be read or rewritten.
 */
export async function repairLedger(
	path: string,
	additions: readonly UsageRow[] = [],
	options: LedgerRepairOptions = {},
): Promise<LedgerRepair> {
	const plan = planRepair(parseUsageLedger(await readText(path)), additions, options);
	if (plan.repair.rewritten) await writeLedger(path, plan.rows);
	return plan.repair;
}
