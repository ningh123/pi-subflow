/**
 * The file system helpers the store modules share: creating, reading, replacing, copying, and
 * removing the files and directories of run data, and telling whether a process is alive.
 *
 * Run data is rewritten while something else may read it, so a file is never written in place:
 * `writeFileAtomic` writes a temporary file beside it and renames it over the old one. Reading
 * tells a file that is not there from one that cannot be read: only a missing file reads as
 * `undefined`, and every other failure is thrown.
 */

import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The end of the name of the temporary file `writeFileAtomic` writes before it renames. */
const TEMPORARY_SUFFIX = ".tmp";

/** Byte counts of the random part of a temporary file name. */
const TEMPORARY_RANDOM_BYTES = 6;

/** Creates a directory with every directory above it. A directory that exists already is fine. */
export async function ensureDir(path: string): Promise<void> {
	await mkdir(path, { recursive: true });
}

/**
 * Whether a file or a directory is there. False only when the file system says that nothing is
 * by that name; an error such as a denied permission is thrown, because then nobody can tell.
 */
export async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (isMissing(error)) {
			return false;
		}
		throw error;
	}
}

/** The text of a file, or `undefined` when there is no file by that name. */
export async function readText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (isMissing(error)) {
			return undefined;
		}
		throw error;
	}
}

/**
 * The JSON of a file, or `undefined` when there is no file by that name. A file that is there
 * but holds no JSON is an error that names the file: a corrupt record must not read as absent.
 */
export async function readJson(path: string): Promise<unknown | undefined> {
	const text = await readText(path);
	if (text === undefined) {
		return undefined;
	}
	try {
		return JSON.parse(text) as unknown;
	} catch (error) {
		throw new Error(`Cannot parse ${path} as JSON: ${(error as Error).message}`, { cause: error });
	}
}

/**
 * Writes a file in one step: the data goes to a temporary file in the same directory, whose name
 * nothing else uses, and that file is renamed over `path`. A reader therefore always sees either
 * the whole old file or the whole new one, whatever happens to this process while it writes.
 *
 * The directory of the file has to exist. The file is not synced to the disk: `run.json` is
 * rewritten as often as every 100 ms, and syncing every rewrite would cost more than a lost
 * latest status is worth.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array): Promise<void> {
	const temporary = `${path}.${process.pid}.${randomBytes(TEMPORARY_RANDOM_BYTES).toString("hex")}${TEMPORARY_SUFFIX}`;
	try {
		await writeFile(temporary, data);
		await rename(temporary, path);
	} catch (error) {
		// The failure to write is the error to report. The temporary file is removed when it
		// exists, and a failure to remove it changes nothing: nothing reads a temporary file.
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** Removes a directory with everything in it. A directory that is not there is not an error. */
export async function removeDir(path: string): Promise<void> {
	await rm(path, { recursive: true, force: true });
}

/**
 * Whether a process with this id can be signalled, which tells a running owner from a crashed
 * one. Signal `0` checks without sending anything: a process that is not
 * there answers `ESRCH`, and a process of another user answers with a denied permission, which
 * means that it is alive. Any other failure also reads as alive, so an unknown error never makes
 * the caller take over a run whose owner may well be running.
 */
export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Copies a directory with everything in it into `to`, which is created when it is not there.
 * Where the destination has something of the same name, the source wins: a file is replaced and
 * a directory is merged into. A symbolic link is copied as a link with its target unchanged and
 * is never followed, so a link out of the directory copies nothing from outside it.
 *
 * `from` has to exist: a directory that is not there is an error, so that a wrong path never
 * copies nothing in silence. When `from` is itself a link to a directory, the directory's
 * content is copied. The walk is written out rather than left to `fs.cp`, which on Node 24
 * fails when the destination already holds a link the source has too.
 */
export async function copyDir(from: string, to: string): Promise<void> {
	const entries = await readdir(from, { withFileTypes: true });
	await mkdir(to, { recursive: true });
	for (const entry of entries) {
		const source = join(from, entry.name);
		const target = join(to, entry.name);
		if (entry.isDirectory()) {
			await copyDir(source, target);
		} else if (entry.isSymbolicLink()) {
			await rm(target, { recursive: true, force: true });
			await symlink(await readlink(source), target);
		} else if (entry.isFile()) {
			await copyFile(source, target);
		}
		// An entry of another kind, such as a socket, holds no content to copy and is left out.
	}
}

/** Whether an error says that a path is not there: nothing has that name, or a parent is a file. */
function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}
