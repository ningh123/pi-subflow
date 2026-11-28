/**
 * The workspace as a workflow script is allowed to see it: reading files, asking git, and running
 * commands. These are the host functions behind `files.*`, `git.*`, and
 * `world.run`.
 *
 * Every function takes the workspace path first and keeps to it: a path is resolved inside the
 * workspace, the file walk never leaves it, and a command runs in it without a shell. Each failure
 * rejects with an error whose `code` is `ReadError`, `GitError`, or `WorldError`; the driver hands
 * the code and the message to the script, which may catch them.
 */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { type Dirent, constants as fsConstants, realpathSync } from "node:fs";
import { type FileHandle, open, readdir, realpath, rm, stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join, matchesGlob, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { readText, writeFileAtomic } from "../store/fs.ts";
import { EvaluationError, matchLines } from "./regex-worker.ts";

/** The most results `globFiles` and `grepFiles` return; one more rejects. */
const MAX_MATCHES = 2000;
/** The largest file `readFileIn` returns. */
const MAX_READ_BYTES = 1024 * 1024;
/** The most text of matching lines `grepFiles` returns. */
const MAX_GREP_BYTES = 256 * 1024;
/** A longer line is not searched: it can never be part of a result under the 256 KiB cap, and holding one is what the streaming search avoids. */
const MAX_GREP_LINE_BYTES = 1024 * 1024;
const GREP_CHUNK_BYTES = 64 * 1024;
/**
 * How long the worker may take to test one batch of lines before the search fails: a sane
 * expression answers in milliseconds, so this is ample, and a hostile one is ended with its search
 * instead of holding a worker forever. No setting carries it; the caps of the world are its own.
 */
export const GREP_TIMEOUT_MS = 5000;
/** The largest diff `gitDiff` returns. */
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_LOG_COMMITS = 100;
/** Everything git may print for one call. No facade cap is this high; it only keeps an answer from exhausting memory. */
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Everything a command may print when its output is kept in full. */
const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 300_000;
/** The longest delay `setTimeout` accepts. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** How long a stopped command may take to honor SIGTERM before it is killed. */
export const KILL_GRACE_MS = 5000;
/** How much longer a command that survived SIGKILL may hold its caller: it cannot be stopped, but the caller must not hang. */
export const KILL_FALLBACK_MS = 5000;
/**
 * How often, and for how long, the process group of a stopped command is watched once the command itself has
 * ended. A process that has ended stays in its group until its parent has waited for it, so a group looks inhabited
 * for a moment after everything in it is gone; what is still there after the wait ignored SIGTERM.
 */
const TREE_POLL_MS = 25;
const TREE_WAIT_MS = 500;
/**
 * The file of a run directory that holds the commands the run started and has not taken back, one
 * entry each with the pid, the command line, and the start time. A host that is killed outright
 * leaves its commands running in a session of their own, with nothing left to time them out; this
 * is what the next host finds them by (`endLeftoverCommands`).
 */
const COMMANDS_FILE = "commands.json";
/** The most characters of a command line the record keeps. */
const MAX_RECORDED_COMMAND_LENGTH = 200;
/**
 * How far the start time of a process may lie from the moment its command was recorded as started:
 * `ps` gives it in whole seconds. A process that took the id over since started at another time,
 * unless every id of the system was handed out again within this distance, which the usual range of
 * ids does not allow in two seconds.
 */
const START_TOLERANCE_MS = 2000;
const SECOND_MS = 1000;
/** How long `ps` may take to list what runs; a system that cannot answer that is not asked further. */
const PS_TIMEOUT_MS = 10_000;
/** What PowerShell prints, on Windows, where there is no `ps`: the id and the start time of each process. */
const WINDOWS_START_TIMES = [
	"-NoProfile",
	"-NonInteractive",
	"-Command",
	"Get-Process | ForEach-Object { '{0} {1}' -f $_.Id, $_.StartTime.ToUniversalTime().ToString('o') }",
];

/** Entries the file walk never enters: version control metadata and installed packages, which hold far more files than a script means to read. */
const SKIPPED_ENTRIES = new Set([".git", ".hg", ".svn", ".bzr", ".jj", "node_modules"]);
/** What git sets for a hook or an alias it runs, which names a repository other than the one a command is run in. */
const GIT_CONTEXT_VARIABLES = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
];
/** A file is binary, and neither read nor searched, when it holds this byte. */
const BINARY_BYTE = 0;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const FIELD_SEPARATOR = "\x1f";
const EMPTY: Buffer = Buffer.alloc(0);

/** A workspace read failed: a path leaves the workspace, a file is missing or too large, a pattern is invalid, or a cap was hit. */
export class ReadError extends Error {
	readonly code = "ReadError";

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ReadError";
	}
}

/** What git said when a command failed. */
export interface GitFailure {
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** A git call failed, or was made outside a repository. The git functions reject with nothing else. */
export class GitError extends Error {
	readonly code = "GitError";
	/** The exit status and the output of the failed command; absent when git could not be run at all. */
	readonly exitCode?: number;
	readonly stdout?: string;
	readonly stderr?: string;

	constructor(message: string, failure?: GitFailure, options?: ErrorOptions) {
		super(message, options);
		this.name = "GitError";
		if (failure !== undefined) {
			this.exitCode = failure.exitCode;
			this.stdout = failure.stdout;
			this.stderr = failure.stderr;
		}
	}
}

/** A command could not be run to its end: it failed to start, timed out, or printed more than its output mode keeps. */
export class WorldError extends Error {
	readonly code = "WorldError";

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "WorldError";
	}
}

/**
 * A command was ended because the run it belonged to was stopped, which is no failure of the command or of the
 * world. The code is the one the driver gives a script for a stopped run.
 */
export class CancelledError extends Error {
	readonly code = "Cancelled";

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "CancelledError";
	}
}

/** One matching line, as `files.grep` returns it. */
export interface GrepMatch {
	/** Workspace-relative POSIX path of the file. */
	path: string;
	/** One-based line number of the line. */
	line: number;
	/** The line without its line terminator. */
	text: string;
}

/** How `files.grep` bounds the time an expression may take. */
export interface GrepOptions {
	/** Milliseconds the worker may take to test one batch of lines before the search fails; the default is 5000. */
	timeoutMs?: number;
}

/** The working tree of the workspace, as `git.status` returns it. Paths are workspace-relative. */
export interface GitStatus {
	/** The checked-out branch; absent when HEAD is detached. */
	branch?: string;
	/** True when nothing is staged, modified, or untracked. */
	clean: boolean;
	/** Paths whose index entry differs from HEAD: staged for the next commit. */
	staged: string[];
	/** Paths whose working-tree content differs from the index. A conflicted path is listed here and in `staged`. */
	unstaged: string[];
	/** Paths git does not track, honouring `.gitignore`. A directory that holds no tracked file is one entry ending in a slash. */
	untracked: string[];
}

/** One commit, as `git.log` returns it. */
export interface GitCommit {
	/** Full commit hash. */
	hash: string;
	/** First line of the commit message. */
	subject: string;
	/** Author name. */
	author: string;
	/** Author date, ISO 8601. */
	date: string;
}

/** The output of a git command that succeeded. */
export interface GitResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** How `world.run` may limit and shape a command. */
export interface RunCommandOptions {
	/** Milliseconds the command may take; the default is 300000. */
	timeoutMs?: number;
	/** `"full"` keeps everything and rejects over 16 MiB, `"discard"` keeps nothing, `{ tail: n }` keeps the last n bytes of each stream. */
	output?: "full" | "discard" | { tail: number };
}

/** What a test, or a session with other needs, changes about how a stopped command is ended. */
export interface RunCommandOverrides {
	/** How long a stopped command may take to honor SIGTERM before it is killed. Omitted is `KILL_GRACE_MS`. */
	killGraceMs?: number;
	/** How much longer a command that survived SIGKILL may hold its caller. Omitted is `KILL_FALLBACK_MS`. */
	killFallbackMs?: number;
}

/** A command a run started and has not taken back: one entry of `<runDir>/commands.json`. */
export interface RecordedCommand {
	/** The id of the process the command ran as, which on POSIX leads the process group of the command. */
	pid: number;
	/** The command and its arguments on one line, cut short when long. */
	command: string;
	/** When the command was started, in ISO 8601. */
	startedAt: string;
}

/** The outcome of one command, whatever its exit status. */
export interface WorldRunResult {
	/** 0 on success, the process's own code otherwise; 128 plus the signal number when a signal ended it, and -1 when neither is known. */
	exitCode: number;
	stdout: string;
	stderr: string;
}

/**
 * Resolve a path the script gave against the workspace and return the absolute path. An absolute
 * path must already be inside the workspace. A leading `"@"` is dropped first: some models write a
 * workspace path the way they reference a file in a conversation.
 *
 * Throws a `ReadError` for a path that is empty, ends up outside the workspace, or leads outside
 * it through a symbolic link, so callers that are async get the rejection for free.
 */
export function resolveInside(workspace: string, path: string): string {
	if (typeof path !== "string") {
		throw new ReadError(`path must be a string, not ${typeof path}`);
	}
	if (path.includes("\0")) {
		throw new ReadError(`path must not contain a NUL byte: ${quote(path)}`);
	}
	const given = path.startsWith("@") ? path.slice(1) : path;
	if (given.trim() === "") {
		throw new ReadError(`path is empty: ${quote(path)}`);
	}
	const root = resolve(workspace);
	const target = resolve(root, given);
	if (isUnder(root, target)) {
		// A path that sits inside as written may still lead outside through a symbolic link planted
		// in the workspace, so where it really leads is held to the real root too.
		if (!leadsOutside(root, target)) {
			return target;
		}
	} else if (resolvesUnder(root, target)) {
		// The workspace may be reachable under a second name, as /tmp is /private/tmp on macOS; a
		// path is inside as well when it leads to the same place.
		return target;
	}
	throw new ReadError(`path escapes the workspace: ${quote(path)}`);
}

/**
 * Workspace-relative POSIX paths of the files that match a glob, sorted.
 *
 * A pattern is matched with `path.matchesGlob` against the whole path, so `*.ts` names files at the
 * top level only and a `**` segment crosses directories. Only files are returned, directories are
 * not, and a dot entry matches only a pattern segment that starts with a dot. The walk enters no
 * version control directory and no `node_modules`, and does not follow a symbolic link to a
 * directory.
 *
 * Rejects with a `ReadError` over 2000 matches, or for an empty or absolute pattern, one with a
 * `.` or `..` segment, or one with an unclosed `[` or `{`.
 */
export async function globFiles(workspace: string, pattern: string): Promise<string[]> {
	validateGlob(pattern, "glob pattern");
	const matches: string[] = [];
	let overflow = false;
	await walkFiles(workspace, (relativePath) => {
		if (!matchesGlob(relativePath, pattern)) {
			return true;
		}
		// One match over the cap settles the outcome, so the walk stops there.
		if (matches.length === MAX_MATCHES) {
			overflow = true;
			return false;
		}
		matches.push(relativePath);
		return true;
	});
	if (overflow) {
		throw new ReadError(`more than ${MAX_MATCHES} files match ${quote(pattern)}; narrow the pattern`);
	}
	return matches.sort();
}

/**
 * Read one workspace file as UTF-8 text.
 *
 * Rejects with a `ReadError` for a path outside the workspace, a missing file, anything but a
 * regular file, a file with a NUL byte, and a file over 1 MiB.
 */
export async function readFileIn(workspace: string, path: string): Promise<string> {
	const root = resolve(workspace);
	const target = resolveInside(root, path);
	const name = quote(toPosix(relative(root, target)));
	let handle: FileHandle;
	try {
		// Without blocking, so that opening a FIFO returns at once instead of waiting for a writer.
		handle = await open(target, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
	} catch (error) {
		throw new ReadError(`${name} ${cannotBeOpened(error)}`, { cause: error });
	}
	try {
		const stats = await handle.stat();
		if (!stats.isFile()) {
			throw new ReadError(`${name} is not a regular file`);
		}
		if (stats.size > MAX_READ_BYTES) {
			throw new ReadError(`${name} is larger than ${formatSize(MAX_READ_BYTES)}`);
		}
		// The buffer stops one byte past the cap, so a file that grows while it is read is caught too.
		const buffer = Buffer.allocUnsafe(MAX_READ_BYTES + 1);
		let length = 0;
		while (length <= MAX_READ_BYTES) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
			if (bytesRead === 0) {
				break;
			}
			length += bytesRead;
		}
		if (length > MAX_READ_BYTES) {
			throw new ReadError(`${name} is larger than ${formatSize(MAX_READ_BYTES)}`);
		}
		const content = buffer.subarray(0, length);
		if (content.includes(BINARY_BYTE)) {
			throw new ReadError(`${name} is a binary file, not UTF-8 text`);
		}
		return content.toString("utf8");
	} finally {
		await handle.close();
	}
}

/**
 * Search file contents with a JavaScript regular expression and return one entry per matching
 * line, files in sorted order and lines by number.
 *
 * The expression is tested against each line on its own, so `^` and `$` are the ends of the line.
 * The testing runs in a worker, off the event loop of the host, and `timeoutMs` (5000 by default)
 * bounds what one batch of lines may cost: a search past it fails with a `ReadError`, and the next
 * search starts with a fresh worker. A `glob` narrows the files with the same matching as
 * `globFiles`; without one the search covers what `files.glob("**")` lists, which leaves out every
 * dot entry. Binary files, files that cannot be read, and lines longer than 1 MiB are passed over.
 *
 * Rejects with a `ReadError` for an invalid expression or glob, one that cannot be tested in time,
 * over 2000 matches, or over 256 KiB of matching text.
 */
export async function grepFiles(workspace: string, pattern: string, glob?: string, options?: GrepOptions): Promise<GrepMatch[]> {
	if (typeof pattern !== "string") {
		throw new ReadError(`grep pattern must be a string, not ${describe(pattern)}`);
	}
	const timeoutMs = grepTimeout(options);
	// This first call compiles the pattern in the worker, so an invalid one is reported before the workspace is touched, as it always was.
	try {
		await matchLines(pattern, [], timeoutMs);
	} catch (error) {
		throw searchError(pattern, error);
	}
	if (glob !== undefined) {
		validateGlob(glob, "glob");
	}
	const root = resolve(workspace);
	const files: string[] = [];
	await walkFiles(root, (relativePath) => {
		if (matchesGlob(relativePath, glob ?? "**")) {
			files.push(relativePath);
		}
		return true;
	});
	files.sort();

	const test = async (lines: string[]): Promise<number[]> => {
		try {
			return await matchLines(pattern, lines, timeoutMs);
		} catch (error) {
			throw searchError(pattern, error);
		}
	};
	const matches: GrepMatch[] = [];
	let textBytes = 0;
	const chunk = Buffer.allocUnsafe(GREP_CHUNK_BYTES);
	for (const relativePath of files) {
		const matchesBefore = matches.length;
		const bytesBefore = textBytes;
		let isText: boolean;
		try {
			isText = await searchFile(join(root, relativePath), test, chunk, (line, text, bytes) => {
				matches.push({ path: relativePath, line, text });
				textBytes += bytes;
				// Reading on would only add to a result that is already refused.
				return matches.length <= MAX_MATCHES && textBytes <= MAX_GREP_BYTES;
			});
		} catch (error) {
			// A search the worker could not finish fails the whole call; one unreadable file is passed over like a binary one, for it must no more make the workspace unsearchable than one unreadable directory.
			if (error instanceof ReadError) {
				throw error;
			}
			if (!isPassedOver(error)) {
				throw new ReadError(`${quote(relativePath)} cannot be searched: ${errorMessage(error)}`, { cause: error });
			}
			isText = false;
		}
		// A binary file contributes nothing, not even the lines before its first NUL byte.
		if (!isText) {
			matches.length = matchesBefore;
			textBytes = bytesBefore;
			continue;
		}
		if (matches.length > MAX_MATCHES) {
			throw new ReadError(`more than ${MAX_MATCHES} lines match ${quote(pattern)}; narrow the pattern or the glob`);
		}
		if (textBytes > MAX_GREP_BYTES) {
			throw new ReadError(
				`the lines matching ${quote(pattern)} come to more than ${formatSize(MAX_GREP_BYTES)}; narrow the pattern or the glob`,
			);
		}
	}
	return matches;
}

/**
 * Run git in the workspace and return what it printed. Rejects with a `GitError` when git cannot be
 * run, exits with a status other than 0 (outside a repository it exits with 128), or does not
 * finish.
 */
export function git(workspace: string, args: string[]): Promise<GitResult> {
	return runGit(resolve(workspace), args);
}

/**
 * Workspace-relative paths that changed, sorted.
 *
 * Without a base: every path of `gitStatus`, that is the modified tracked files and the untracked
 * ones. With a base, which must name a single revision: the tracked files whose current state
 * differs from that revision, uncommitted edits included and untracked files not. Changes outside
 * the workspace are not reported when it is a directory of a larger repository.
 */
export async function gitChangedFiles(workspace: string, base?: string): Promise<string[]> {
	const root = resolve(workspace);
	if (base === undefined || base === "") {
		const status = await gitStatus(root);
		return [...new Set([...status.staged, ...status.unstaged, ...status.untracked])].sort();
	}
	const prefix = await workspacePrefix(root);
	const { stdout } = await runGit(root, [
		"diff",
		"--name-only",
		"-z",
		"--no-ext-diff",
		"--no-textconv",
		validateBase(base),
		"--",
		".",
	]);
	return splitZero(stdout)
		.flatMap((name) => {
			const inside = insideWorkspace(name, prefix);
			return inside === undefined ? [] : [inside];
		})
		.sort();
}

/**
 * The unified diff of the working tree against a base, HEAD by default, over the whole workspace
 * or over one workspace-relative path. A path that names the workspace itself, `"."` or `"./"`, is
 * no path at all. Rejects with a `GitError` over 512 KiB of diff.
 */
export async function gitDiff(workspace: string, base?: string, path?: string): Promise<string> {
	const root = resolve(workspace);
	const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
	args.push(base === undefined || base === "" ? "HEAD" : validateBase(base));
	if (path !== undefined) {
		// The pathspec stands behind "--", so it can never be read as an option. The workspace
		// itself comes out as an empty path, which git refuses: it is the whole diff, not a pathspec.
		const inside = gitPath(root, path);
		if (inside !== "") {
			args.push("--", inside);
		}
	}
	const { stdout } = await runGit(root, args, { maxBytes: MAX_DIFF_BYTES });
	return stdout;
}

/** What `gitStatus` passes over. */
export interface GitStatusOptions {
	/**
	 * Workspace-relative paths of directories whose entries are left out, staged, unstaged, and
	 * untracked alike. Untracked files are then listed one by one, so that a file under one of them
	 * is never hidden inside an entry for its directory.
	 */
	ignore?: string[];
}

/**
 * The working-tree status of the workspace from `git status --porcelain=v1 -z`: what is staged,
 * unstaged, and untracked, whether the tree is clean, and which branch is checked out. Rejects with
 * a `GitError` outside a repository. With `options.ignore` the entries under those directories are
 * no part of the answer.
 */
export async function gitStatus(workspace: string, options: GitStatusOptions = {}): Promise<GitStatus> {
	const root = resolve(workspace);
	const prefix = await workspacePrefix(root);
	const ignored = options.ignore ?? [];
	// The untracked mode is named so that a `status.showUntrackedFiles` setting cannot hide files.
	const { stdout } = await runGit(root, [
		"status",
		"--porcelain=v1",
		"-z",
		`--untracked-files=${ignored.length === 0 ? "normal" : "all"}`,
		"--",
		".",
	]);
	const status = parseStatus(stdout, prefix);
	const kept = (paths: string[]): string[] =>
		paths.filter((path) => !ignored.some((directory) => path.startsWith(`${directory}/`)));
	const staged = kept(status.staged);
	const unstaged = kept(status.unstaged);
	const untracked = kept(status.untracked);
	const clean = staged.length === 0 && unstaged.length === 0 && untracked.length === 0;
	const branch = (await runGit(root, ["branch", "--show-current"])).stdout.trim();
	return branch === "" ? { clean, staged, unstaged, untracked } : { branch, clean, staged, unstaged, untracked };
}

/**
 * The most recent commits of the repository, newest first, at most `count` of them (20 by default).
 * Rejects with a `GitError` for a `count` outside 0 to 100 and outside a repository; a repository
 * without commits has an empty history.
 */
export async function gitLog(workspace: string, count = 20): Promise<GitCommit[]> {
	if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > MAX_LOG_COMMITS) {
		throw new GitError(`count must be an integer from 0 to ${MAX_LOG_COMMITS}, not ${describe(count)}`);
	}
	const args = ["log", "-z", `--max-count=${count}`, "--format=%H%x1f%s%x1f%an%x1f%aI"];
	let stdout: string;
	try {
		stdout = (await runGit(resolve(workspace), args)).stdout;
	} catch (error) {
		if (error instanceof GitError && error.stderr?.includes("does not have any commits yet")) {
			return [];
		}
		throw error;
	}
	const commits: GitCommit[] = [];
	for (const record of splitZero(stdout)) {
		const fields = record.split(FIELD_SEPARATOR);
		if (fields.length < 4) {
			continue;
		}
		// The author and the date are the last two fields, so a subject that holds the separator itself is what lies between.
		const [hash, ...rest] = fields;
		commits.push({
			hash,
			subject: rest.slice(0, -2).join(FIELD_SEPARATOR),
			author: rest.at(-2) ?? "",
			date: rest.at(-1) ?? "",
		});
	}
	return commits;
}

/**
 * Run a command in the workspace: `cmd` with `args`, no shell, standard input at end of file.
 *
 * Resolves with the outcome for any exit status. A signal ends the command with 128 plus the
 * signal number, as a shell reports it. Rejects with a `WorldError` when the command cannot be
 * started, runs past `timeoutMs` (300000 by default), or, with the default `output: "full"`, prints
 * more than 16 MiB; `"discard"` returns empty strings and `{ tail: n }` the last n bytes of each
 * stream, whatever the command printed.
 *
 * A command that has to be stopped, by its timeout, by its output, or by `signal`, is ended
 * together with every process it started. On POSIX it runs in a process group of its own, which
 * whatever it starts joins: the whole group gets SIGTERM and, 5 seconds later, SIGKILL. On Windows
 * `taskkill /T /F` ends the tree. Out of reach is a process that left the group itself, by calling
 * `setsid`, and so is what a command that ended on its own left running.
 *
 * `signal` is the abort signal of the run: stopping the run ends its commands through it, and the
 * promise then rejects with a `CancelledError`. On POSIX it is the only thing that ends a command
 * before its time: a command is in a session of its own, so an interrupt from the terminal of this
 * process does not reach it, and a run stopped without its signal leaves its commands running.
 *
 * `overrides` exists for tests: `killGraceMs` and `killFallbackMs` shorten the two grace periods of
 * a stopped command, which are 5 seconds each in production. Omitted, nothing changes.
 *
 * At most `MAX_CONCURRENT_COMMANDS` commands of a session run at once; a command over that waits
 * for its turn, in the order it was asked for, and is not started at all when its run is stopped
 * while it waits. Its timeout counts from its start, not from when it was asked for.
 *
 * A command of a run is given the run's directory as `runDir`: the command is then on record in
 * `<runDir>/commands.json` from its start until nothing of it is left to end, so that
 * `endLeftoverCommands` can find it when this process is lost meanwhile. A command that ends on its
 * own is taken off the record as it ends: what it left running is out of reach. One that is being
 * stopped stays on record until its process group is gone or its escalation to SIGKILL has run, so
 * that whatever ignored SIGTERM is still found when this process exits within the grace period. A
 * record that cannot be written or removed is no failure of the command.
 */
export async function runCommand(
	workspace: string,
	cmd: string,
	args: string[],
	opts?: RunCommandOptions,
	signal?: AbortSignal,
	overrides?: RunCommandOverrides,
	runDir?: string,
): Promise<WorldRunResult> {
	if (typeof cmd !== "string" || cmd === "") {
		throw new WorldError(`cmd must be a non-empty string, not ${describe(cmd)}`);
	}
	if (args !== undefined && !isStringArray(args)) {
		throw new WorldError(`the arguments of ${quote(cmd)} must be an array of strings without NUL bytes`);
	}
	const settings = commandSettings(cmd, opts, overrides);
	if (signal?.aborted) {
		// Nothing is started for a run that is over.
		throw new CancelledError(`${quote(cmd)} was not started: its run was stopped`, { cause: signal.reason });
	}
	const giveBack = await turns.acquire(settings.label, signal);
	try {
		if (signal?.aborted) {
			// The run was stopped while the command waited for its turn.
			throw new CancelledError(`${quote(cmd)} was not started: its run was stopped`, { cause: signal.reason });
		}
		const record = runDir === undefined ? undefined : commandRecorder(resolve(runDir), [cmd, ...(args ?? [])]);
		const result = await spawnCollect(resolve(workspace), cmd, args ?? [], { ...settings, signal, record });
		return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		if (!(error instanceof ProcessFailure)) {
			throw error;
		}
		if (error.kind === "aborted") {
			throw new CancelledError(error.message, { cause: signal?.reason ?? error });
		}
		const hint =
			error.kind === "output" ? '; pass { output: "discard" } or { output: { tail: n } } for a command that prints more' : "";
		throw new WorldError(`${error.message}${hint}`, { cause: error });
	} finally {
		giveBack();
	}
}

/**
 * End every command the run in `runDir` still has on record that runs to this day, and return what
 * was ended. A command is on record when the host that started it was lost before it ended: killed
 * outright, or exited within the grace period of a stop. Each gets SIGTERM, and SIGKILL 5 seconds
 * later if it is still there, together with every process it started that stayed in its group.
 *
 * A recorded id is signalled only once it is sure to be the command's own, for an id is handed out
 * again. A process that has the id now is the command when it started when the command was
 * recorded as started; another process is left alone. The command's process may be over while what
 * it started is still in its process group: that group is signalled, for an id is not handed out
 * again while a group uses it as its id. What ended already is dropped from the record, and so is
 * an entry that was taken over by another process; one that cannot be told either way, where no
 * process table can be read, stays on record and is not ended.
 *
 * Rejects with a `WorldError` when the record of the run cannot be read. `overrides` shortens the
 * grace periods for a test, as it does for `runCommand`.
 */
export async function endLeftoverCommands(runDir: string, overrides?: RunCommandOverrides): Promise<RecordedCommand[]> {
	const directory = resolve(runDir);
	const entries = await readCommands(directory);
	if (entries.length === 0) {
		return [];
	}
	const graceMs = overrides?.killGraceMs ?? KILL_GRACE_MS;
	const fallbackMs = overrides?.killFallbackMs ?? KILL_FALLBACK_MS;
	const ended: RecordedCommand[] = [];
	const kept: RecordedCommand[] = [];
	let running: RecordedCommand[] = [];
	let table = await startTimes();
	for (const entry of entries) {
		const state = await leftoverOf(entry, table);
		if (state === "unknown") {
			kept.push(entry);
		} else if (state === "ours") {
			ended.push(entry);
			running.push(entry);
			signalLeftover(entry.pid, "SIGTERM");
		}
	}
	running = await whileTheyLast(running, graceMs);
	if (running.length > 0) {
		// The grace period went by: what is still there gets SIGKILL, after the same check was made again.
		table = await startTimes();
		const stubborn: RecordedCommand[] = [];
		for (const entry of running) {
			if ((await leftoverOf(entry, table)) === "ours") {
				stubborn.push(entry);
				signalLeftover(entry.pid, "SIGKILL");
			}
		}
		await whileTheyLast(stubborn, fallbackMs);
	}
	await updateCommands(directory, () => kept);
	return ended;
}

// Everything below is shared by the functions above.

function isUnder(root: string, target: string): boolean {
	return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

function resolvesUnder(root: string, target: string): boolean {
	try {
		return isUnder(realpathSync(root), realpathSync(target));
	} catch {
		// A path that leads nowhere has no place to compare; the verdict on the paths as written stands.
		return false;
	}
}

/**
 * Whether a path that sits inside the workspace as written really leads outside it, through a
 * symbolic link planted in the workspace. Where the path leads is compared with where the root
 * really is, so a workspace that is itself reachable under a second name, as /tmp is
 * /private/tmp on macOS, keeps working. A path that leads nowhere cannot be read, so it does not
 * count as outside here; the open reports it as missing.
 */
function leadsOutside(root: string, target: string): boolean {
	try {
		return !isUnder(realpathSync(root), realpathSync(target));
	} catch {
		return false;
	}
}

function validateGlob(pattern: string, what: string): void {
	if (typeof pattern !== "string" || pattern === "") {
		throw new ReadError(`${what} must be a non-empty string, not ${describe(pattern)}`);
	}
	const segments = pattern.split("/");
	if (pattern.startsWith("/") || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
		throw new ReadError(`${what} must be relative to the workspace, with no empty, ".", or ".." segment: ${quote(pattern)}`);
	}
	// `path.matchesGlob` reads an unclosed "[" or "{" as an ordinary character, so "src/*.{ts,js"
	// quietly matches nothing. A pattern that cannot be what was meant is refused instead.
	let inClass = false;
	let groups = 0;
	for (let index = 0; index < pattern.length; index++) {
		const character = pattern[index];
		if (inClass) {
			// A "]" that opens the class ("[]a]" or "[^]a]") is a member of it, not its end.
			const before = pattern[index - 1];
			if (character === "]" && before !== "[" && !(before === "^" && pattern[index - 2] === "[")) {
				inClass = false;
			}
		} else if (character === "[") {
			inClass = true;
		} else if (character === "{") {
			groups += 1;
		} else if (character === "}") {
			groups -= 1;
			if (groups < 0) {
				break;
			}
		}
	}
	if (inClass || groups !== 0) {
		throw new ReadError(`${what} has an unclosed "[" or "{" or a "}" with no "{" before it: ${quote(pattern)}`);
	}
}

function grepTimeout(options: GrepOptions | undefined): number {
	const timeoutMs = options?.timeoutMs ?? GREP_TIMEOUT_MS;
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
		throw new ReadError(`the search timeout must be a number of milliseconds above 0 and at most ${MAX_TIMEOUT_MS}`);
	}
	return timeoutMs;
}

/**
 * Why the worker could not run the search, named for the script: an invalid expression, one that
 * could not be tested in time, or a worker that ended underneath it.
 */
function searchError(pattern: string, error: unknown): ReadError {
	if (error instanceof EvaluationError) {
		const failure = error.failure;
		if (failure.reason === "invalid") {
			return failure.stage === "compile"
				? new ReadError(`invalid regular expression ${quote(pattern)}: ${failure.message}`, { cause: error })
				: new ReadError(`the search for ${quote(pattern)} failed: ${failure.message}`, { cause: error });
		}
		if (failure.reason === "timeout") {
			return new ReadError(`the search for ${quote(pattern)} timed out after ${failure.timeoutMs} ms`, { cause: error });
		}
		return new ReadError(`the search for ${quote(pattern)} failed: the worker that tests it ended`, { cause: error });
	}
	return new ReadError(`${quote(pattern)} cannot be searched: ${errorMessage(error)}`, { cause: error });
}

/**
 * Visit every file under a directory, depth first, with its path relative to the directory. A
 * visitor that returns false ends the walk.
 */
async function walkFiles(directory: string, visit: (relativePath: string) => boolean): Promise<void> {
	const root = resolve(directory);
	// A symbolic link is judged by where it really leads, and the workspace may itself be reachable under a second name (as /tmp is /private/tmp on macOS), so its own real path is what the targets are held to.
	let realRoot = root;
	try {
		realRoot = realpathSync(root);
	} catch {
		// A root that cannot be resolved is judged as written; listing it fails just the same.
	}
	const pending: string[] = [root];
	while (pending.length > 0) {
		const current = pending.pop();
		if (current === undefined) {
			break;
		}
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch (error) {
			// A directory that cannot be listed is passed over: one unreadable corner, owned by another user or deleted meanwhile, must not make the rest unsearchable. The root itself must be listable.
			if (current !== root && isPassedOver(error)) {
				continue;
			}
			throw new ReadError(`cannot list ${quote(toPosix(relative(root, current))) || "."}: ${errorMessage(error)}`, {
				cause: error,
			});
		}
		for (const entry of entries) {
			if (SKIPPED_ENTRIES.has(entry.name)) {
				continue;
			}
			if (entry.isDirectory()) {
				pending.push(join(current, entry.name));
				continue;
			}
			// A symbolic link counts when it leads to a file that stays inside the workspace. One to a directory is not followed, so the walk cannot loop; one out of the workspace is passed over silently, so it cannot leave it.
			if (
				(entry.isFile() || (entry.isSymbolicLink() && (await linkedFileInside(join(current, entry.name), realRoot)))) &&
				!visit(toPosix(relative(root, join(current, entry.name))))
			) {
				return;
			}
		}
	}
}

/** Whether a symbolic link leads to a regular file that is still inside the workspace, which is the only kind of link the walk counts. */
async function linkedFileInside(path: string, realRoot: string): Promise<boolean> {
	try {
		const target = await realpath(path);
		return isUnder(realRoot, target) && (await stat(target)).isFile();
	} catch {
		// A link that leads nowhere cannot be followed.
		return false;
	}
}

type MatchSink = (line: number, text: string, bytes: number) => boolean;

/** Test a batch of lines against the pattern of the search and answer with the indexes of the matching ones. */
type LineTester = (lines: string[]) => Promise<number[]>;

/** One line waiting to be tested, held apart from the batch so that a match can be reported with all of it. */
interface PendingLine {
	line: number;
	text: string;
	bytes: number;
}

/**
 * Search one file line by line and report each match; returns false when the file turned out to be
 * binary. The lines of each chunk read are tested as one batch, so the worker is asked once per
 * read rather than once per line; the batch is never larger than a chunk plus one carried line.
 */
async function searchFile(path: string, test: LineTester, chunk: Buffer, onMatch: MatchSink): Promise<boolean> {
	const handle = await open(path, "r");
	let batch: PendingLine[] = [];
	/** Set once a cap told the caller to stop: the rest of the file is not read, and the search that reads on would only be refused. */
	let stop = false;
	const offer = (lineNumber: number, line: Buffer): void => {
		const endsWithCarriageReturn = line[line.length - 1] === CARRIAGE_RETURN;
		const text = (endsWithCarriageReturn ? line.subarray(0, -1) : line).toString("utf8");
		batch.push({ line: lineNumber, text, bytes: line.length - (endsWithCarriageReturn ? 1 : 0) });
	};
	const flush = async (): Promise<void> => {
		if (batch.length === 0) {
			return;
		}
		const lines = batch;
		batch = [];
		for (const index of await test(lines.map((entry) => entry.text))) {
			const entry = lines[index];
			if (entry !== undefined && !onMatch(entry.line, entry.text, entry.bytes)) {
				stop = true;
				return;
			}
		}
	};
	try {
		let carry: Buffer = EMPTY;
		let lineNumber = 0;
		let discarding = false;
		let position = 0;
		for (;;) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
			if (bytesRead === 0) {
				break;
			}
			position += bytesRead;
			const data = chunk.subarray(0, bytesRead);
			if (data.includes(BINARY_BYTE)) {
				return false;
			}
			let start = 0;
			for (;;) {
				const newline = data.indexOf(LINE_FEED, start);
				if (newline === -1) {
					break;
				}
				const piece = data.subarray(start, newline);
				start = newline + 1;
				lineNumber += 1;
				// A line past the cap is counted and not searched, whether it began in an earlier chunk or in this one.
				if (discarding) {
					discarding = false;
				} else if (carry.length + piece.length <= MAX_GREP_LINE_BYTES) {
					offer(lineNumber, carry.length === 0 ? piece : Buffer.concat([carry, piece]));
				}
				carry = EMPTY;
			}
			const tail = data.subarray(start);
			if (discarding) {
				continue;
			}
			if (carry.length + tail.length > MAX_GREP_LINE_BYTES) {
				discarding = true;
				carry = EMPTY;
				continue;
			}
			// The chunk is read into again, so the unfinished line keeps a copy of its bytes.
			carry = carry.length === 0 ? Buffer.from(tail) : Buffer.concat([carry, tail]);
			// The complete lines of this chunk are settled, so they go to the worker before the next read waits on it.
			await flush();
			if (stop) {
				return true;
			}
		}
		if (!discarding && carry.length > 0) {
			offer(lineNumber + 1, carry);
		}
		await flush();
		return true;
	} finally {
		await handle.close();
	}
}

function cannotBeOpened(error: unknown): string {
	const code = errorCode(error);
	if (code === "ENOENT" || code === "ENOTDIR") {
		return "does not exist";
	}
	if (code === "EACCES" || code === "EPERM") {
		return "cannot be read (permission denied)";
	}
	return `cannot be opened: ${errorMessage(error)}`;
}

function isPassedOver(error: unknown): boolean {
	return ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EISDIR"].includes(errorCode(error) ?? "");
}

function validateBase(base: string): string {
	// Git reads an argument that starts with "-" as an option, and a range as two revisions rather than as the working tree against one.
	if (typeof base !== "string" || base === "" || base.startsWith("-") || base.includes("..")) {
		throw new GitError(`base must name a single revision, not ${describe(base)}`);
	}
	return base;
}

function gitPath(root: string, path: string): string {
	try {
		return toPosix(relative(root, resolveInside(root, path)));
	} catch (error) {
		throw new GitError(errorMessage(error), undefined, { cause: error });
	}
}

async function workspacePrefix(root: string): Promise<string> {
	return (await runGit(root, ["rev-parse", "--show-prefix"])).stdout.trimEnd();
}

function parseStatus(output: string, prefix: string): Pick<GitStatus, "staged" | "unstaged" | "untracked"> {
	const staged: string[] = [];
	const unstaged: string[] = [];
	const untracked: string[] = [];
	const records = splitZero(output);
	for (let index = 0; index < records.length; index++) {
		const record = records[index];
		const indexState = record[0];
		const workTreeState = record[1];
		if (indexState === "R" || indexState === "C" || workTreeState === "R" || workTreeState === "C") {
			// A rename or a copy is followed by the path it came from, which is not reported.
			index += 1;
		}
		const inside = insideWorkspace(record.slice(3), prefix);
		if (inside === undefined) {
			continue;
		}
		if (indexState === "?") {
			untracked.push(inside);
		} else if (indexState !== "!") {
			if (indexState !== " ") {
				staged.push(inside);
			}
			if (workTreeState !== " ") {
				unstaged.push(inside);
			}
		}
	}
	return { staged, unstaged, untracked };
}

function insideWorkspace(path: string, prefix: string): string | undefined {
	if (prefix !== "" && !path.startsWith(prefix)) {
		return undefined;
	}
	return path.slice(prefix.length);
}

function splitZero(text: string): string[] {
	return text.split("\0").filter((record) => record !== "");
}

async function runGit(root: string, args: string[], options: { maxBytes?: number } = {}): Promise<GitResult> {
	if (!isStringArray(args)) {
		throw new GitError("git arguments must be an array of strings without NUL bytes");
	}
	const label = `git ${args.join(" ")}`;
	// Git speaks English whatever the locale: the failures told apart below are known by their words.
	const environment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", LANGUAGE: "" };
	// A repository named by the environment, as git names it for a hook, never takes the place of the directory.
	for (const name of GIT_CONTEXT_VARIABLES) {
		delete environment[name];
	}
	let result: SpawnResult;
	try {
		result = await spawnCollect(root, "git", ["--no-optional-locks", ...args], {
			label,
			timeoutMs: DEFAULT_TIMEOUT_MS,
			output: "full",
			maxBytes: options.maxBytes ?? MAX_GIT_OUTPUT_BYTES,
			environment,
			killGraceMs: KILL_GRACE_MS,
			killFallbackMs: KILL_FALLBACK_MS,
		});
	} catch (error) {
		if (!(error instanceof ProcessFailure)) {
			throw error;
		}
		// Git could not be started, timed out, or printed past the cap; its own words are in the message.
		throw new GitError(`${label}: ${error.message}`, undefined, { cause: error });
	}
	if (result.exitCode !== 0) {
		const failure: GitFailure = result;
		const stderr = result.stderr.trim();
		// Git words this differently per command ("not a git repository", "Not a git repository").
		if (/not a git repository/i.test(stderr)) {
			throw new GitError(`${quote(root)} is not inside a git repository`, failure);
		}
		throw new GitError(`${label} failed with exit code ${result.exitCode}: ${truncate(stderr, 400)}`, failure);
	}
	return result;
}

function commandSettings(
	cmd: string,
	opts: RunCommandOptions | undefined,
	overrides: RunCommandOverrides | undefined,
): SpawnSettings {
	const output: unknown = opts?.output ?? "full";
	let maxBytes = Number.POSITIVE_INFINITY;
	if (output === "full") {
		maxBytes = MAX_COMMAND_OUTPUT_BYTES;
	} else if (output !== "discard") {
		const tail = typeof output === "object" && output !== null ? (output as { tail?: unknown }).tail : undefined;
		if (typeof tail !== "number" || !Number.isInteger(tail) || tail < 0 || tail > MAX_COMMAND_OUTPUT_BYTES) {
			throw new WorldError(
				`the output of ${quote(cmd)} must be "full", "discard", or { tail: n } with n from 0 to ${formatSize(MAX_COMMAND_OUTPUT_BYTES)}`,
			);
		}
	}
	const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
		throw new WorldError(`the timeout of ${quote(cmd)} must be a number of milliseconds above 0 and at most ${MAX_TIMEOUT_MS}`);
	}
	return {
		label: quote(cmd),
		timeoutMs,
		output: output as OutputMode,
		maxBytes,
		killGraceMs: overrides?.killGraceMs ?? KILL_GRACE_MS,
		killFallbackMs: overrides?.killFallbackMs ?? KILL_FALLBACK_MS,
	};
}

/** The most commands a session runs at once; the others wait for their turn. */
export const MAX_CONCURRENT_COMMANDS = 16;

/** Lets at most `MAX_CONCURRENT_COMMANDS` commands run at once; the others wait for a turn, in the order they asked. */
class CommandTurns {
	private running = 0;
	private readonly waiting: Array<() => void> = [];

	/**
	 * Waits for a turn and gives back what releases it. A command whose run is stopped while it
	 * waits takes none: it rejects with a `CancelledError` and leaves the queue, so its turn is not lost.
	 */
	async acquire(label: string, signal?: AbortSignal): Promise<() => void> {
		const stopped = (): CancelledError =>
			new CancelledError(`${label} was not started: its run was stopped`, { cause: signal?.reason });
		if (signal?.aborted) {
			throw stopped();
		}
		if (this.running < MAX_CONCURRENT_COMMANDS) {
			this.running += 1;
		} else {
			await new Promise<void>((resolve, reject) => {
				const turn = (): void => {
					signal?.removeEventListener("abort", leave);
					// The turn is handed over, so the count of the commands that run stays as it is.
					resolve();
				};
				const leave = (): void => {
					const at = this.waiting.indexOf(turn);
					if (at !== -1) {
						this.waiting.splice(at, 1);
					}
					reject(stopped());
				};
				this.waiting.push(turn);
				signal?.addEventListener("abort", leave, { once: true });
			});
		}
		let released = false;
		return (): void => {
			if (released) {
				return;
			}
			released = true;
			this.release();
		};
	}

	private release(): void {
		const next = this.waiting.shift();
		if (next === undefined) {
			this.running -= 1;
			return;
		}
		// The turn goes straight to the one that waited longest, so that a command that asks later cannot take it first.
		next();
	}
}

/** The turns of one session: every command `runCommand` runs takes one. */
const turns = new CommandTurns();

/** What a command tells the record of its run: that it started, and that nothing of it is left to end. */
interface CommandRecord {
	started(pid: number): void;
	ended(): void;
}

/**
 * The record of one command of a run: on file in the run directory from its start, and off once
 * nothing of it is left to end. A failure to write the record is dropped, for it is no failure of
 * the command.
 */
function commandRecorder(runDir: string, command: string[]): CommandRecord {
	let pid: number | undefined;
	return {
		started: (started) => {
			pid = started;
			const entry: RecordedCommand = {
				pid: started,
				command: command.join(" ").slice(0, MAX_RECORDED_COMMAND_LENGTH),
				startedAt: new Date().toISOString(),
			};
			void updateCommands(runDir, (entries) => [...entries.filter((other) => other.pid !== started), entry]).catch(
				() => undefined,
			);
		},
		ended: () => {
			if (pid === undefined) {
				return;
			}
			const ended = pid;
			pid = undefined;
			void updateCommands(runDir, (entries) => entries.filter((other) => other.pid !== ended)).catch(() => undefined);
		},
	};
}

/** Changes to one record go one at a time, so that two commands of a run which start or end together never lose each other's entry. */
const records = new Map<string, Promise<void>>();

async function readCommands(runDir: string): Promise<RecordedCommand[]> {
	const file = join(runDir, COMMANDS_FILE);
	const text = await readText(file);
	if (text === undefined) {
		return [];
	}
	const invalid = (): WorldError => new WorldError(`${quote(file)} does not hold the commands of a run`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw invalid();
	}
	if (!Array.isArray(parsed) || parsed.some((entry) => !isRecordedCommand(entry))) {
		throw invalid();
	}
	return parsed as RecordedCommand[];
}

function isRecordedCommand(value: unknown): boolean {
	if (value === null || typeof value !== "object") {
		return false;
	}
	const { pid, command, startedAt } = value as Partial<RecordedCommand>;
	return (
		typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof command === "string" && typeof startedAt === "string"
	);
}

/** Applies `change` to the record of a run and writes the result back; the file goes when nothing is left on record. */
function updateCommands(runDir: string, change: (entries: RecordedCommand[]) => RecordedCommand[]): Promise<RecordedCommand[]> {
	const file = join(runDir, COMMANDS_FILE);
	const result = (records.get(file) ?? Promise.resolve()).then(async () => {
		const entries = change(await readCommands(runDir));
		if (entries.length === 0) {
			await rm(file, { force: true });
		} else {
			await writeFileAtomic(file, `${JSON.stringify(entries, null, "\t")}\n`);
		}
		return entries;
	});
	const tail = result
		.then(
			() => undefined,
			() => undefined,
		)
		.then(() => {
			if (records.get(file) === tail) {
				records.delete(file);
			}
		});
	records.set(file, tail);
	return result;
}

/**
 * A table of process start times that stands in for asking the host, where the process list cannot
 * be read: a test knows what it started, and a host may provide its own. Undefined leaves
 * `startTimes` asking the host. A table only says when a process started; whether it is the recorded
 * command is still decided by `leftoverOf`, so this does not give up the protection against a
 * reused id.
 */
let injectedStartTimes: Map<number, number> | undefined;

/** Sets, or takes back, the table of process start times used instead of asking the host. */
export function setProcessStartTimes(table: Map<number, number> | undefined): void {
	injectedStartTimes = table;
}

/**
 * When every process that runs was started, in milliseconds since the epoch, or undefined where no
 * process table can be had. POSIX answers from `ps`, in whole seconds; Windows, which has no `ps`,
 * from PowerShell, in ISO 8601. A table handed in through `setProcessStartTimes` is used instead.
 */
async function startTimes(): Promise<Map<number, number> | undefined> {
	const injected = injectedStartTimes;
	if (injected !== undefined) {
		return injected;
	}
	const windows = process.platform === "win32";
	const listed = await spawnCollect(
		windows ? (process.env.SystemRoot ?? "C:\\") : "/",
		windows ? "powershell" : "ps",
		windows ? WINDOWS_START_TIMES : ["-axo", "pid=,etime="],
		{
			label: "the table of processes",
			timeoutMs: PS_TIMEOUT_MS,
			output: "full",
			maxBytes: MAX_GIT_OUTPUT_BYTES,
			environment: { ...process.env, LC_ALL: "C" },
			killGraceMs: KILL_GRACE_MS,
			killFallbackMs: KILL_FALLBACK_MS,
		},
	).catch(() => undefined);
	if (listed === undefined || listed.exitCode !== 0) {
		return undefined;
	}
	const now = Date.now();
	const table = new Map<number, number>();
	for (const line of listed.stdout.split("\n")) {
		const [id, when] = line.trim().split(/\s+/);
		const pid = Number(id);
		// PowerShell writes sevenths of a microsecond, of which a date keeps three digits.
		const started = windows
			? Date.parse(when?.replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3})\d+/, "$1") ?? "")
			: now - elapsedSeconds(when) * SECOND_MS;
		if (Number.isInteger(pid) && pid > 0 && Number.isFinite(started)) {
			table.set(pid, started);
		}
	}
	return table;
}

/** The seconds of what `ps` prints as the time a process has run: `[[dd-]hh:]mm:ss`. */
function elapsedSeconds(etime: string | undefined): number {
	const parts = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime ?? "");
	if (parts === null) {
		return Number.NaN;
	}
	return Number(parts[1] ?? 0) * 86_400 + Number(parts[2] ?? 0) * 3600 + Number(parts[3]) * 60 + Number(parts[4]);
}

/** Whether a process can be signalled: it is this user's, another user's, or gone. */
function lives(pid: number): "ours" | "foreign" | "gone" {
	try {
		process.kill(pid, 0);
		return "ours";
	} catch (error) {
		return errorCode(error) === "ESRCH" ? "gone" : "foreign";
	}
}

/** The same for a process group: it has a member this user's, one of another user, or none. Windows has no process groups. */
function groupLives(pgid: number): "ours" | "foreign" | "gone" {
	if (process.platform === "win32") {
		return "gone";
	}
	try {
		process.kill(-pgid, 0);
		return "ours";
	} catch (error) {
		return errorCode(error) === "ESRCH" ? "gone" : "foreign";
	}
}

/**
 * Whether a recorded command still has something running that is its own: the command itself, or
 * the process group it led once the command is over and what it started is still in it. An id is
 * not handed out again while a group uses it as its own, so that group is the command's; a process
 * that has the id now is the command only when it started when the command was recorded as started.
 * `unknown` is a process with the id and no table to tell when it started.
 */
function leftoverOf(entry: RecordedCommand, table: Map<number, number> | undefined): "ours" | "gone" | "unknown" {
	if (lives(entry.pid) === "gone") {
		return groupLives(entry.pid) === "ours" ? "ours" : "gone";
	}
	if (table === undefined) {
		return "unknown";
	}
	const started = table.get(entry.pid);
	return started !== undefined && Math.abs(started - Date.parse(entry.startedAt)) <= START_TOLERANCE_MS ? "ours" : "gone";
}

/** Signals the process group a recorded command led, and the process itself where no group took the signal. */
function signalLeftover(pid: number, name: "SIGTERM" | "SIGKILL"): void {
	void signalTree(pid, name, () => {
		try {
			process.kill(pid, name);
		} catch {
			// It ended between the checks.
		}
	});
}

/** Waits, for at most `limitMs`, until the process groups of these commands are gone, and returns those that are still there. */
async function whileTheyLast(entries: RecordedCommand[], limitMs: number): Promise<RecordedCommand[]> {
	const deadline = Date.now() + limitMs;
	let left = entries;
	while (left.length > 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, TREE_POLL_MS));
		left = left.filter((entry) => !groupIsGone(entry.pid));
	}
	return left;
}

type OutputMode = "full" | "discard" | { tail: number };

interface SpawnSettings {
	/** How the command is named in the messages of its failures. */
	label: string;
	timeoutMs: number;
	output: OutputMode;
	/** With `output: "full"`, the command is stopped and fails once both streams printed more than this. */
	maxBytes: number;
	/** The whole environment of the command; that of this process when omitted. */
	environment?: NodeJS.ProcessEnv;
	/** Aborting it ends the command with everything it started. */
	signal?: AbortSignal;
	/** How long a stopped command may take to honor SIGTERM before it is killed; a test shortens the constant. */
	killGraceMs: number;
	/** How much longer a command that survived SIGKILL may hold its caller; a test shortens the constant. */
	killFallbackMs: number;
	/** The record of the run the command belongs to, which is told when the command starts and when nothing of it is left to end. */
	record?: CommandRecord;
}

interface SpawnResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

type FailureKind = "spawn" | "timeout" | "output" | "aborted";

/** Why a process did not run to its end. Each wrapper turns it into the error code of its family. */
class ProcessFailure extends Error {
	readonly kind: FailureKind;

	constructor(kind: FailureKind, message: string) {
		super(message);
		this.name = "ProcessFailure";
		this.kind = kind;
	}
}

/**
 * Start a command without a shell and collect its output as the mode asks, never holding more than
 * the mode keeps. Resolves for any exit status; rejects with a `ProcessFailure` when the command
 * cannot start, runs past its timeout, prints past its cap, or is stopped through its signal, in
 * which case it is ended first, together with everything it started.
 */
function spawnCollect(cwd: string, cmd: string, args: string[], settings: SpawnSettings): Promise<SpawnResult> {
	const { label, timeoutMs, output, maxBytes, environment, signal: abortSignal, killGraceMs, killFallbackMs } = settings;
	return new Promise((resolvePromise, reject) => {
		let child: ChildProcessByStdio<null, Readable, Readable>;
		try {
			// "ignore" gives the child /dev/null as its standard input: open, and at end of file.
			child = spawn(cmd, args, {
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
				windowsHide: true,
				// On POSIX the command leads a process group of its own, which whatever it starts joins: a signal to
				// the group ends all of them, and none from the terminal of this process reaches them. The handle is
				// never unreferenced, so a running command keeps this process here as it did before.
				detached: process.platform !== "win32",
				env: environment ?? process.env,
			});
		} catch (error) {
			// An argument Node refuses fails before there is a process to watch.
			reject(new ProcessFailure("spawn", `cannot run ${quote(cmd)}: ${errorMessage(error)}`));
			return;
		}

		const pid = child.pid;
		const stdout = new OutputCapture(output);
		const stderr = new OutputCapture(output);
		let failure: ProcessFailure | undefined;
		/** Set once the command is being ended together with everything it started. */
		let stopping = false;
		let exited = false;
		let settled = false;
		let exitCode: number | null = null;
		let exitSignal: NodeJS.Signals | null = null;
		let graceTimer: NodeJS.Timeout | undefined;
		let fallbackTimer: NodeJS.Timeout | undefined;
		const record = settings.record;
		// The command is on the record of its run before anything else is done with it, so that a
		// host lost from here on leaves nothing behind it cannot find.
		if (pid !== undefined) {
			record?.started(pid);
		}

		function settle(): void {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeout);
			clearTimeout(fallbackTimer);
			// A command that is being ended keeps its escalation to SIGKILL while anything it started is left.
			if (!stopping) {
				clearTimeout(graceTimer);
				// Nothing is left to end for a command that ended on its own: what it started and left
				// running is out of reach, and so it is off the record.
				record?.ended();
			}
			abortSignal?.removeEventListener("abort", onAbort);
			if (failure !== undefined) {
				reject(failure);
			} else {
				resolvePromise({
					exitCode: exitStatus(exitCode, exitSignal),
					stdout: stdout.toString(),
					stderr: stderr.toString(),
				});
			}
		}

		function release(): void {
			// Something the command started may still hold the pipes open; they are not waited for any longer.
			child.stdout.destroy();
			child.stderr.destroy();
		}

		/** End the command with everything it started. */
		function stop(): void {
			if (exited) {
				// The command itself is over, and nothing is signalled for what it left behind: its group may be gone,
				// and its id given to another process, long since. So nothing of it is left to end, and it is off the record.
				release();
				record?.ended();
				settle();
				return;
			}
			void signalTree(pid, "SIGTERM", () => child.kill("SIGTERM"));
			// Whatever in the group ignores SIGTERM is killed once the grace period is over.
			graceTimer = setTimeout(() => {
				void signalTree(pid, "SIGKILL", () => child.kill("SIGKILL"));
				void endRecord();
			}, killGraceMs);
			fallbackTimer = setTimeout(settle, killGraceMs + killFallbackMs);
		}

		/**
		 * Take the command off the record of its run once its escalation to SIGKILL has run: when
		 * nothing of its group is left, or after SIGKILL had its time. Until then the entry stays,
		 * so that whatever ignored SIGTERM is still found when this process exits before then.
		 */
		async function endRecord(): Promise<void> {
			const deadline = Date.now() + killFallbackMs;
			while (!groupIsGone(pid) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, TREE_POLL_MS));
			}
			record?.ended();
		}

		function fail(error: ProcessFailure): void {
			if (settled || failure !== undefined) {
				return;
			}
			failure = error;
			if (stopping) {
				return;
			}
			stopping = true;
			stop();
		}

		/**
		 * Settle a stopped command once nothing it started is left: at once when its group is empty already,
		 * and after a short wait at the latest. What is still in the group then ignored SIGTERM, and the
		 * escalation to SIGKILL stays armed for it.
		 */
		async function settleAfterExit(): Promise<void> {
			release();
			const deadline = Date.now() + TREE_WAIT_MS;
			while (!groupIsGone(pid) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, TREE_POLL_MS));
			}
			if (groupIsGone(pid)) {
				clearTimeout(graceTimer);
				// Nothing of the command is left, so there is nothing left to end, and it is off the record.
				record?.ended();
			}
			settle();
		}

		function onAbort(): void {
			fail(new ProcessFailure("aborted", `${label} was ended because its run was stopped`));
		}

		const timeout = setTimeout(() => {
			if (exited && failure === undefined) {
				// The command did not run late: it ended, and only something it started still holds the pipes.
				release();
				settle();
				return;
			}
			fail(new ProcessFailure("timeout", `${label} timed out after ${timeoutMs} ms`));
		}, timeoutMs);
		abortSignal?.addEventListener("abort", onAbort);

		const collect = (capture: OutputCapture) => (chunk: Buffer) => {
			// Once the command is being stopped its remaining output would only use memory.
			if (failure === undefined) {
				capture.push(chunk);
				if (stdout.kept + stderr.kept > maxBytes) {
					fail(new ProcessFailure("output", `${label} printed more than ${formatSize(maxBytes)}`));
				}
			}
		};
		child.stdout.on("data", collect(stdout));
		child.stderr.on("data", collect(stderr));

		child.on("error", (error) => {
			// An error while the process exists answers a signal sent to one that had already gone.
			if (failure !== undefined || exited || child.pid !== undefined) {
				return;
			}
			failure = new ProcessFailure("spawn", `cannot run ${quote(cmd)}: ${errorMessage(error)}`);
			settle();
		});

		child.on("exit", (code, signal) => {
			exited = true;
			exitCode = code;
			exitSignal = signal;
			// A command that finished waits for "close", which comes once its output is drained.
			if (stopping) {
				void settleAfterExit();
			}
		});

		child.on("close", (code, signal) => {
			// A stopped command is settled by what is left of its group, not by its pipes.
			if (stopping) {
				return;
			}
			exitCode = code;
			exitSignal = signal;
			settle();
		});
	});
}

/**
 * Signal the command that ran as `pid` and, with it, every process it started that stayed in its
 * group. Where no group takes the signal, `fallback` reaches the command itself.
 */
async function signalTree(pid: number | undefined, name: "SIGTERM" | "SIGKILL", fallback: () => void): Promise<void> {
	if (pid === undefined) {
		return;
	}
	if (process.platform !== "win32") {
		// A negative pid is the process group of the command, which has whatever it started in it.
		try {
			process.kill(-pid, name);
		} catch {
			// No group took the signal, be it empty or none of the command's own: the command itself gets it,
			// as long as it still exists. Sending nothing here would let it run on to its natural end.
			fallback();
		}
		return;
	}
	// Windows has no process groups. taskkill ends the tree by parentage, which reaches a process only while
	// its own parent is still there.
	const ended = await new Promise<boolean>((resolve) => {
		const taskkill = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
		taskkill.on("error", () => resolve(false));
		taskkill.on("exit", (status) => resolve(status === 0));
	});
	if (!ended) {
		fallback();
	}
}

/** Whether nothing is left in the process group of a command. Only POSIX has process groups. */
function groupIsGone(pgid: number | undefined): boolean {
	if (pgid === undefined || process.platform === "win32") {
		return true;
	}
	try {
		process.kill(-pgid, 0);
		return false;
	} catch (error) {
		return errorCode(error) === "ESRCH";
	}
}

function exitStatus(code: number | null, signal: NodeJS.Signals | null): number {
	if (code !== null) {
		return code;
	}
	// A shell reports a process that a signal killed as 128 plus the number of the signal.
	const number = signal === null ? undefined : osConstants.signals[signal];
	return number === undefined ? -1 : 128 + number;
}

/** What one stream keeps of a command's output: everything up to the cap, the last n bytes, or nothing. */
class OutputCapture {
	private readonly keep: number;
	private readonly chunks: Buffer[] = [];
	/** Bytes held, which with `"full"` is everything the stream printed. */
	kept = 0;

	constructor(output: OutputMode) {
		this.keep = output === "full" ? Number.POSITIVE_INFINITY : typeof output === "string" ? 0 : output.tail;
	}

	push(chunk: Buffer): void {
		if (this.keep === 0) {
			return;
		}
		this.chunks.push(chunk);
		this.kept += chunk.length;
		// Whole chunks go once the ones behind them already hold what the tail needs; the exact cut is made at the end.
		for (;;) {
			const first = this.chunks[0];
			if (first === undefined || this.kept - first.length < this.keep) {
				break;
			}
			this.chunks.shift();
			this.kept -= first.length;
		}
	}

	toString(): string {
		if (this.chunks.length === 0) {
			return "";
		}
		const whole = Buffer.concat(this.chunks, this.kept);
		return this.kept > this.keep ? whole.subarray(whole.length - this.keep).toString("utf8") : whole.toString("utf8");
	}
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string" && !item.includes("\0"));
}

function toPosix(path: string): string {
	return path.split(sep).join("/");
}

function quote(value: string): string {
	return JSON.stringify(value);
}

function describe(value: unknown): string {
	return typeof value === "string" ? quote(value) : typeof value;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : undefined;
}

function formatSize(bytes: number): string {
	return bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes / 1024} KiB`;
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}
