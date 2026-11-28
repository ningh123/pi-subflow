/**
 * A git worktree of its own for a subagent: a checkout of the workspace's
 * repository on a branch of its own, a patch of what it changed after each ask, and the means to
 * carry that patch into a new run directory or to clean up after the run.
 *
 * Every path in a `WorktreeRecord` is relative to the run directory. Every failure rejects with a
 * `WorktreeUnavailableError`, whose `code` is `WorktreeUnavailable`: the workspace is not a git
 * repository with a clean tree, the worktree cannot be made, or a patch does not apply.
 */

import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { WorktreeRecord } from "../types.ts";
import { GitError, type GitStatus, git, gitStatus } from "./world.ts";

const WORKTREES_DIRECTORY = "worktrees";
/** Where git keeps what it knows of the linked worktrees of a repository, below the directory they all share. */
const REGISTRATIONS_DIRECTORY = "worktrees";
const BRANCH_PREFIX = "wf";
/** A run id or an agent key as `runtime/keys.ts` makes it: a slug that is a branch component and a directory name. */
const SLUG = /^[A-Za-z0-9._-]+$/;
/** A commit id as `git rev-parse HEAD` prints it: the full hash, of 40 digits for SHA-1 or 64 for SHA-256. */
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
/** How many changed paths the message about a dirty working tree names. */
const NAMED_CHANGES = 5;

/** A subagent cannot get its worktree, or the worktree it had can no longer be used. */
export class WorktreeUnavailableError extends Error {
	readonly code = "WorktreeUnavailable";

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "WorktreeUnavailable";
	}
}

export interface WorktreeOptions {
	/** The workspace of the run; its repository is the one the worktree is made from. */
	workspace: string;
	/** The directory of the run, which holds the worktrees and their patches. */
	runDir: string;
	/** The id of the run, which the branch name starts with. */
	runId: string;
	/** The agent key of `runtime/keys.ts`. */
	agentKey: string;
}

export interface RecreateWorktreeOptions extends WorktreeOptions {
	/** The patch to apply: an absolute path, or one relative to `runDir`. */
	patchPath: string;
}

/**
 * Give an agent its worktree: the branch `wf/<runId>/<agentKey>` at HEAD of the workspace's
 * repository, and a checkout of it at `<runDir>/worktrees/<agentKey>`.
 *
 * Rejects unless the workspace is a git repository with a clean tree. What this extension keeps
 * inside the workspace itself, a storage directory there, is no change of the tree. The record has
 * `files` empty and names the patch where `capturePatch` writes it; that file exists after the
 * first capture.
 *
 * An attempt that fails leaves nothing behind: the branch it made, the worktree registered on it,
 * and the directory go before it rejects, so the next attempt starts from nothing. What an earlier
 * attempt or a crash left is taken away first as well. A worktree of the agent that is there and
 * valid is left alone, and the attempt over it fails as it always did.
 */
export async function allocateWorktree(options: WorktreeOptions): Promise<WorktreeRecord> {
	const workspace = resolve(options.workspace);
	const runId = checkSlug(options.runId, "run id");
	const agentKey = checkSlug(options.agentKey, "agent key");
	const branch = `${BRANCH_PREFIX}/${runId}/${agentKey}`;

	let status: GitStatus;
	try {
		status = await gitStatus(workspace, { ignore: await ownDirectories(workspace, options.runDir) });
	} catch (error) {
		throw unavailable(`no worktree can be made for ${quote(workspace)}: ${errorMessage(error)}`, error);
	}
	if (!status.clean) {
		throw unavailable(`the working tree is not clean, so no worktree can be made: ${describeChanges(status)}`);
	}
	const baseCommit = await attempt("reading the commit the worktree starts from", async () =>
		(await git(workspace, ["rev-parse", "--verify", "HEAD"])).stdout.trim(),
	);
	const record: WorktreeRecord = {
		path: `${WORKTREES_DIRECTORY}/${agentKey}`,
		branch,
		baseCommit,
		patchPath: `${WORKTREES_DIRECTORY}/${agentKey}.patch`,
		files: [],
	};
	// Attempts for one branch take turns: one never clears the worktree another is in the middle of making.
	await oneAtATime(`${workspace}${sep}${branch}`, () => makeWorktree(workspace, options.runDir, record));
	return record;
}

/** What a capture of a patch must keep whatever git ignores. */
export interface CaptureOptions {
	/** The file the agent was asked to write, as the persona names it. It is relative to `cwd`, or to the worktree when `cwd` is omitted. */
	outputPath?: string;
	/** The directory the ask ran in, which `outputPath` is relative to. Omitted is the worktree. */
	cwd?: string;
}

/**
 * Refresh the patch of an agent's worktree after an ask: stage everything in the worktree, write
 * to the record's patch the diff of the index against `baseCommit`, the commit the worktree
 * started from, and set `files` to the changed paths, which are relative to the worktree. The
 * record is changed in place and returned.
 *
 * The patch is taken against that commit and not against HEAD, so that it holds everything the
 * agent did: what it committed in the worktree and what it reset or stashed and popped, as well as
 * what it left uncommitted. A completed run removes the worktree, and the patch is all that
 * carries the work into the workspace. Rejects when that commit is no longer in the repository.
 *
 * The file the agent was asked to write (`options.outputPath`) is part of the patch wherever it
 * is, in a directory that git ignores too: `git add -A` passes such a file by, and it would go
 * with the worktree. Nothing else that git ignores is staged.
 *
 * The worktree is found by its branch. A `runDir` skips that lookup and has to be the run
 * directory the record is relative to.
 */
export async function capturePatch(
	workspace: string,
	record: WorktreeRecord,
	runDir?: string,
	options?: CaptureOptions,
): Promise<WorktreeRecord> {
	const location = await locate(resolve(workspace), record, runDir);
	const files = await attempt("capturing the patch of the worktree", async () => {
		const base = await startingCommit(location.worktree, record);
		await git(location.worktree, ["add", "-A"]);
		await keepOutput(location.worktree, options);
		await writePatch(location.worktree, patchFile(location.runDirectory, record), base);
		return changedFiles(location.worktree, base);
	});
	record.files = files;
	return record;
}

/**
 * Remove an agent's worktree and delete its branch; the patch stays. A worktree that is gone
 * already is no error, so a run may be cleaned up more than once; gone is a worktree whose
 * directory is missing or was replaced by one that is no worktree. With a `runDir`, a directory a
 * crash left behind goes as well.
 *
 * A workspace whose directory is gone is no error either: nothing of the worktree is left in it to
 * remove, and what the run directory still holds goes.
 */
export async function removeWorktree(workspace: string, record: WorktreeRecord, runDir?: string): Promise<void> {
	const repository = resolve(workspace);
	// The function deletes a branch, so it acts on a branch of this extension's own and on nothing else.
	const branch = ownedBranch(record);
	let leftover: string | undefined;
	if (runDir !== undefined) {
		const runDirectory = resolve(runDir);
		leftover = join(runDirectory, record.path);
		// Checked before anything is removed, so a record that names another directory changes nothing.
		if (!isUnder(join(runDirectory, WORKTREES_DIRECTORY), leftover)) {
			throw unavailable(`${quote(record.path)} is not a worktree of ${quote(runDir)}`);
		}
	}
	let inRepository = true;
	let registered: string | undefined;
	try {
		const listed = await git(repository, ["worktree", "list", "--porcelain"]);
		registered = parseWorktrees(listed.stdout).find((worktree) => worktree.branch === branch)?.path;
	} catch (error) {
		// Without its directory or its repository nothing of the worktree is left to remove from it. A
		// directory that is there makes the failure a real one, as git not being installed is.
		if (!isOutsideRepository(error) && (await isDirectory(repository))) {
			throw unavailable(`listing the worktrees of the repository failed: ${errorMessage(error)}`, error);
		}
		inRepository = false;
	}
	if (registered !== undefined) {
		await attempt("removing the worktree", async () => {
			// Whether the worktree is gone already the filesystem says, not git: git refuses to remove
			// such a path with words that change from one version to the next.
			if (await isWorktreeGone(registered)) {
				// What is gone loses its registration alone. A prune would take the registration of
				// every worktree of the repository whose directory is out of reach, a worktree of the
				// user on a volume that is not mounted included.
				await unregister(repository, registered);
				return;
			}
			await git(repository, ["worktree", "remove", "--force", registered]);
		});
	}
	if (leftover !== undefined) {
		// A directory a crash left behind is registered nowhere; it goes with the rest.
		await rm(leftover, { recursive: true, force: true });
	}
	if (inRepository) {
		await attempt("deleting the branch", async () => {
			try {
				await git(repository, ["branch", "-D", branch]);
			} catch (error) {
				if (!isBranchGone(error)) {
					throw error;
				}
			}
		});
	}
}

/**
 * Make an agent's worktree for a new run directory from its patch, as an amend does: allocate the
 * worktree, apply the patch with `git apply --index`, and keep the patch in the new run directory.
 * Rejects when the patch does not apply, leaving no worktree and no branch behind.
 */
export async function recreateWorktree(options: RecreateWorktreeOptions): Promise<WorktreeRecord> {
	const source = isAbsolute(options.patchPath) ? options.patchPath : resolve(options.runDir, options.patchPath);
	const patch = await attempt("reading the patch", async () => {
		const stats = await stat(source);
		if (!stats.isFile()) {
			throw new WorktreeUnavailableError(`${quote(options.patchPath)} is not a file`);
		}
		return stats;
	});

	const record = await allocateWorktree(options);
	try {
		const location = await locate(resolve(options.workspace), record, options.runDir);
		// An empty patch holds no change, and git refuses a file with no patch in it.
		if (patch.size > 0) {
			await git(location.worktree, ["apply", "--index", source]);
		}
		// No record may point at the old run, so the patch lives in the new one as well.
		const target = join(location.runDirectory, record.patchPath);
		if (target !== source) {
			await copyFileAtomic(source, target);
		}
		record.files = await changedFiles(location.worktree, record.baseCommit);
	} catch (error) {
		// What was made is taken back, so that a later attempt starts from nothing.
		await removeWorktree(options.workspace, record, options.runDir).catch(() => undefined);
		// The first words are for the usual case, a patch that does not fit the tree it meets.
		const mismatch =
			patch.size > 0 && error instanceof GitError && /patch failed|does not apply|corrupt patch/.test(error.stderr ?? "");
		const reason = mismatch ? "the patch does not apply to the new worktree" : "the worktree could not be set up";
		throw unavailable(`${reason}: ${errorMessage(error)}`, error);
	}
	return record;
}

// Everything below is shared by the functions above.

/** The attempts to make a worktree that wait for one another, by repository and branch; each maps to the tail of the last. */
const making = new Map<string, Promise<void>>();

/** Run `task` once every attempt started before it for the same key has settled, successfully or not. */
function oneAtATime<T>(key: string, task: () => Promise<T>): Promise<T> {
	const settled = (promise: Promise<unknown>): Promise<void> =>
		promise.then(
			() => undefined,
			() => undefined,
		);
	const result = settled(making.get(key) ?? Promise.resolve()).then(task);
	const tail = settled(result).then(() => {
		// The entry goes once no attempt waits behind the last one.
		if (making.get(key) === tail) {
			making.delete(key);
		}
	});
	making.set(key, tail);
	return result;
}

/**
 * Make the worktree of `record` in the run directory: what an earlier attempt left goes first, then
 * the branch is made, then the worktree on it. The branch is a step of its own, so that the attempt
 * knows the branch for its own: when the worktree cannot be added, the branch and everything
 * registered on it are taken back. A branch that was there before is not touched.
 */
async function makeWorktree(workspace: string, runDir: string, record: WorktreeRecord): Promise<void> {
	await attempt("clearing what an earlier attempt left behind", () => clearSlot(workspace, runDir, record));
	const directory = join(resolve(runDir), WORKTREES_DIRECTORY);
	if (await isDirectory(directory)) {
		await addWorktree(workspace, runDir, record);
		return;
	}
	await attempt("creating the directory of the worktrees", () => mkdir(directory, { recursive: true }));
	try {
		await addWorktree(workspace, runDir, record);
	} catch (error) {
		// The directory was made for this attempt alone, and nothing came of it.
		await rmdir(directory).catch(() => undefined);
		throw error;
	}
}

async function addWorktree(workspace: string, runDir: string, record: WorktreeRecord): Promise<void> {
	await attempt("creating the branch", () => git(workspace, ["branch", record.branch, record.baseCommit]));
	try {
		await attempt("adding the worktree", () =>
			git(workspace, ["worktree", "add", join(resolve(runDir), record.path), record.branch]),
		);
	} catch (error) {
		// What the attempt made is taken back, so that the next attempt starts from nothing.
		await removeWorktree(workspace, record, runDir).catch(() => undefined);
		throw error;
	}
}

/**
 * Take away what an earlier attempt of this run left at the branch and at the path of the record: a
 * branch without a worktree, a registration whose worktree is gone, and a directory under neither.
 * A worktree that is there and valid is left alone, the agent's own or one that is not this
 * extension's to take: nothing is cleared then, and the branch cannot be made over it.
 */
async function clearSlot(workspace: string, runDir: string, record: WorktreeRecord): Promise<void> {
	const registered = parseWorktrees((await git(workspace, ["worktree", "list", "--porcelain"])).stdout).find(
		(worktree) => worktree.branch === record.branch,
	)?.path;
	const at = join(resolve(runDir), record.path);
	for (const path of [registered, at]) {
		if (path !== undefined && !(await isWorktreeGone(path))) {
			return;
		}
	}
	await removeWorktree(workspace, record, runDir);
}

/**
 * Take the registration of the worktree at `path` away, as a prune of that one worktree would. Git
 * has no command for one: `git worktree prune` goes over the whole repository. The entry is found by
 * the path its `gitdir` file names, which is the path `git worktree list` prints, so no other
 * worktree of the repository is touched.
 */
async function unregister(repository: string, path: string): Promise<void> {
	const common = resolve(repository, (await git(repository, ["rev-parse", "--git-common-dir"])).stdout.trim());
	const entries = join(common, REGISTRATIONS_DIRECTORY);
	const names = await readdir(entries).catch((error: unknown) => {
		// A repository without a linked worktree has no such directory.
		if (isMissing(error)) {
			return [];
		}
		throw error;
	});
	for (const name of names) {
		const gitdir = await readFile(join(entries, name, "gitdir"), "utf8").catch(() => undefined);
		if (gitdir?.trimEnd().replace(/\/\.git$/, "") !== path) {
			continue;
		}
		await rm(join(entries, name), { recursive: true, force: true });
	}
}

/**
 * The directories this extension keeps inside the workspace, workspace-relative, which are no
 * change of the user's working tree: when the setting `storageDir` names a directory inside the
 * workspace, git counts what the extension writes there as untracked. A run directory is
 * `<storage directory>/projects/<key>/runs/<run id>` (`store/paths.ts`), so the runs of the project
 * are its parent, and the storage directory lies three above that. Only a directory below the
 * workspace is named, judged by where the two really are; one that is not, or that holds the
 * workspace, would hide a change of the workspace.
 */
async function ownDirectories(workspace: string, runDir: string): Promise<string[]> {
	const root = await realDirectory(resolve(workspace));
	const runs = dirname(resolve(runDir));
	const ignored: string[] = [];
	for (const directory of [runs, dirname(dirname(dirname(runs)))]) {
		const inside = relative(root, await realDirectory(directory));
		if (inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) {
			ignored.push(toPosix(inside));
		}
	}
	return ignored;
}

/** Where a directory really is; one that cannot be resolved is taken as written. */
async function realDirectory(directory: string): Promise<string> {
	try {
		return await realpath(directory);
	} catch {
		return directory;
	}
}

async function isDirectory(path: string): Promise<boolean> {
	return stat(path).then(
		(entry) => entry.isDirectory(),
		() => false,
	);
}

function isMissing(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** The absolute paths of a record's worktree and of the run directory its paths are relative to. */
interface Location {
	worktree: string;
	runDirectory: string;
}

function unavailable(message: string, cause?: unknown): WorktreeUnavailableError {
	return new WorktreeUnavailableError(message, cause === undefined ? undefined : { cause });
}

/** Run a step for a worktree and report a failure as the worktree being unavailable, with what caused it. */
async function attempt<T>(step: string, task: () => Promise<T>): Promise<T> {
	try {
		return await task();
	} catch (error) {
		const message = error instanceof WorktreeUnavailableError ? error.message : `${step} failed: ${errorMessage(error)}`;
		throw unavailable(message, error);
	}
}

function checkSlug(value: string, what: string): string {
	// It becomes a branch component and a directory name. Git refuses a component with "..", one that starts with a
	// dot, and one that ends with a dot or with ".lock"; here none of them may stand for a directory outside the
	// worktrees directory either.
	if (
		typeof value !== "string" ||
		!SLUG.test(value) ||
		value.includes("..") ||
		value.startsWith(".") ||
		value.endsWith(".") ||
		value.endsWith(".lock")
	) {
		throw unavailable(`${what} must be a slug of letters, digits, ".", "_", and "-", not ${describe(value)}`);
	}
	return value;
}

/** The branch of a record, once it is sure to be one this extension made: `wf/<run id>/<agent key>`. */
function ownedBranch(record: WorktreeRecord): string {
	const parts = typeof record.branch === "string" ? record.branch.split("/") : [];
	if (
		parts.length !== 3 ||
		parts[0] !== BRANCH_PREFIX ||
		parts.slice(1).some((part) => !SLUG.test(part) || part.includes(".."))
	) {
		throw unavailable(`${quote(record.branch)} is not the branch of a worktree this extension made; it is left alone`);
	}
	return record.branch;
}

async function locate(workspace: string, record: WorktreeRecord, runDir?: string): Promise<Location> {
	if (runDir !== undefined) {
		const runDirectory = resolve(runDir);
		const worktree = join(runDirectory, record.path);
		if (!isUnder(join(runDirectory, WORKTREES_DIRECTORY), worktree)) {
			throw unavailable(`${quote(record.path)} is not a worktree of ${quote(runDir)}`);
		}
		return { worktree, runDirectory };
	}
	const listed = await attempt("listing the worktrees of the repository", async () =>
		parseWorktrees((await git(workspace, ["worktree", "list", "--porcelain"])).stdout),
	);
	const entry = listed.find((worktree) => worktree.branch === record.branch);
	if (entry === undefined) {
		throw unavailable(`no worktree of the repository is on the branch ${quote(record.branch)}; it was removed`);
	}
	// The run directory is the worktree's path without the relative path of the record.
	const worktree = resolve(entry.path);
	let runDirectory = worktree;
	for (let depth = record.path.split("/").length; depth > 0; depth -= 1) {
		runDirectory = dirname(runDirectory);
	}
	if (toPosix(relative(runDirectory, worktree)) !== record.path) {
		throw unavailable(
			`the worktree of the branch ${quote(record.branch)} is at ${quote(entry.path)}, not at ${quote(record.path)} of a run directory`,
		);
	}
	return { worktree, runDirectory };
}

function patchFile(runDirectory: string, record: WorktreeRecord): string {
	return isAbsolute(record.patchPath) ? record.patchPath : join(runDirectory, record.patchPath);
}

/**
 * The commit the worktree started from, as the record names it, once the repository still holds
 * it. The patch is the worktree against that commit: without the commit there is no patch to
 * make, and one against HEAD would hold nothing of what the agent committed.
 */
async function startingCommit(worktree: string, record: WorktreeRecord): Promise<string> {
	const base = record.baseCommit;
	if (!COMMIT_ID.test(base)) {
		throw unavailable(`${quote(describe(base))} is not the id of the commit the worktree started from`);
	}
	const there = await git(worktree, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).then(
		() => true,
		(error: unknown) => {
			// Git answers a revision it cannot find with status 1 and nothing else; any other failure is its own.
			if (error instanceof GitError && error.exitCode === 1) {
				return false;
			}
			throw error;
		},
	);
	if (!there) {
		throw unavailable(`the commit the worktree started from, ${quote(base)}, is no longer in the repository`);
	}
	return base;
}

/**
 * Stage the file the agent was asked to write, wherever in the worktree it is: `git add -A` leaves
 * out what git ignores, and the file would go with the worktree. A path that leads outside the
 * worktree, and one that is no file (the ask failed with `OutputMissing`), adds nothing.
 */
async function keepOutput(worktree: string, options: CaptureOptions | undefined): Promise<void> {
	const given = options?.outputPath;
	if (typeof given !== "string" || given === "") {
		return;
	}
	const target = resolve(options?.cwd ?? worktree, given);
	if (
		!(await stat(target).then(
			(file) => file.isFile(),
			() => false,
		))
	) {
		return;
	}
	// Compared by where they really are, since the two may be spelled through a symbolic link; the
	// name of the file itself is kept as written, for a link to a file is published as the link.
	const [root, directory] = await Promise.all([realpath(worktree), realpath(dirname(target))]);
	const inside = relative(root, directory);
	if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
		return;
	}
	// The pathspec is literal, so that a name with "*" or "[" in it is not read as a pattern.
	await git(worktree, ["add", "-A", "-f", "--", `:(literal)${toPosix(join(inside, basename(target)))}`]);
}

/** Write the staged diff of the worktree against `base` to `patch` in one step. */
async function writePatch(worktree: string, patch: string, base: string): Promise<void> {
	const temporary = `${patch}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await mkdir(dirname(patch), { recursive: true });
		// Git writes the patch itself: the bytes of the diff reach the file as they are, in a file that is not UTF-8
		// too, and a large patch is never held in memory.
		await git(worktree, [
			"diff",
			"--cached",
			base,
			"--binary",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			`--output=${temporary}`,
		]);
		await rename(temporary, patch);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function copyFileAtomic(source: string, target: string): Promise<void> {
	const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await mkdir(dirname(target), { recursive: true });
		await copyFile(source, temporary);
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** The paths of the worktree that its index holds differently from `base`, sorted. */
async function changedFiles(worktree: string, base: string): Promise<string[]> {
	const { stdout } = await git(worktree, ["diff", "--cached", "--name-only", "-z", base]);
	return stdout
		.split("\0")
		.filter((name) => name !== "")
		.map(toPosix)
		.sort();
}

/** The worktrees of a repository as `git worktree list --porcelain` lists them. */
function parseWorktrees(output: string): { path: string; branch?: string }[] {
	const worktrees: { path: string; branch?: string }[] = [];
	let current: { path: string; branch?: string } | undefined;
	for (const line of output.split("\n")) {
		if (line === "") {
			current = undefined;
			continue;
		}
		const space = line.indexOf(" ");
		if (space === -1) {
			continue;
		}
		const key = line.slice(0, space);
		const value = line.slice(space + 1);
		if (key === "worktree") {
			current = { path: value };
			worktrees.push(current);
		} else if (key === "branch" && current !== undefined) {
			current.branch = value.replace(/^refs\/heads\//, "");
		}
	}
	return worktrees;
}

function describeChanges(status: GitStatus): string {
	const groups: [name: string, paths: string[]][] = [
		["staged", status.staged],
		["unstaged", status.unstaged],
		["untracked", status.untracked],
	];
	const described: string[] = [];
	for (const [name, paths] of groups) {
		if (paths.length === 0) {
			continue;
		}
		const shown = paths.slice(0, NAMED_CHANGES).join(", ");
		described.push(`${name}: ${shown}${paths.length > NAMED_CHANGES ? ", and more" : ""}`);
	}
	return described.join("; ");
}

/** Whether `target` is below `root`, and not `root` itself. */
function isUnder(root: string, target: string): boolean {
	return target !== root && target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Whether git said that this is not a repository, in the words of one command or another. */
function isOutsideRepository(error: unknown): boolean {
	return error instanceof GitError && /not (?:a|inside a) git repository/i.test(`${error.message} ${error.stderr}`);
}

/**
 * Whether a worktree is gone already: its registered path is missing, or what took its place is no
 * worktree, for the `.git` file of a worktree is missing or no plain file. The filesystem says
 * instead of git, whose refusal to remove such a path is worded differently from one version to
 * the next. A `.git` file that is there leaves the verdict to git, whose failure to remove the
 * worktree is a real one then, one a prune would not clean up after either.
 */
async function isWorktreeGone(path: string): Promise<boolean> {
	const directory = await stat(path).catch(() => undefined);
	if (directory === undefined || !directory.isDirectory()) {
		return true;
	}
	const dotGit = await stat(join(path, ".git")).catch(() => undefined);
	return dotGit === undefined || !dotGit.isFile();
}

/** Git's answer to deleting a branch that does not exist. */
function isBranchGone(error: unknown): boolean {
	return error instanceof GitError && error.exitCode === 1 && (error.stderr ?? "").includes("not found");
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
