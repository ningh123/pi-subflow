/**
 * Where the extension keeps its data: the directories of the projects, the runs, and the drafts,
 * and the files of a run.
 *
 * Every path is plain arithmetic on `node:path`: nothing here touches the disk, so the layout
 * can be checked without a file system and every module builds a path the same way. The one thing
 * read from elsewhere is the home directory, for a storage directory that starts with `~`. An id
 * that would not make a single directory name is refused instead of being joined, so an id that
 * came in through a tool call can never climb out of the directory it belongs to.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

/** The directory under the agent directory that holds everything when `storageDir` is empty. */
const ROOT_DIRECTORY = "subflow";

const PROJECTS_DIRECTORY = "projects";
const RUNS_DIRECTORY = "runs";
const DRAFTS_DIRECTORY = "drafts";

/** The directory saved workflows live in, both under a project and under the agent directory. */
const SAVED_DIRECTORY = "subflows";
/** The directory under a workspace where pi keeps what belongs to that project. */
const PROJECT_SETTINGS_DIRECTORY = ".pi";

/** The end of the file name of a draft and of a saved workflow. */
const WORKFLOW_SUFFIX = ".workflow.ts";

/** Hex characters of the hash that ends a project key. */
const HASH_LENGTH = 8;

/**
 * The longest sanitized path that is kept in a project key. With the hash it stays far below the
 * 255 bytes most file systems allow a directory name.
 */
const KEY_TEXT_MAX_LENGTH = 200;

/** The longest slug of a draft's name in its file name. */
const SLUG_MAX_LENGTH = 40;

/** The slug of a draft whose name has no letter or digit left. */
const NAMELESS_SLUG = "workflow";

const CHARACTER_OUTSIDE_KEY = /[^A-Za-z0-9.-]/g;
const CHARACTER_OUTSIDE_SLUG = /[^A-Za-z0-9._-]/g;
const LEADING_NOT_WORD = /^[^A-Za-z0-9]+/;
/** A character that turns a name into a path: a separator of either platform, or the end of a path in C. */
const PATH_CHARACTER = /[/\\\0]/;

/**
 * The key of the project directory of a workspace: its path with every character outside
 * `[A-Za-z0-9.-]` replaced by `-`, then `-` and the first eight hex characters of the sha256 of
 * the path, so two paths that sanitize alike never share a directory.
 *
 * The path is taken as it is spelled. The file system alone can tell that two spellings name
 * one workspace, so the caller resolves the path first when it wants that. Of a path longer than
 * 200 characters only the last 200 are kept, which still end in the name of the workspace: the
 * hash, not the text, is what tells two paths apart.
 */
export function projectKey(cwd: string): string {
	const sanitized = cwd.replace(CHARACTER_OUTSIDE_KEY, "-").slice(-KEY_TEXT_MAX_LENGTH);
	return `${sanitized}-${hash8(cwd)}`;
}

/** What `workflowRoot` reads besides the two directories. */
export interface WorkflowRootOptions {
	/** The home directory, which a storage directory that starts with `~` is read against; the one of the process by default. */
	home?: string;
}

/**
 * The root of all run data: `<agentDir>/subflow`, or `storageDir` when the setting is not empty.
 *
 * A `storageDir` that is `~` or starts with `~` and a separator is read as under the home
 * directory, as a shell reads it: who writes `~/subflow-data` means that directory, not one
 * literally named `~`. A `~` of another user is left as it is, since nothing here can look it up.
 */
export function workflowRoot(agentDir: string, storageDir: string, options: WorkflowRootOptions = {}): string {
	if (storageDir === "") return join(agentDir, ROOT_DIRECTORY);
	const home = options.home ?? homedir();
	if (storageDir === "~") return home;
	if (storageDir.startsWith("~/") || storageDir.startsWith("~\\")) return join(home, storageDir.slice(2));
	return storageDir;
}

/** The usage ledger, `usage.jsonl` directly under the root: one line per ask that settles. */
export function usageLedgerPath(root: string): string {
	return join(root, "usage.jsonl");
}

/** The directory of one project under the root: `projects/<key>`. */
export function projectDir(root: string, key: string): string {
	return join(root, PROJECTS_DIRECTORY, directoryName(key, "project key"));
}

/** The directory that holds a directory per run. */
export function runsDir(projectDir: string): string {
	return join(projectDir, RUNS_DIRECTORY);
}

/** The directory of one run. */
export function runDirPath(runsDir: string, runId: string): string {
	return join(runsDir, directoryName(runId, "run id"));
}

/** The directory that holds the drafts of a project. */
export function draftsDir(projectDir: string): string {
	return join(projectDir, DRAFTS_DIRECTORY);
}

/** The file a run reads its record from and rewrites atomically on every change. */
export function runJsonPath(runDir: string): string {
	return join(runDir, "run.json");
}

/** The file the results of a run are delivered through, one line per delivery. */
export function journalPath(runDir: string): string {
	return join(runDir, "journal.jsonl");
}

/** The script of a run as it was first compiled. */
export function originalPath(runDir: string): string {
	return join(runDir, "original.ts");
}

/** The script of a run with every fill spliced in. */
export function effectivePath(runDir: string): string {
	return join(runDir, "effective.ts");
}

/** The compiled script a run started with, which a resume loads instead of compiling again. */
export function compiledPath(runDir: string): string {
	return join(runDir, "compiled.json");
}

/** The directory that holds the TypeScript and the schemas of every fill, by hole id. */
export function fillsDir(runDir: string): string {
	return join(runDir, "fills");
}

/** The directory that holds a directory per ask. */
export function asksDir(runDir: string): string {
	return join(runDir, "asks");
}

/** The directory of one ask: its `config.json`, `persona.md`, `result.json`, and `stderr.log`. */
export function askDirPath(runDir: string, askId: string): string {
	return join(runDir, "asks", directoryName(askId, "ask id"));
}

/** The directory the pi sessions of the subagents are kept in, one session per named agent. */
export function sessionsDir(runDir: string): string {
	return join(runDir, "sessions");
}

/** The directory that holds a worktree per agent and, beside them, the patches of the agents. */
export function worktreesDir(runDir: string): string {
	return join(runDir, "worktrees");
}

/** The directory that holds the files and documents a run publishes as artifacts. */
export function artifactsDir(runDir: string): string {
	return join(runDir, "artifacts");
}

/** The directory a subagent's question is written to before the main agent is woken. */
export function questionsDir(runDir: string): string {
	return join(runDir, "questions");
}

/** The directory the answer to a question is written to for the subagent to find. */
export function answersDir(runDir: string): string {
	return join(runDir, "answers");
}

/** The directory that holds the notes of the subagents: questions that wait for nobody. */
export function notesDir(runDir: string): string {
	return join(runDir, "notes");
}

/** Where saved workflows are looked for: `.pi/subflows` of the workspace, then `subflows` of the agent directory. */
export function savedDirs(cwd: string, agentDir: string): string[] {
	return [join(cwd, PROJECT_SETTINGS_DIRECTORY, SAVED_DIRECTORY), join(agentDir, SAVED_DIRECTORY)];
}

/**
 * The file of a draft: `<slug>-<id>.workflow.ts` in `dir`. The slug of the name keeps
 * `[A-Za-z0-9._-]`, turns every other character into `-`, and stops at 40 characters. It starts
 * with a letter or a digit and is `workflow` when the name has none, so the file is never hidden
 * and never a row of hyphens.
 */
export function draftPath(dir: string, name: string, id: string): string {
	const slug = name.replace(CHARACTER_OUTSIDE_SLUG, "-").replace(LEADING_NOT_WORD, "").slice(0, SLUG_MAX_LENGTH);
	return join(dir, `${slug || NAMELESS_SLUG}-${directoryName(id, "draft id")}${WORKFLOW_SUFFIX}`);
}

/** The first eight hex characters of the sha256 of a UTF-8 text. */
function hash8(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, HASH_LENGTH);
}

/** `value` when it is a single directory or file name. Throws when it is empty, a dot, or holds a path. */
function directoryName(value: string, what: string): string {
	if (value === "" || value === "." || value === ".." || PATH_CHARACTER.test(value)) {
		throw new Error(`The ${what} ${JSON.stringify(value)} is not a name: it is empty or holds a path.`);
	}
	return value;
}
