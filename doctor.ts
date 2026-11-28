/**
 * `/subflow doctor`: one line per check that says whether what a run needs
 * is in place, and what to do about what is not.
 *
 * The doctor checks the `pi` child, the sandbox, the compiler, git, the storage directory, and the
 * stored runs of the project, and warns about what is wrong but does not keep a run from starting: a
 * workspace that is no git repository, a setting that could not be read, an agent definition that
 * cannot be used, and a run directory whose record cannot be read. Every failure names its fix, and
 * so does every warning that has something to do about it.
 *
 * The doctor looks for nothing on its own. The caller passes how the `pi` child and git are started,
 * a function that starts and stops a trivial sandbox, the directories to look at, and the settings as
 * the user wrote them. A check that throws fails with the reason and the doctor goes on. Nothing the
 * doctor waits for holds it for good: the commands and the sandbox probe are given the same time.
 */

import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { compileScript } from "./compiler/index.ts";
import { AUTO_APPROVE_ENV } from "./integration/rpc.ts";
import { GitError, git, runCommand } from "./runtime/world.ts";
import { parseSettings } from "./settings.ts";
import { ensureDir } from "./store/fs.ts";
import { projectDir, projectKey, runsDir } from "./store/paths.ts";
import { listRuns } from "./store/runs.ts";
import { isInvalidAgentDefinition, loadAgentDefinitions } from "./subagent/agents.ts";

/**
 * The compiler pulls in the TypeScript package, which would cost every session start a good slice
 * of its load time, so it is imported the first time the compiler check runs, and every check
 * after that shares the one load.
 */
let compilerModule: Promise<typeof import("./compiler/index.ts")> | undefined;

/** Loads the compiler once per process: the first check pays for the load, the rest reuse it. */
function loadCompiler(): Promise<typeof import("./compiler/index.ts")> {
	compilerModule ??= import("./compiler/index.ts");
	return compilerModule;
}

/** How a line of the doctor reads: the check passed, something is wrong that a run can do without, or the check failed. */
export type DoctorLevel = "ok" | "warning" | "fail";

/** One line of the doctor: a check that passed or failed, or one warning of a check that has several. */
export interface DoctorLine {
	level: DoctorLevel;
	/** The check the line is about, such as `pi child` or `storage`. */
	name: string;
	message: string;
	/** What to do about a failure. A warning carries one when there is something to do. */
	fix?: string;
}

/** What the doctor needs, which the caller has and the doctor does not look for itself. */
export interface DoctorDependencies {
	/** How the `pi` child is started: the command and the arguments that come before those of pi, such as `["pi"]`. */
	piCommand: readonly string[];
	/** Starts a trivial sandbox, checks that it runs, and stops it again. Resolves with a short message for its line, or nothing; rejects with the reason when any of that fails. */
	sandbox: () => Promise<string | undefined>;
	/** How git is started for its version; `["git"]` when omitted. The repository of the workspace is always asked from the git of the PATH. */
	gitCommand?: readonly string[];
	/** The workspace the doctor looks at. */
	cwd: string;
	/** Whether the project is trusted, which alone lets its agent definitions be read. */
	trusted: boolean;
	/** The root of the run data as it is in effect: `<agentDir>/subflow`, or the `storageDir` setting when it is not empty. */
	storageDir: string;
	/** The `subflow` settings as the user wrote them. */
	rawSettings: unknown;
	/** What compiles the probe script; `compileScript` of the package when omitted. */
	compile?: typeof compileScript;
	/** How long a command or the sandbox probe may take before the doctor gives up on it, in milliseconds; 20000 when omitted. */
	commandTimeoutMs?: number;
}

/** The checks that can fail, each with the fix its failure names. */
type FailingCheck = "pi child" | "sandbox" | "compiler" | "git" | "storage" | "stored runs";

/** What to do about a check that failed. */
const FIXES: Readonly<Record<FailingCheck, string>> = {
	"pi child":
		"Run that command with --version in a terminal, since a subagent is started with exactly that command; reinstall pi (@earendil-works/pi-coding-agent) when it prints no version.",
	sandbox:
		"Reinstall the package with its dependencies (npm install) and reload: the QuickJS engine of @earendil-works/pi-codemode did not start, and no workflow runs without it.",
	compiler:
		"Reinstall the package with its dependencies (npm install) and reload, so that typescript and facade.d.ts are whole again.",
	git: "Install git, or put it on the PATH; worktree subagents and the git calls of a script need it.",
	storage: 'Make the directory writable, or set "storageDir" in the "subflow" settings to a directory you can write to.',
	"stored runs": 'Make the directory readable, or set "storageDir" in the "subflow" settings to a directory you can read.',
};

/** What to do about a pi child older than the one this package is built for. */
const PI_OLD_FIX =
	"Update pi (@earendil-works/pi-coding-agent) to 1.6.0 or later, the version pi-subflow is built for, and reload the session.";

/** What to do about a setting that could not be read as it was written. */
const SETTINGS_FIX = 'Correct it in the "subflow" settings of pi, or remove the key: the default is used until then.';

/** The version of pi this package is built for: the one its peer dependency names. Below it the check of the pi child fails. */
const MINIMUM_PI_VERSION = "1.6.0";

/** A version as a command prints it inside a line: three numbers, and what a pre-release adds after a dash. */
const VERSION = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;

/** What to do about an agent definition that cannot be used. */
const DEFINITION_FIX = "Fix the file by hand: a definition has a version of 1, a name equal to its file name, and a description.";

/** What to do about a run directory whose record cannot be used. */
const DAMAGED_RUN_FIX = "Delete the directory by hand: no command can use what it holds, and nothing deletes it for you.";

/** What to do about a workspace that is no repository. */
const REPOSITORY_FIX = "Run git init there, or work without worktree subagents and the git calls of a script.";

/** How long a command or the sandbox probe may take before the doctor gives up on it. */
const COMMAND_TIMEOUT_MS = 20_000;

/** How much of what a command printed is kept. */
const OUTPUT_TAIL_BYTES = 4096;

/** The probe script: one phase, one subagent that reads no definition, one ask. */
const PROBE_SCRIPT = [
	'phase("Doctor")',
	'const probe = agent("probe", "You answer with one word.");',
	'const answer = await probe.ask("Say yes.");',
	"return answer;",
].join("\n");

/** Builds an async function from a body, which is how the sandbox runs what the compiler emitted. */
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/**
 * Runs every check, in this order: the `pi` child, the sandbox, the compiler, git, the storage
 * directory, the stored runs, the settings, the approval rule, and the agent definitions.
 *
 * One line per check that passed or failed, and one line per warning: a workspace that is no
 * repository, a setting that could not be read, a run directory whose record cannot be read, and an
 * agent definition that cannot be used. The approval rule adds a line only when it skips the RPC
 * confirmations, so the ordinary case keeps the same output as before. A check that throws fails
 * with the reason and the doctor goes on, so `runDoctor` never rejects, and nothing it waits for
 * holds it past the time a command is given. The storage check creates the directory and writes a
 * file in it, which it removes again.
 */
export async function runDoctor(deps: DoctorDependencies): Promise<DoctorLine[]> {
	const lines: DoctorLine[] = [];
	// A workspace that is no directory cannot hold a command; the version commands run from here then.
	const commands = isDirectory(deps.cwd) ? deps.cwd : process.cwd();
	const timeoutMs = deps.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;

	await guarded(lines, "pi child", async () => {
		// The version is read from what the command prints: an exit code of zero alone says nothing about
		// how old that pi is, and a subagent is started with exactly this command.
		const printed = await version(deps.piCommand, deps, commands);
		const found = VERSION.exec(printed)?.[0];
		if (found === undefined) throw new Failure(`printed no version: ${JSON.stringify(printed)}`, FIXES["pi child"]);
		if (olderThan(found, MINIMUM_PI_VERSION)) {
			throw new Failure(`${found} is below ${MINIMUM_PI_VERSION}, the version pi-subflow is built for`, PI_OLD_FIX);
		}
		lines.push(ok("pi child", found));
	});
	await guarded(lines, "sandbox", async () => {
		const message = await within(deps.sandbox(), timeoutMs, `the sandbox probe did not answer within ${timeoutMs} ms`);
		lines.push(ok("sandbox", typeof message === "string" && message !== "" ? message : "ok"));
	});
	await guarded(lines, "compiler", () => checkCompiler(deps, commands, lines));
	await guarded(lines, "git", () => checkGit(deps, commands, lines));
	await guarded(lines, "storage", () => checkStorage(deps, lines));
	await guarded(lines, "stored runs", () => checkRuns(deps, lines));
	checkSettings(deps, lines);
	checkAutoApprove(deps, lines);
	checkAgents(deps, commands, lines);
	return lines;
}

/** A check that failed for a reason whose fix is not the fix of the check: a pi child that is too old is not one that prints no version. */
class Failure extends Error {
	readonly fix: string;

	constructor(message: string, fix: string) {
		super(message);
		this.fix = fix;
	}
}

/** Runs one check and keeps what it throws from ending the doctor: it becomes the fail line of the check, with its fix. */
async function guarded(lines: DoctorLine[], name: FailingCheck, body: () => Promise<void> | void): Promise<void> {
	try {
		await body();
	} catch (error) {
		lines.push({
			level: "fail",
			name,
			message: error instanceof Error ? error.message : String(error),
			fix: error instanceof Failure ? error.fix : FIXES[name],
		});
	}
}

/**
 * What `work` resolves with, or a rejection once `timeoutMs` has passed without an answer: a probe
 * that never reports would hold the doctor for good. The timer is dropped as soon as `work` settles
 * and keeps the process alive until then: with a probe that never reports it is the only thing that
 * does, and without it a process with nothing else to do would leave before the doctor answered.
 * An answer that comes after the doctor gave up adds nothing.
 */
async function within<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(message)), timeoutMs);
	});
	try {
		return await Promise.race([work, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** Whether the version `a` is older than `b`: the three numbers are compared in turn, and a pre-release counts as the version it names. */
function olderThan(a: string, b: string): boolean {
	const numbers = (version: string): number[] => (version.split("-")[0] ?? "").split(".").map(Number);
	const [left, right] = [numbers(a), numbers(b)];
	for (const [index, part] of left.entries()) {
		const other = right[index] ?? 0;
		if (part !== other) return part < other;
	}
	return false;
}

/** A line of a check that passed. */
function ok(name: string, message: string): DoctorLine {
	return { level: "ok", name, message };
}

/**
 * Prints a line of the doctor as the terminal shows it: `✓ pi child 1.6.0` for a check that
 * passed, `✗ sandbox: <reason> → <fix>` for one that failed, and `! <message>` for a warning, with
 * `→ <fix>` when there is something to do.
 */
export function formatDoctorLine(line: DoctorLine): string {
	if (line.level === "ok") return `✓ ${line.name} ${line.message}`;
	if (line.level === "fail") return withFix(`✗ ${line.name}: ${line.message}`, line.fix);
	return withFix(`! ${line.message}`, line.fix);
}

/** A line of the doctor, followed by its fix when it has one. */
function withFix(text: string, fix: string | undefined): string {
	return fix === undefined ? text : `${text} → ${fix}`;
}

/** What `<command> --version` prints on its first line, trimmed. Throws when the command cannot run, fails, or prints nothing. */
async function version(command: readonly string[], deps: DoctorDependencies, cwd: string): Promise<string> {
	if (command.length === 0 || command[0] === "") throw new Error("names no command to start");
	const args = [...command.slice(1), "--version"];
	const result = await runCommand(cwd, command[0], args, {
		timeoutMs: deps.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
		output: { tail: OUTPUT_TAIL_BYTES },
	});
	if (result.exitCode !== 0) {
		const detail = firstLineOf(result.stderr) ?? firstLineOf(result.stdout);
		throw new Error(`exited with code ${result.exitCode}${detail === undefined ? "" : `: ${detail}`}`);
	}
	const line = firstLineOf(result.stdout) ?? firstLineOf(result.stderr);
	if (line === undefined) throw new Error("printed nothing");
	return line;
}

/** The first line of a text that says something, trimmed. */
function firstLineOf(text: string): string | undefined {
	return text
		.split(/\r?\n/)
		.find((candidate) => candidate.trim() !== "")
		?.trim();
}

/** Compiles the probe script: the compiler of the package has to make one phase and one ask out of it. */
async function checkCompiler(deps: DoctorDependencies, cwd: string, lines: DoctorLine[]): Promise<void> {
	const { compileScript } = await loadCompiler();
	const result = await (deps.compile ?? compileScript)({ text: PROBE_SCRIPT, path: join(cwd, "pi-subflow-doctor.ts") }, "run");
	if (!result.ok) {
		const diagnostics = result.diagnostics.map((item) => `${item.line}:${item.column} ${item.code} ${item.message}`).join("; ");
		throw new Error(`the probe script did not compile: ${diagnostics}`);
	}
	const { script } = result;
	if (script.phases.length !== 1 || script.askCount !== 1 || script.agentRefs.length > 0) {
		throw new Error("the probe script compiled into something else than one phase and one ask");
	}
	// The body has to be the body of an async function, which is what the sandbox runs.
	new AsyncFunction(script.js);
	lines.push(ok("compiler", "ok"));
}

/** Asks git for its version, and whether the workspace is a repository, which a run can do without. */
async function checkGit(deps: DoctorDependencies, cwd: string, lines: DoctorLine[]): Promise<void> {
	const printed = await version(deps.gitCommand ?? ["git"], deps, cwd);
	lines.push(ok("git", printed.replace(/^git version\s+/, "")));
	let inside = false;
	if (isDirectory(deps.cwd)) {
		try {
			inside = (await git(deps.cwd, ["rev-parse", "--is-inside-work-tree"])).stdout.trim() === "true";
		} catch (error) {
			// Outside a repository git says so; any other failure of git is the failure of the check.
			if (!(error instanceof GitError) || !error.message.includes("is not inside a git repository")) throw error;
		}
	}
	if (!inside) {
		lines.push({ level: "warning", name: "git", message: `${deps.cwd} is not a git repository`, fix: REPOSITORY_FIX });
	}
}

/** Creates the storage directory, writes a file in it, reads it back, and removes it. */
async function checkStorage(deps: DoctorDependencies, lines: DoctorLine[]): Promise<void> {
	const root = deps.storageDir;
	try {
		await ensureDir(root);
	} catch (error) {
		throw new Error(`cannot create ${root}: ${codeOf(error)}: ${messageOf(error)}`);
	}
	const probe = join(root, `.doctor-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
	const text = `pi-subflow doctor probe of process ${process.pid}`;
	try {
		await writeFile(probe, text, { encoding: "utf8", flag: "wx" });
		if ((await readFile(probe, "utf8")) !== text) throw new Error("read back another text than it wrote");
	} catch (error) {
		throw new Error(`cannot write in ${root}: ${messageOf(error)}`);
	} finally {
		await rm(probe, { force: true });
	}
	lines.push(ok("storage", root));
}

/**
 * The stored runs of the project, as `listRuns` reads them: one warning per run directory that
 * holds no record this version can use, with its path, its reason, and what to do about it. The
 * check reads and writes nothing of a run directory, and no runs directory at all is none stored.
 */
async function checkRuns(deps: DoctorDependencies, lines: DoctorLine[]): Promise<void> {
	const runs = runsDir(projectDir(deps.storageDir, projectKey(deps.cwd)));
	const listing = await listRuns(runs);
	if (listing.damaged.length === 0) {
		lines.push(ok("stored runs", listing.runs.length === 0 ? "none stored" : `${listing.runs.length} stored`));
		return;
	}
	for (const entry of listing.damaged) {
		lines.push({
			level: "warning",
			name: "stored runs",
			message: `${entry.path} cannot be used: ${entry.reason}`,
			fix: DAMAGED_RUN_FIX,
		});
	}
}

/** One warning per problem of the settings, each the line `parseSettings` writes and what to do about it. */
function checkSettings(deps: DoctorDependencies, lines: DoctorLine[]): void {
	const { problems } = parseSettings(deps.rawSettings);
	if (problems.length === 0) {
		lines.push(ok("settings", "ok"));
		return;
	}
	for (const message of problems) lines.push({ level: "warning", name: "settings", message, fix: SETTINGS_FIX });
}

/**
 * Reports the RPC `spawn` and `update` confirmation bypass when it is on, and which source turns it
 * on: the `subflow.autoApprove` setting or the environment variable. The bypass is a feature, but
 * one that changes what a confirmation means, so the doctor names it when it applies. The ordinary
 * case adds no line, leaving the doctor's output unchanged for a session that asks the user.
 */
function checkAutoApprove(deps: DoctorDependencies, lines: DoctorLine[]): void {
	const fromEnv = process.env[AUTO_APPROVE_ENV] === "1";
	const fromSettings = parseSettings(deps.rawSettings).settings.autoApprove;
	if (!fromEnv && !fromSettings) return;
	const sources = [
		fromSettings ? '"subflow.autoApprove" setting' : undefined,
		fromEnv ? `${AUTO_APPROVE_ENV}=1` : undefined,
	].filter((source) => source !== undefined);
	lines.push({
		level: "warning",
		name: "autoApprove",
		message: `on (${sources.join(" and ")}): spawn and update skip the confirmation`,
		fix: fromEnv
			? `Unset ${AUTO_APPROVE_ENV} to ask the user again${fromSettings ? ', and set "subflow.autoApprove" to false' : ""}.`
			: 'Set "subflow.autoApprove" to false to ask the user again.',
	});
}

/** One warning per definition file that cannot be used, with its path and its reason. */
function checkAgents(deps: DoctorDependencies, cwd: string, lines: DoctorLine[]): void {
	const entries = loadAgentDefinitions(cwd, deps.trusted);
	const invalid = entries.filter(isInvalidAgentDefinition);
	if (invalid.length === 0) {
		lines.push(ok("agent definitions", entries.length === 0 ? "none defined" : `${entries.length} defined`));
	}
	for (const entry of invalid) {
		lines.push({
			level: "warning",
			name: "agent definitions",
			message: `${entry.path} cannot be used: ${entry.reason}`,
			fix: DEFINITION_FIX,
		});
	}
}

/** Whether a path is a directory that is there. */
function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** The message of an error, whatever it is. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The code of an error such as `ENOTDIR`, or `unknown` where it has none, so a failure names a stable errno. */
function codeOf(error: unknown): string {
	return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "unknown";
}
