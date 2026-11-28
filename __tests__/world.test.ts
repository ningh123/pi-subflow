import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import {
	CancelledError,
	endLeftoverCommands,
	GitError,
	GREP_TIMEOUT_MS,
	type GrepOptions,
	git,
	gitChangedFiles,
	gitDiff,
	gitLog,
	gitStatus,
	globFiles,
	grepFiles,
	MAX_CONCURRENT_COMMANDS,
	ReadError,
	type RecordedCommand,
	type RunCommandOptions,
	readFileIn,
	resolveInside,
	runCommand,
	setProcessStartTimes,
	WorldError,
} from "../runtime/world.ts";

const MIB = 1024 * 1024;
const KIB = 1024;

const workspaces: string[] = [];

after(async () => {
	await Promise.all(workspaces.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function workspace(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-"));
	workspaces.push(dir);
	return dir;
}

async function write(dir: string, relativePath: string, content: string | Buffer): Promise<string> {
	const target = join(dir, relativePath);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, content);
	return target;
}

/**
 * Asserts that the call rejects with an error of the class, which carries the code, and returns it so
 * that its message can be checked too.
 */
async function rejection<T extends Error>(
	run: () => Promise<unknown>,
	type: new (...args: never[]) => T,
	code: string,
): Promise<T> {
	try {
		await run();
	} catch (error) {
		const got = error instanceof Error ? `${error.constructor.name}: ${error.message}` : typeof error;
		assert.ok(error instanceof type, `expected a ${type.name} with code ${code}, got ${got}`);
		assert.equal((error as { code?: unknown }).code, code);
		return error;
	}
	return assert.fail(`expected a rejection with a ${type.name}`);
}

function gitIn(dir: string, args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A git repository with an identity and one commit, ready for more. */
async function repository(): Promise<string> {
	const dir = await workspace();
	gitIn(dir, ["init", "-q"]);
	gitIn(dir, ["config", "user.name", "Workflow Test"]);
	gitIn(dir, ["config", "user.email", "workflow@example.com"]);
	gitIn(dir, ["config", "commit.gpgsign", "false"]);
	await write(dir, "base.txt", "base\n");
	gitIn(dir, ["add", "-A"]);
	gitIn(dir, ["commit", "-q", "-m", "initial commit"]);
	return dir;
}

/** `count` lines of `bytes` bytes each: the text, padded with dots, and a newline. */
function paddedLines(count: number, bytes: number, text: string): string {
	const body = `${text}${".".repeat(bytes)}`.slice(0, bytes - 1);
	return `${`${body}\n`.repeat(count)}`;
}

/** Runs `run` with these environment variables set, and puts the environment back afterwards. */
async function withEnvironment(values: Record<string, string>, run: () => Promise<void>): Promise<void> {
	const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
	Object.assign(process.env, values);
	try {
		await run();
	} finally {
		for (const [name, value] of before) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	}
}

/** A Node program that writes the number of mebibytes in its first argument to stdout, or to stderr with a second one. */
const FLOOD = [
	"const fs = require('node:fs');",
	"const block = Buffer.alloc(1024 * 1024, 120);",
	"let left = Number(process.argv[1]) * block.length;",
	"const fd = process.argv[2] === 'err' ? 2 : 1;",
	"while (left > 0) left -= fs.writeSync(fd, block, 0, Math.min(left, block.length));",
].join("\n");

/** A Node program that writes nine mebibytes to each stream. */
const FLOOD_BOTH = [
	"const fs = require('node:fs');",
	"const block = Buffer.alloc(1024 * 1024, 120);",
	"for (let i = 0; i < 9; i += 1) fs.writeSync(1, block);",
	"for (let i = 0; i < 9; i += 1) fs.writeSync(2, block);",
].join("\n");

/**
 * A Node program that writes its pid to `<file>.pid` and appends a line to `<file>` twenty times a second. It
 * ends by itself after a while, so that a test that fails leaves nothing running.
 */
const LOOPING_WRITER = [
	"const fs = require('node:fs');",
	"const file = process.argv[1];",
	"fs.writeFileSync(file + '.pid', String(process.pid));",
	"setInterval(() => fs.appendFileSync(file, 'x\\n'), 20);",
	"setTimeout(() => process.exit(0), 15000);",
].join("\n");

/** A Node program that ignores SIGTERM and writes its pid to `<file>.pid`. */
const STUBBORN_WRITER = [
	"process.on('SIGTERM', () => {});",
	"require('node:fs').writeFileSync(process.argv[1] + '.pid', String(process.pid));",
	"setTimeout(() => {}, 15000);",
].join("\n");

/**
 * A Node program that starts the program in `argv[1]` with the remaining arguments, attached to none of the
 * command's pipes, and stays alive for a while. Given twice, it makes a command, a child, and a grandchild.
 */
const SPAWNER = [
	"const { spawn } = require('node:child_process');",
	"spawn(process.execPath, ['-e', ...process.argv.slice(1)], { stdio: 'ignore' });",
	"setTimeout(() => {}, 15000);",
].join("\n");

/**
 * A Node program that starts a detached child holding the program's own pipes, writes the child's id to
 * `<file>.pid`, and marks its own end in `<file>.exited`: after that marker only what it started is left.
 */
const LEAVING_SPAWNER = [
	"const { spawn } = require('node:child_process');",
	"const fs = require('node:fs');",
	"const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit', detached: true });",
	"child.unref();",
	"fs.writeFileSync(process.argv[1] + '.pid', String(child.pid));",
	"process.on('exit', () => fs.writeFileSync(process.argv[1] + '.exited', ''));",
	"console.log('done');",
].join("\n");

/**
 * A Node program that starts a child that stays in its process group, writes both ids to `<file>.pids`,
 * and stays alive for a while, so that a test that fails leaves nothing running.
 */
const STAYING_SPAWNER = [
	"const { spawn } = require('node:child_process');",
	"const fs = require('node:fs');",
	"const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });",
	"fs.writeFileSync(process.argv[1] + '.pids', String(process.pid) + ' ' + String(child.pid));",
	"setTimeout(() => {}, 15000);",
].join("\n");

/** The reason the tests about process groups are skipped where there are none. */
const POSIX_ONLY = process.platform === "win32" ? "process groups exist on POSIX only" : false;
/** The reason the tests that lock paths away are skipped: only a POSIX system honors the bit, and root is not stopped by it. */
const LOCKABLE =
	process.platform === "win32"
		? "chmod does not lock a path away on Windows"
		: process.getuid?.() === 0
			? "root is not stopped by a permission bit"
			: false;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** The grace periods the kill-grace tests inject, so that the ladder from SIGTERM to SIGKILL is proven in milliseconds instead of the 5 seconds of production. */
const TEST_KILL_GRACE_MS = 200;
const TEST_KILL_FALLBACK_MS = 300;

/** Whether a process has this pid right now. One that has ended but was not waited for still has it. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Waits until a file is there; a few seconds is more than starting three processes takes. */
async function waitFor(file: string): Promise<void> {
	for (let waited = 0; waited < 5000; waited += 20) {
		if (
			await stat(file).then(
				() => true,
				() => false,
			)
		) {
			return;
		}
		await sleep(20);
	}
	assert.fail(`${file} was not written`);
}

/**
 * Waits until no process has the pid any more, which is once it has ended and been waited for. A process
 * still there at the end is killed, so that a failed test leaves nothing behind.
 */
async function assertGone(pid: number, what: string, limitMs = 3000): Promise<void> {
	for (let waited = 0; waited < limitMs && isAlive(pid); waited += 20) {
		await sleep(20);
	}
	if (isAlive(pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// It ended between the two checks.
		}
		assert.fail(`${what} (pid ${pid}) is still running`);
	}
}

/** Waits until `condition` holds, for a moment at a time, and names `what` when it never does. */
async function until(what: string, condition: () => boolean | Promise<boolean>, limitMs = 5000): Promise<void> {
	for (let waited = 0; waited < limitMs; waited += 20) {
		if (await condition()) {
			return;
		}
		await sleep(20);
	}
	assert.fail(`${what} did not happen within ${limitMs} ms`);
}

/** Whether a process group still has a member: a signal of 0 to the group reaches one and nothing else. */
function groupIsAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Ends a process group a test started, whatever it still holds, so that a failed test leaves nothing behind. */
function endGroup(pgid: number): void {
	try {
		process.kill(-pgid, "SIGKILL");
	} catch {
		// It ended between the checks.
	}
}

/** The commands a run still has recorded, and none when it keeps no file of them. */
async function recorded(runDir: string): Promise<RecordedCommand[]> {
	const text = readTextOf(join(runDir, "commands.json"));
	return text === "" ? [] : (JSON.parse(text) as RecordedCommand[]);
}

/**
 * A Node program that writes its pid to `<file>`, appends a line "S <file>" to `<log>`, and ends once
 * `<file>.go` is there, appending "E <file>" first: a command a test lets run as long as it needs. It
 * ends by itself after a while, so that a test that fails leaves nothing running.
 */
const GATED = [
	"const fs = require('node:fs');",
	"const file = process.argv[1];",
	"const log = process.argv[2];",
	"fs.writeFileSync(file, String(process.pid));",
	"fs.appendFileSync(log, 'S ' + file + '\\n');",
	"const deadline = Date.now() + 30000;",
	"const tick = () => {",
	"\tif (fs.existsSync(file + '.go') || Date.now() > deadline) {",
	"\t\tfs.appendFileSync(log, 'E ' + file + '\\n');",
	"\t\tprocess.exit(0);",
	"\t}",
	"\tsetTimeout(tick, 10);",
	"};",
	"tick();",
].join("\n");

/** The log of `GATED` replayed: the number of each command in the order it started and in the order it ended, and the most that ran at once. */
function replay(log: string): { started: number[]; ended: number[]; peak: number } {
	const started: number[] = [];
	const ended: number[] = [];
	let running = 0;
	let peak = 0;
	for (const line of readTextOf(log).split("\n")) {
		const [event, file] = line.split(" ");
		if (file === undefined) continue;
		running += event === "S" ? 1 : -1;
		peak = Math.max(peak, running);
		(event === "S" ? started : ended).push(Number(file.slice(file.lastIndexOf("-") + 1)));
	}
	return { started, ended, peak };
}

function readTextOf(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

/** A host that stops a run and exits at once, as pi does on shutdown: it runs one command in the workspace, aborts it after a moment, and exits the moment its promise settles. */
const HOST_THAT_EXITS = [
	`import { runCommand } from ${JSON.stringify(new URL("../runtime/world.ts", import.meta.url).href)};`,
	"const [workspace, runDir] = process.argv.slice(1);",
	"const controller = new AbortController();",
	"const run = runCommand(workspace, 'sh', ['-c', \"(trap '' TERM; echo started; sleep 60) & wait\"], undefined, controller.signal, undefined, runDir);",
	"run.catch(() => process.exit(0));",
	"setTimeout(() => controller.abort(), 700);",
].join("\n");

describe("resolveInside", () => {
	it("resolves a relative path against the workspace and normalizes it", async () => {
		const dir = await workspace();
		assert.equal(resolveInside(dir, "src/a.ts"), join(dir, "src", "a.ts"));
		assert.equal(resolveInside(dir, "./src/../src/a.ts"), join(dir, "src", "a.ts"));
		assert.equal(resolveInside(dir, "."), dir);
	});

	it("accepts an absolute path that is already inside the workspace", async () => {
		const dir = await workspace();
		assert.equal(resolveInside(dir, join(dir, "src", "a.ts")), join(dir, "src", "a.ts"));
		assert.equal(resolveInside(dir, join(dir, "src", "..", "a.ts")), join(dir, "a.ts"));
	});

	it("drops a leading @ from a relative and from an absolute path", async () => {
		const dir = await workspace();
		assert.equal(resolveInside(dir, "@src/a.ts"), join(dir, "src", "a.ts"));
		assert.equal(resolveInside(dir, `@${join(dir, "src", "a.ts")}`), join(dir, "src", "a.ts"));
	});

	it("accepts a path that reaches the workspace through a symbolic link to it", async () => {
		const dir = await workspace();
		await write(dir, "a.txt", "a");
		const elsewhere = await workspace();
		await symlink(dir, join(elsewhere, "alias"), "dir");
		assert.equal(resolveInside(dir, join(elsewhere, "alias", "a.txt")), join(elsewhere, "alias", "a.txt"));
	});

	it("rejects a symbolic link inside the workspace that leads outside it", async () => {
		const dir = await workspace();
		const elsewhere = await workspace();
		await write(elsewhere, "secret.txt", "secret");
		await symlink(join(elsewhere, "secret.txt"), join(dir, "leak.txt"));
		const error = await rejection(async () => resolveInside(dir, "leak.txt"), ReadError, "ReadError");
		assert.match(error.message, /escapes the workspace/);
		// A link to a directory outside must not smuggle a path under itself through either.
		await symlink(elsewhere, join(dir, "outside"), "dir");
		const overDir = await rejection(async () => resolveInside(dir, join("outside", "secret.txt")), ReadError, "ReadError");
		assert.match(overDir.message, /escapes the workspace/);
	});

	it("rejects a path that escapes the workspace", async () => {
		const dir = await workspace();
		for (const path of ["../outside.txt", "src/../../outside.txt", join(dirname(dir), "outside.txt"), "/etc/hosts"]) {
			const error = await rejection(async () => resolveInside(dir, path), ReadError, "ReadError");
			assert.match(error.message, /escapes the workspace/);
		}
	});

	it("rejects an empty path, a blank one, and one with a NUL byte", async () => {
		const dir = await workspace();
		for (const path of ["", "@", "  "]) {
			await rejection(async () => resolveInside(dir, path), ReadError, "ReadError");
		}
		await rejection(async () => resolveInside(dir, "a\0b"), ReadError, "ReadError");
	});

	it("rejects a path that is not a string", async () => {
		const dir = await workspace();
		for (const path of [5, null, undefined]) {
			const error = await rejection(async () => resolveInside(dir, path as unknown as string), ReadError, "ReadError");
			assert.match(error.message, /path must be a string/);
		}
	});
});

describe("globFiles", () => {
	/** A workspace with files at several depths, dot entries, links, and directories the walk must skip. */
	async function tree(): Promise<string> {
		const dir = await workspace();
		await write(dir, "b.txt", "b");
		await write(dir, "a.md", "a");
		await write(dir, "src/main.ts", "m");
		await write(dir, "src/util/helper.ts", "h");
		await write(dir, "src/index.js", "i");
		await write(dir, "src/[weird].js", "w");
		await write(dir, "docs/guide.md", "g");
		await write(dir, ".hidden/file.ts", "f");
		await write(dir, "src/.dot.ts", "d");
		await write(dir, ".git/config", "c");
		await write(dir, "node_modules/pkg/index.js", "p");
		await write(dir, "linked.md", "l");
		await symlink(join(dir, "linked.md"), join(dir, "link-to-file.md"));
		await symlink(join(dir, "src"), join(dir, "link-to-dir"));
		return dir;
	}

	it("returns every file outside the skipped directories, sorted", async () => {
		const dir = await tree();
		assert.deepEqual(await globFiles(dir, "**"), [
			"a.md",
			"b.txt",
			"docs/guide.md",
			"link-to-file.md",
			"linked.md",
			"src/[weird].js",
			"src/index.js",
			"src/main.ts",
			"src/util/helper.ts",
		]);
	});

	it("matches a pattern against the whole path, so a bare wildcard names the top level only", async () => {
		const dir = await tree();
		assert.deepEqual(await globFiles(dir, "*.md"), ["a.md", "link-to-file.md", "linked.md"]);
		assert.deepEqual(await globFiles(dir, "src/*.ts"), ["src/main.ts"]);
		assert.deepEqual(await globFiles(dir, "src/**/*.ts"), ["src/main.ts", "src/util/helper.ts"]);
	});

	it("expands braces and matches a character class, one that opens with a bracket included", async () => {
		const dir = await tree();
		assert.deepEqual(await globFiles(dir, "**/*.{md,js}"), [
			"a.md",
			"docs/guide.md",
			"link-to-file.md",
			"linked.md",
			"src/[weird].js",
			"src/index.js",
		]);
		assert.deepEqual(await globFiles(dir, "src/[!u]*.ts"), ["src/main.ts"]);
		assert.deepEqual(await globFiles(dir, "src/[[]weird].js"), ["src/[weird].js"]);
	});

	it("matches a dot entry only with a pattern segment that starts with a dot", async () => {
		const dir = await tree();
		assert.deepEqual(await globFiles(dir, "**/*.ts"), ["src/main.ts", "src/util/helper.ts"]);
		assert.deepEqual(await globFiles(dir, ".hidden/*.ts"), [".hidden/file.ts"]);
		assert.deepEqual(await globFiles(dir, "src/.*"), ["src/.dot.ts"]);
	});

	it("lists a link to a file but does not follow one to a directory", async () => {
		const dir = await tree();
		assert.deepEqual(await globFiles(dir, "link*"), ["link-to-file.md", "linked.md"]);
		assert.deepEqual(await globFiles(dir, "link-to-dir/**"), []);
	});

	it("never enters a version control directory or node_modules", async () => {
		const dir = await tree();
		assert.deepEqual(await globFiles(dir, "{.git,node_modules}/**/*"), []);
		assert.deepEqual(await globFiles(dir, "**/config"), []);
	});

	it("returns 2000 matches and rejects on the 2001st", async () => {
		const dir = await workspace();
		await Promise.all(Array.from({ length: 2000 }, (_, index) => write(dir, `f${index}.ts`, "")));
		const matches = await globFiles(dir, "*.ts");
		assert.equal(matches.length, 2000);
		assert.equal(matches.at(-1), "f999.ts");
		await write(dir, "one-more.ts", "");
		const error = await rejection(() => globFiles(dir, "*.ts"), ReadError, "ReadError");
		assert.match(error.message, /more than 2000 files match "\*\.ts"/);
	});

	it("rejects an empty, absolute, or parent-relative pattern", async () => {
		const dir = await tree();
		for (const pattern of ["", "/**", "../*", "src/../**", "./**"]) {
			const error = await rejection(() => globFiles(dir, pattern), ReadError, "ReadError");
			assert.match(error.message, /glob pattern must be/);
		}
	});

	it("rejects a pattern with an unclosed brace or class", async () => {
		const dir = await tree();
		for (const pattern of ["src/*.{ts,js", "src/[a", "src/a}"]) {
			const error = await rejection(() => globFiles(dir, pattern), ReadError, "ReadError");
			assert.match(error.message, /unclosed/);
		}
	});

	it("rejects when the workspace cannot be listed", async () => {
		const dir = await workspace();
		const error = await rejection(() => globFiles(join(dir, "missing"), "**"), ReadError, "ReadError");
		assert.match(error.message, /cannot list/);
	});

	it("passes a symbolic link that leads nowhere over, in the walk and in the search", async () => {
		const dir = await workspace();
		await write(dir, "here.txt", "needle\n");
		await symlink(join(dir, "gone.txt"), join(dir, "dangling.txt"));
		assert.deepEqual(await globFiles(dir, "**"), ["here.txt"]);
		assert.deepEqual(await grepFiles(dir, "needle"), [{ path: "here.txt", line: 1, text: "needle" }]);
	});

	it("passes over a directory it cannot list and keeps walking the rest of the workspace", { skip: LOCKABLE }, async () => {
		const dir = await workspace();
		await write(dir, "visible.txt", "needle here\n");
		await write(dir, "locked/hidden.txt", "needle behind a lock\n");
		await chmod(join(dir, "locked"), 0o000);
		try {
			assert.deepEqual(await globFiles(dir, "**"), ["visible.txt"]);
			assert.deepEqual(await grepFiles(dir, "needle"), [{ path: "visible.txt", line: 1, text: "needle here" }]);
		} finally {
			// Give the directory back, or the cleanup of the workspace would fail where it cannot enter either.
			await chmod(join(dir, "locked"), 0o700);
		}
	});
});

describe("readFileIn", () => {
	it("reads a file as UTF-8 text", async () => {
		const dir = await workspace();
		await write(dir, "src/hello.txt", "hello — こんにちは\n");
		assert.equal(await readFileIn(dir, "src/hello.txt"), "hello — こんにちは\n");
		assert.equal(await readFileIn(dir, "@src/hello.txt"), "hello — こんにちは\n");
		assert.equal(await readFileIn(dir, join(dir, "src", "hello.txt")), "hello — こんにちは\n");
	});

	it("returns a file of exactly 1 MiB and rejects one byte more", async () => {
		const dir = await workspace();
		await write(dir, "limit.txt", "a".repeat(MIB));
		assert.equal((await readFileIn(dir, "limit.txt")).length, MIB);
		await write(dir, "over.txt", "a".repeat(MIB + 1));
		const error = await rejection(() => readFileIn(dir, "over.txt"), ReadError, "ReadError");
		assert.match(error.message, /larger than 1 MiB/);
	});

	it("rejects a missing file", async () => {
		const dir = await workspace();
		const error = await rejection(() => readFileIn(dir, "missing.txt"), ReadError, "ReadError");
		assert.match(error.message, /"missing\.txt" does not exist/);
	});

	it("rejects a directory and a path outside the workspace", async () => {
		const dir = await workspace();
		await write(dir, "dir/file.txt", "x");
		const notAFile = await rejection(() => readFileIn(dir, "dir"), ReadError, "ReadError");
		assert.match(notAFile.message, /not a regular file/);
		const error = await rejection(() => readFileIn(dir, "../outside.txt"), ReadError, "ReadError");
		assert.match(error.message, /escapes the workspace/);
	});

	it("reads through a symbolic link that stays inside the workspace", async () => {
		const dir = await workspace();
		await write(dir, "src/hello.txt", "hello\n");
		await symlink(join(dir, "src", "hello.txt"), join(dir, "link.txt"));
		assert.equal(await readFileIn(dir, "link.txt"), "hello\n");
		await symlink("src", join(dir, "link-dir"), "dir");
		assert.equal(await readFileIn(dir, join("link-dir", "hello.txt")), "hello\n");
	});

	it("rejects a read through a symbolic link planted in the workspace that leads outside it", async () => {
		const dir = await workspace();
		const elsewhere = await workspace();
		await write(elsewhere, "secret.txt", "secret");
		await symlink(join(elsewhere, "secret.txt"), join(dir, "leak.txt"));
		const error = await rejection(() => readFileIn(dir, "leak.txt"), ReadError, "ReadError");
		assert.match(error.message, /escapes the workspace/);
		// A link to a directory outside is rejected for anything reached under it too.
		await symlink(elsewhere, join(dir, "outside"), "dir");
		const overDir = await rejection(() => readFileIn(dir, join("outside", "secret.txt")), ReadError, "ReadError");
		assert.match(overDir.message, /escapes the workspace/);
	});

	it("reads through a workspace reached over a symbolic link, and still rejects a link out of it", async () => {
		// The same shape as a workspace under /tmp read through /private/tmp on macOS: the root is
		// only reachable over a link, so it is judged by where it really is.
		const base = await workspace();
		await write(base, "ws/inside.txt", "inside");
		const holder = await workspace();
		await symlink(base, join(holder, "alias"), "dir");
		const root = join(holder, "alias", "ws");
		assert.equal(await readFileIn(root, "inside.txt"), "inside");
		// A link inside that points back in through the alias path stays readable: both sides are
		// compared where they really lead, not as written.
		await symlink(join(holder, "alias", "ws", "inside.txt"), join(root, "aliased.txt"));
		assert.equal(await readFileIn(root, "aliased.txt"), "inside");
		// A link that really leads out of the workspace is refused even though it sits inside as written.
		await write(holder, "elsewhere.txt", "elsewhere");
		await symlink(join(holder, "elsewhere.txt"), join(root, "out.txt"));
		const error = await rejection(() => readFileIn(root, "out.txt"), ReadError, "ReadError");
		assert.match(error.message, /escapes the workspace/);
	});

	it("reports a symbolic link that leads nowhere as a missing file", async () => {
		const dir = await workspace();
		await symlink(join(dir, "gone.txt"), join(dir, "dangling.txt"));
		const error = await rejection(() => readFileIn(dir, "dangling.txt"), ReadError, "ReadError");
		assert.match(error.message, /does not exist/);
	});

	it("rejects a binary file", async () => {
		const dir = await workspace();
		await write(dir, "image.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]));
		const error = await rejection(() => readFileIn(dir, "image.png"), ReadError, "ReadError");
		assert.match(error.message, /binary/);
	});

	it("reports a file it cannot open as permission denied", { skip: LOCKABLE }, async () => {
		const dir = await workspace();
		const locked = await write(dir, "locked.txt", "needle\n");
		await chmod(locked, 0o000);
		try {
			const error = await rejection(() => readFileIn(dir, "locked.txt"), ReadError, "ReadError");
			assert.match(error.message, /permission denied/);
		} finally {
			// Give the file back, or the cleanup of the workspace would fail where it cannot enter either.
			await chmod(locked, 0o700);
		}
	});
});

describe("grepFiles", () => {
	it("returns one entry per matching line with its path, number, and whole text", async () => {
		const dir = await workspace();
		await write(dir, "src/b.ts", "// TODO: beta\nplain\n// TODO: again\n");
		await write(dir, "src/a.ts", "const alpha = 1;\n// TODO: alpha\n");
		await write(dir, "docs/c.md", "TODO in docs\n");
		assert.deepEqual(await grepFiles(dir, "TODO"), [
			{ path: "docs/c.md", line: 1, text: "TODO in docs" },
			{ path: "src/a.ts", line: 2, text: "// TODO: alpha" },
			{ path: "src/b.ts", line: 1, text: "// TODO: beta" },
			{ path: "src/b.ts", line: 3, text: "// TODO: again" },
		]);
	});

	it("narrows the files with a glob and searches every visible file without one", async () => {
		const dir = await workspace();
		await write(dir, "src/a.ts", "TODO\n");
		await write(dir, "docs/c.md", "TODO\n");
		await write(dir, ".hidden/h.txt", "TODO\n");
		await write(dir, "notes.txt", "TODO\n");
		const paths = async (glob?: string) => (await grepFiles(dir, "TODO", glob)).map((match) => match.path);
		assert.deepEqual(await paths("**/*.{ts,md}"), ["docs/c.md", "src/a.ts"]);
		assert.deepEqual(await paths(), ["docs/c.md", "notes.txt", "src/a.ts"]);
		assert.deepEqual(await paths(".hidden/*.txt"), [".hidden/h.txt"]);
	});

	it("matches the ends of a line and strips a carriage return from the text", async () => {
		const dir = await workspace();
		await write(dir, "crlf.txt", "alpha begin\r\nend alpha\r\nalpha\r\n");
		assert.deepEqual(await grepFiles(dir, "^alpha"), [
			{ path: "crlf.txt", line: 1, text: "alpha begin" },
			{ path: "crlf.txt", line: 3, text: "alpha" },
		]);
		assert.deepEqual(
			(await grepFiles(dir, "alpha$")).map((match) => match.line),
			[2, 3],
		);
	});

	it("searches a file across many chunks, including a line that spans two of them and a last line without a newline", async () => {
		const dir = await workspace();
		// 3000 lines of 100 bytes cross several 64 KiB chunks; the long line starts in one and ends in the next.
		const longLine = `needle${"x".repeat(70000)}`;
		await write(
			dir,
			"big.txt",
			`${paddedLines(1500, 100, "plain")}${longLine}\n${paddedLines(1499, 100, "plain")}needle at the end`,
		);
		const matches = await grepFiles(dir, "^needle");
		assert.deepEqual(
			matches.map((match) => match.line),
			[1501, 3001],
		);
		assert.equal(matches[0]?.text, longLine);
		assert.equal(matches[1]?.text, "needle at the end");
	});

	it("passes over binary files and lines longer than 1 MiB", async () => {
		const dir = await workspace();
		await write(
			dir,
			"bin.dat",
			Buffer.concat([Buffer.from("needle before the NUL\n"), Buffer.from([0]), Buffer.from("needle after\n")]),
		);
		await write(dir, "huge.txt", `needle${"y".repeat(MIB)}\nneedle in a short line\n`);
		assert.deepEqual(await grepFiles(dir, "needle"), [{ path: "huge.txt", line: 2, text: "needle in a short line" }]);
	});

	it("fails a search whose expression cannot finish in time, and the host stays responsive after it", async () => {
		const dir = await workspace();
		await write(dir, "evil.txt", `${"a".repeat(MIB)}\nneedle\n`);
		const started = Date.now();
		const error = await rejection(() => grepFiles(dir, "(a+)+b", undefined, { timeoutMs: 300 }), ReadError, "ReadError");
		const elapsed = Date.now() - started;
		assert.match(error.message, /timed out after 300 ms/);
		// The default deadline is 5 s; the call gave up at the one the test set, long before a frozen host would have been missed.
		assert.ok(
			elapsed < GREP_TIMEOUT_MS / 2,
			`failed after ${elapsed} ms, close to the default deadline of ${GREP_TIMEOUT_MS} ms`,
		);
		// The worker stuck on the expression was ended with the search, so the next one starts fresh and answers in time.
		const again = Date.now();
		assert.deepEqual(await grepFiles(dir, "needle"), [{ path: "evil.txt", line: 2, text: "needle" }]);
		assert.ok(Date.now() - again < GREP_TIMEOUT_MS, "the search after the timeout did not complete promptly");
	});

	it("rejects a timeout that is not a positive number of milliseconds", async () => {
		const dir = await workspace();
		await write(dir, "a.txt", "x\n");
		for (const timeoutMs of [0, -1, Number.POSITIVE_INFINITY, "300"]) {
			await rejection(() => grepFiles(dir, "x", undefined, { timeoutMs } as GrepOptions), ReadError, "ReadError");
		}
	});

	it("never follows a symbolic link that leads out of the workspace", async () => {
		const dir = await workspace();
		const outside = await workspace();
		await write(outside, "secret.txt", "outside needle\n");
		await write(dir, "mine.txt", "inside needle\n");
		await symlink(join(outside, "secret.txt"), join(dir, "leak.txt"));
		assert.deepEqual(await globFiles(dir, "**"), ["mine.txt"]);
		assert.deepEqual(await grepFiles(dir, "needle"), [{ path: "mine.txt", line: 1, text: "inside needle" }]);
	});

	it("still follows a symbolic link that stays inside the workspace", async () => {
		const dir = await workspace();
		await write(dir, "target.txt", "needle in the target\n");
		await write(dir, "sub/keep.txt", "");
		await symlink(join(dir, "target.txt"), join(dir, "absolute-link.txt"));
		await symlink("target.txt", join(dir, "relative-link.txt"));
		await symlink(join(dir, "target.txt"), join(dir, "sub", "up-link.txt"));
		assert.deepEqual(await globFiles(dir, "**"), [
			"absolute-link.txt",
			"relative-link.txt",
			"sub/keep.txt",
			"sub/up-link.txt",
			"target.txt",
		]);
		assert.deepEqual(await grepFiles(dir, "needle"), [
			{ path: "absolute-link.txt", line: 1, text: "needle in the target" },
			{ path: "relative-link.txt", line: 1, text: "needle in the target" },
			{ path: "sub/up-link.txt", line: 1, text: "needle in the target" },
			{ path: "target.txt", line: 1, text: "needle in the target" },
		]);
	});

	it("rejects an invalid expression and an invalid glob", async () => {
		const dir = await workspace();
		await write(dir, "a.txt", "x\n");
		for (const pattern of ["[", "(", "a**", "\\"]) {
			const error = await rejection(() => grepFiles(dir, pattern), ReadError, "ReadError");
			assert.match(error.message, /invalid regular expression/);
		}
		const error = await rejection(() => grepFiles(dir, "x", "src/{a,b"), ReadError, "ReadError");
		assert.match(error.message, /unclosed/);
	});

	it("returns 2000 matches and rejects on the 2001st", async () => {
		const dir = await workspace();
		await write(dir, "many.txt", `${"match\n".repeat(2000)}plain\n`);
		assert.equal((await grepFiles(dir, "match")).length, 2000);
		await write(dir, "many.txt", `${"match\n".repeat(2001)}plain\n`);
		const error = await rejection(() => grepFiles(dir, "match"), ReadError, "ReadError");
		assert.match(error.message, /more than 2000 lines match/);
	});

	it("returns 256 KiB of matching text and rejects one line more", async () => {
		const dir = await workspace();
		await write(dir, "size.txt", paddedLines(256, KIB, "match"));
		assert.equal((await grepFiles(dir, "^match")).length, 256);
		await write(dir, "size.txt", paddedLines(257, KIB, "match"));
		const error = await rejection(() => grepFiles(dir, "^match"), ReadError, "ReadError");
		assert.match(error.message, /more than 256 KiB/);
	});

	it("rejects a pattern that is not a string", async () => {
		const dir = await workspace();
		await write(dir, "a.txt", "x\n");
		for (const pattern of [5, null]) {
			const error = await rejection(() => grepFiles(dir, pattern as unknown as string), ReadError, "ReadError");
			assert.match(error.message, /grep pattern must be a string/);
		}
	});

	it("passes over a file it cannot open, like a binary one, and keeps the rest searchable", { skip: LOCKABLE }, async () => {
		const dir = await workspace();
		const locked = await write(dir, "locked.txt", "needle behind a lock\n");
		await write(dir, "open.txt", "needle in the open\n");
		await chmod(locked, 0o000);
		try {
			assert.deepEqual(await grepFiles(dir, "needle"), [{ path: "open.txt", line: 1, text: "needle in the open" }]);
		} finally {
			// Give the file back, or the cleanup of the workspace would fail where it cannot enter either.
			await chmod(locked, 0o700);
		}
	});

	it("never searches a line past 1 MiB whose end arrives in a later chunk", async () => {
		const dir = await workspace();
		// A line of 1 MiB and 3 chunks more fills the carried line past the cap at a chunk end while no
		// newline is in sight; the chunks after that are not searched either, until its newline ends the line.
		const discarded = `needle${"y".repeat(MIB + 3 * (64 * KIB) + 1234)}\n`;
		await write(dir, "discard.txt", `${discarded}needle in a short line\n`);
		assert.deepEqual(await grepFiles(dir, "needle"), [{ path: "discard.txt", line: 2, text: "needle in a short line" }]);
	});

	it("keeps a multi-byte character intact when a chunk boundary falls inside it", async () => {
		const dir = await workspace();
		// The chunks a search reads are 64 KiB: the two bytes of "é" sit on either side of the first
		// boundary, and the unfinished line keeps them apart until they are joined for the worker.
		const line = `${"x".repeat(64 * KIB - 1)}éλneedle\n`;
		await write(dir, "split.txt", `${line}plain\n`);
		const matches = await grepFiles(dir, "needle$");
		assert.equal(matches.length, 1);
		assert.equal(matches[0]?.path, "split.txt");
		assert.equal(matches[0]?.line, 1);
		// The whole line comes back, so the exact text is what proves the bytes joined without a replacement character.
		assert.equal(matches[0]?.text, `${"x".repeat(64 * KIB - 1)}éλneedle`);
	});
});

describe("git", () => {
	it("changedFiles without a base lists the modified tracked files, staged or not, and the untracked ones", async () => {
		const dir = await repository();
		await write(dir, "base.txt", "changed\n");
		await write(dir, "staged.txt", "new, staged\n");
		gitIn(dir, ["add", "staged.txt"]);
		await write(dir, "untracked.txt", "new, never added\n");
		await write(dir, "fresh/nested.txt", "in a new directory\n");
		assert.deepEqual(await gitChangedFiles(dir), ["base.txt", "fresh/", "staged.txt", "untracked.txt"]);
	});

	it("changedFiles with a base lists tracked files that differ from it, uncommitted edits included and untracked ones not", async () => {
		const dir = await repository();
		const base = gitIn(dir, ["rev-parse", "HEAD"]).trim();
		await write(dir, "committed.txt", "committed after the base\n");
		gitIn(dir, ["add", "committed.txt"]);
		gitIn(dir, ["commit", "-q", "-m", "second commit"]);
		await write(dir, "base.txt", "edited after the base\n");
		await write(dir, "untracked.txt", "never added\n");
		assert.deepEqual(await gitChangedFiles(dir, base), ["base.txt", "committed.txt"]);
		assert.deepEqual(await gitChangedFiles(dir, "HEAD"), ["base.txt"]);
	});

	it("status reports the branch and what is staged, unstaged, and untracked", async () => {
		const dir = await repository();
		await write(dir, "edited.txt", "tracked\n");
		gitIn(dir, ["add", "edited.txt"]);
		gitIn(dir, ["commit", "-q", "-m", "add a file"]);
		// A renamed file is reported once, under its new name, whether it is only staged or edited on top of that.
		gitIn(dir, ["mv", "base.txt", "renamed base.txt"]);
		await write(dir, "renamed base.txt", "staged, then edited again\n");
		await write(dir, "added.txt", "staged\n");
		gitIn(dir, ["add", "added.txt"]);
		await write(dir, "edited.txt", "edited\n");
		await write(dir, "untracked.txt", "untracked\n");
		assert.deepEqual(await gitStatus(dir), {
			branch: gitIn(dir, ["branch", "--show-current"]).trim(),
			clean: false,
			staged: ["added.txt", "renamed base.txt"],
			unstaged: ["edited.txt", "renamed base.txt"],
			untracked: ["untracked.txt"],
		});
	});

	it("status of a clean tree is clean and empty, and has no branch when HEAD is detached", async () => {
		const dir = await repository();
		const branch = gitIn(dir, ["branch", "--show-current"]).trim();
		assert.deepEqual(await gitStatus(dir), { branch, clean: true, staged: [], unstaged: [], untracked: [] });
		gitIn(dir, ["checkout", "-q", "--detach", "HEAD"]);
		const detached = await gitStatus(dir);
		assert.equal(detached.clean, true);
		assert.equal("branch" in detached, false);
	});

	it("a workspace inside a larger repository reports paths relative to itself and nothing from outside it", async () => {
		const dir = await repository();
		await write(dir, "app/deep/a.txt", "a\n");
		await write(dir, "outside/b.txt", "b\n");
		gitIn(dir, ["add", "-A"]);
		gitIn(dir, ["commit", "-q", "-m", "add directories"]);
		await write(dir, "app/deep/a.txt", "changed\n");
		await write(dir, "outside/b.txt", "changed\n");
		const app = join(dir, "app");
		assert.deepEqual(await gitStatus(app), {
			branch: gitIn(dir, ["branch", "--show-current"]).trim(),
			clean: false,
			staged: [],
			unstaged: ["deep/a.txt"],
			untracked: [],
		});
		assert.deepEqual(await gitChangedFiles(app), ["deep/a.txt"]);
	});

	it("log returns the newest commits first with hash, subject, author, and ISO 8601 date", async () => {
		const dir = await repository();
		gitIn(dir, ["commit", "-q", "--allow-empty", "-m", "second commit", "-m", "a body line"]);
		gitIn(dir, ["commit", "-q", "--allow-empty", "-m", "third commit"]);
		const commits = await gitLog(dir);
		assert.deepEqual(
			commits.map((commit) => commit.subject),
			["third commit", "second commit", "initial commit"],
		);
		const newest = commits[0];
		assert.equal(newest?.author, "Workflow Test");
		// Git writes a UTC date as `Z` from 2.45 on and as `+00:00` before that; both are strict ISO 8601.
		assert.match(newest?.date ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/);
		assert.equal(newest?.hash, gitIn(dir, ["rev-parse", "HEAD"]).trim());
		assert.equal((await gitLog(dir, 2)).length, 2);
		assert.deepEqual(await gitLog(dir, 0), []);
		assert.equal((await gitLog(dir, 100)).length, 3);
	});

	it("log rejects a count over 100 and one that is not a non-negative integer", async () => {
		const dir = await repository();
		for (const count of [101, 500, -1, 2.5]) {
			const error = await rejection(() => gitLog(dir, count), GitError, "GitError");
			assert.match(error.message, /from 0 to 100/);
		}
	});

	it("log of a repository without commits is empty", async () => {
		const dir = await workspace();
		gitIn(dir, ["init", "-q"]);
		assert.deepEqual(await gitLog(dir), []);
	});

	it("diff shows the working tree against HEAD, over one path, and against another base", async () => {
		const dir = await repository();
		await write(dir, "base.txt", "changed\n");
		await write(dir, "other.txt", "other\n");
		gitIn(dir, ["add", "other.txt"]);
		const whole = await gitDiff(dir);
		assert.match(whole, /^diff --git a\/base\.txt b\/base\.txt$/m);
		assert.match(whole, /^diff --git a\/other\.txt b\/other\.txt$/m);
		const one = await gitDiff(dir, undefined, "base.txt");
		assert.match(one, /^diff --git a\/base\.txt b\/base\.txt$/m);
		assert.doesNotMatch(one, /other\.txt/);
		const base = gitIn(dir, ["rev-parse", "HEAD"]).trim();
		await write(dir, "base.txt", "changed again\n");
		gitIn(dir, ["add", "base.txt"]);
		gitIn(dir, ["commit", "-q", "-m", "change the base"]);
		assert.match(await gitDiff(dir, base, "base.txt"), /^diff --git a\/base\.txt b\/base\.txt$/m);
	});

	it('diff over the workspace itself, named with ".", "./", or "@.", is the diff of the whole workspace', async () => {
		const dir = await repository();
		await write(dir, "base.txt", "changed\n");
		await write(dir, "nested/other.txt", "other\n");
		gitIn(dir, ["add", "nested/other.txt"]);
		const whole = await gitDiff(dir);
		assert.match(whole, /^diff --git a\/base\.txt b\/base\.txt$/m);
		assert.match(whole, /^diff --git a\/nested\/other\.txt b\/nested\/other\.txt$/m);
		for (const path of [".", "./", ".//", "@.", join(".")]) {
			assert.equal(await gitDiff(dir, undefined, path), whole, `diff over ${JSON.stringify(path)}`);
			assert.equal(await gitDiff(dir, "HEAD", path), whole, `diff over ${JSON.stringify(path)} against HEAD`);
		}
		// A path that is empty or leaves the workspace is still refused.
		await rejection(() => gitDiff(dir, undefined, ""), GitError, "GitError");
		await rejection(() => gitDiff(dir, undefined, ".."), GitError, "GitError");
	});

	it("diff rejects over 512 KiB", async () => {
		const dir = await repository();
		await write(dir, "big.txt", "original\n");
		gitIn(dir, ["add", "big.txt"]);
		gitIn(dir, ["commit", "-q", "-m", "add a file"]);
		await write(dir, "big.txt", `${"changed\n".repeat(70000)}original\n`);
		const error = await rejection(() => gitDiff(dir), GitError, "GitError");
		assert.match(error.message, /more than 512 KiB/);
	});

	it("refuses a base that starts with a dash or names a range before git sees it", async () => {
		const dir = await repository();
		const output = join(dir, "injected.txt");
		const error = await rejection(() => gitDiff(dir, `--output=${output}`), GitError, "GitError");
		assert.match(error.message, /single revision/);
		await rejection(() => gitDiff(dir, "HEAD~1..HEAD"), GitError, "GitError");
		await rejection(() => gitChangedFiles(dir, "HEAD~1..HEAD"), GitError, "GitError");
		await assert.rejects(readFile(output));
	});

	it("refuses a diff path outside the workspace", async () => {
		const dir = await repository();
		const error = await rejection(() => gitDiff(dir, undefined, "../outside.txt"), GitError, "GitError");
		assert.match(error.message, /escapes the workspace/);
	});

	it("every call rejects with GitError outside a repository", async () => {
		const dir = await workspace();
		for (const run of [
			() => git(dir, ["status", "--porcelain"]),
			() => gitChangedFiles(dir),
			() => gitDiff(dir),
			() => gitStatus(dir),
			() => gitLog(dir),
		]) {
			const error = await rejection(run, GitError, "GitError");
			assert.match(error.message, /not inside a git repository/);
		}
	});

	it("the raw call rejects when git fails and carries what it said", async () => {
		const dir = await repository();
		const error = await rejection(() => git(dir, ["rev-parse", "--verify", "no-such-revision"]), GitError, "GitError");
		assert.equal(error.exitCode, 128);
		assert.match(error.stderr ?? "", /Needed a single revision/);
	});

	it("keeps git speaking English whatever the locale of the session", async () => {
		const unborn = await workspace();
		gitIn(unborn, ["init", "-q"]);
		const outside = await workspace();
		await withEnvironment({ LC_ALL: "de_DE.UTF-8", LANG: "de_DE.UTF-8", LANGUAGE: "de" }, async () => {
			assert.deepEqual(await gitLog(unborn), []);
			const error = await rejection(() => gitStatus(outside), GitError, "GitError");
			assert.match(error.message, /not inside a git repository/);
		});
	});

	it("ignores the repository the environment names, as git names one for a hook it runs", async () => {
		const clean = await repository();
		const other = await repository();
		await write(other, "dirty.txt", "uncommitted\n");
		await withEnvironment(
			{ GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, ".git", "index") },
			async () => {
				assert.equal((await gitStatus(clean)).clean, true);
				assert.deepEqual(await gitChangedFiles(clean), []);
			},
		);
	});
});

describe("runCommand", () => {
	it("runs the command in the workspace, with its standard input at end of file", async () => {
		const dir = await workspace();
		const script =
			"console.log(process.cwd()); console.error('warn'); process.stdin.on('end', () => console.log('stdin closed')); process.stdin.resume();";
		const result = await runCommand(dir, "node", ["-e", script]);
		assert.equal(result.exitCode, 0);
		assert.equal(result.stderr, "warn\n");
		assert.deepEqual(result.stdout.trimEnd().split("\n"), [await realpath(dir), "stdin closed"]);
	});

	it("resolves with the exit code of a failing command", async () => {
		const dir = await workspace();
		assert.deepEqual(await runCommand(dir, "node", ["-e", "console.error('no'); process.exit(3)"]), {
			exitCode: 3,
			stdout: "",
			stderr: "no\n",
		});
	});

	it("reports a command that a signal killed as 128 plus the signal number", async () => {
		const dir = await workspace();
		const killed = (signal: string) => runCommand(dir, "node", ["-e", `process.kill(process.pid, '${signal}')`]);
		assert.equal((await killed("SIGTERM")).exitCode, 143);
		assert.equal((await killed("SIGKILL")).exitCode, 137);
	});

	it("rejects a command that cannot be started, naming the command and the system error", async () => {
		const dir = await workspace();
		const error = await rejection(() => runCommand(dir, "no-such-command-pi-subflow", ["--version"]), WorldError, "WorldError");
		assert.match(error.message, /cannot run "no-such-command-pi-subflow"/);
		assert.match(error.message, /ENOENT/);
	});

	it("rejects a command that runs past its timeout", async () => {
		const dir = await workspace();
		const error = await rejection(
			() => runCommand(dir, "node", ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 }),
			WorldError,
			"WorldError",
		);
		assert.match(error.message, /timed out after 200 ms/);
	});

	it("kills a command that ignores SIGTERM once the grace period after its timeout is over", async () => {
		const dir = await workspace();
		const started = Date.now();
		const stubborn = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)";
		await rejection(
			() =>
				runCommand(dir, "node", ["-e", stubborn], { timeoutMs: 200 }, undefined, {
					killGraceMs: TEST_KILL_GRACE_MS,
					killFallbackMs: TEST_KILL_FALLBACK_MS,
				}),
			WorldError,
			"WorldError",
		);
		const elapsed = Date.now() - started;
		assert.ok(elapsed >= 200 + TEST_KILL_GRACE_MS, `rejected after ${elapsed} ms, before the grace period ran out`);
		assert.ok(elapsed < 20000, `rejected after ${elapsed} ms, long after SIGKILL`);
	});

	it("ends a command that times out together with every process it started", { skip: POSIX_ONLY }, async () => {
		const dir = await workspace();
		const log = join(dir, "loop.log");
		// Well over the time starting three processes takes, and far under the fifteen seconds the loop lasts.
		const run = runCommand(dir, "node", ["-e", SPAWNER, SPAWNER, LOOPING_WRITER, log], { timeoutMs: 2500 });
		await waitFor(`${log}.pid`);
		const error = await rejection(() => run, WorldError, "WorldError");
		assert.match(error.message, /timed out after 2500 ms/);
		// The grandchild writes to a file and holds none of the command's pipes, so only the signal to the group reached it.
		const grandchild = Number(await readFile(`${log}.pid`, "utf8"));
		assert.ok(Number.isInteger(grandchild) && grandchild > 0, `the grandchild did not write a pid, but "${grandchild}"`);
		await assertGone(grandchild, "the grandchild of the command");
		const written = (await stat(log)).size;
		await sleep(150);
		assert.equal((await stat(log)).size, written, "the log went on growing after the run had moved on");
	});

	it("kills what a timed-out command started and ignored SIGTERM once the grace period is over, without holding its caller that long", {
		skip: POSIX_ONLY,
	}, async () => {
		const dir = await workspace();
		const file = join(dir, "stubborn");
		const started = Date.now();
		const run = runCommand(dir, "node", ["-e", SPAWNER, STUBBORN_WRITER, file], { timeoutMs: 1500 }, undefined, {
			killGraceMs: TEST_KILL_GRACE_MS,
			killFallbackMs: TEST_KILL_FALLBACK_MS,
		});
		await waitFor(`${file}.pid`);
		await rejection(() => run, WorldError, "WorldError");
		// The command itself honored SIGTERM, so its promise did not wait for the grace period of what it started.
		const rejectedAfter = Date.now() - started;
		assert.ok(rejectedAfter < 4500, `rejected after ${rejectedAfter} ms, after the grace period`);
		const child = Number(await readFile(`${file}.pid`, "utf8"));
		await assertGone(child, "the child of the command", 8000);
		const endedAfter = Date.now() - started;
		assert.ok(
			endedAfter >= 1500 + TEST_KILL_GRACE_MS,
			`the child was gone after ${endedAfter} ms, before SIGKILL could have ended it`,
		);
	});

	it("ends a command with everything it started when the signal of its run aborts, and rejects with CancelledError", {
		skip: POSIX_ONLY,
	}, async () => {
		const dir = await workspace();
		const log = join(dir, "loop.log");
		const stop = new AbortController();
		const command = runCommand(dir, "node", ["-e", SPAWNER, SPAWNER, LOOPING_WRITER, log], undefined, stop.signal);
		await waitFor(`${log}.pid`);
		stop.abort();
		const error = await rejection(() => command, CancelledError, "Cancelled");
		assert.match(error.message, /its run was stopped/);
		assert.ok(!(error instanceof WorldError), "a stopped run is no failure of the world");
		await assertGone(Number(await readFile(`${log}.pid`, "utf8")), "the grandchild of the command");
	});

	it("starts nothing for a signal that is aborted already, and one that aborts after the command ended changes nothing", async () => {
		const dir = await workspace();
		const stopped = new AbortController();
		stopped.abort();
		const error = await rejection(
			() => runCommand(dir, "node", ["-e", "require('node:fs').writeFileSync('started', 'yes')"], undefined, stopped.signal),
			CancelledError,
			"Cancelled",
		);
		assert.match(error.message, /was not started/);
		await assert.rejects(stat(join(dir, "started")));

		const late = new AbortController();
		const result = await runCommand(dir, "node", ["-e", "process.exit(0)"], undefined, late.signal);
		late.abort();
		assert.deepEqual(result, { exitCode: 0, stdout: "", stderr: "" });
	});

	it("rejects with CancelledError when the signal of its run aborts after the command itself has ended", async () => {
		const dir = await workspace();
		const marker = join(dir, "left-behind");
		const stop = new AbortController();
		const command = runCommand(dir, "node", ["-e", LEAVING_SPAWNER, marker], undefined, stop.signal);
		await waitFor(`${marker}.pid`);
		await waitFor(`${marker}.exited`);
		// Only what the command started holds its pipes now; the stop must settle it without ending anything.
		await sleep(50);
		const left = Number(await readFile(`${marker}.pid`, "utf8"));
		try {
			const started = Date.now();
			stop.abort();
			const error = await rejection(() => command, CancelledError, "Cancelled");
			assert.match(error.message, /its run was stopped/);
			assert.ok(
				Date.now() - started < 2000,
				`rejected ${Date.now() - started} ms after the abort, as if it had to end something`,
			);
			// What the command left behind has a group of its own, and the command's group may be gone or its id
			// reused, so nothing is signalled for it.
			assert.ok(isAlive(left), "the process the command left behind was ended with it");
		} finally {
			try {
				process.kill(left, "SIGKILL");
			} catch {
				// It ended between the checks.
			}
		}
		await assertGone(left, "the process the command left behind");
	});

	it("ends a command whose tree is alive and the background child it started when the signal of its run aborts", {
		skip: POSIX_ONLY,
	}, async () => {
		const dir = await workspace();
		const file = join(dir, "background");
		const stop = new AbortController();
		const command = runCommand(dir, "node", ["-e", STAYING_SPAWNER, file], undefined, stop.signal);
		await waitFor(`${file}.pids`);
		const [leader, child] = (await readFile(`${file}.pids`, "utf8"))
			.trim()
			.split(" ")
			.map((pid) => Number(pid));
		assert.ok(
			Number.isInteger(leader) && Number.isInteger(child) && leader > 0 && child > 0,
			`the command did not write both pids: "${leader} ${child}"`,
		);
		stop.abort();
		await rejection(() => command, CancelledError, "Cancelled");
		// A kill probe is what the stop itself uses: nothing with either id may answer it afterwards.
		await assertGone(leader, "the command itself");
		await assertGone(child, "the background child of the command");
	});

	it("resolves with the outcome of a command that ended while something it started still held its pipes", async () => {
		const dir = await workspace();
		// The detached grandchild inherits the pipes and outlives the command, so they stay open after the exit.
		const leaver =
			"const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit', detached: true }).unref(); console.log('done');";
		const started = Date.now();
		const result = await runCommand(dir, "node", ["-e", leaver], { timeoutMs: 400 });
		assert.deepEqual(result, { exitCode: 0, stdout: "done\n", stderr: "" });
		assert.ok(Date.now() - started < 2500, "resolved when the timeout passed, not when the grandchild ended");
	});

	it("returns no output with discard and the last n bytes of each stream with a tail", async () => {
		const dir = await workspace();
		const print = [
			"-e",
			"process.stdout.write('abcdefghijklmnopqrstuvwxyz'); process.stderr.write('0123456789'); process.exit(2)",
		];
		assert.deepEqual(await runCommand(dir, "node", print, { output: "discard" }), { exitCode: 2, stdout: "", stderr: "" });
		assert.deepEqual(await runCommand(dir, "node", print, { output: { tail: 5 } }), {
			exitCode: 2,
			stdout: "vwxyz",
			stderr: "56789",
		});
		assert.deepEqual(await runCommand(dir, "node", print, { output: { tail: 1000 } }), {
			exitCode: 2,
			stdout: "abcdefghijklmnopqrstuvwxyz",
			stderr: "0123456789",
		});
	});

	it("keeps 16 MiB of output and rejects a byte more, counting both streams", async () => {
		const dir = await workspace();
		const atLimit = await runCommand(dir, "node", ["-e", FLOOD, "16"]);
		assert.equal(atLimit.stdout.length, 16 * MIB);
		assert.equal(atLimit.exitCode, 0);
		const error = await rejection(() => runCommand(dir, "node", ["-e", FLOOD, "17"]), WorldError, "WorldError");
		assert.match(error.message, /more than 16 MiB/);
		assert.match(error.message, /"discard"/);
		await rejection(() => runCommand(dir, "node", ["-e", FLOOD_BOTH]), WorldError, "WorldError");
	});

	it("keeps a command that prints past the cap running when its output is discarded or tailed", async () => {
		const dir = await workspace();
		assert.deepEqual(await runCommand(dir, "node", ["-e", FLOOD, "17"], { output: "discard" }), {
			exitCode: 0,
			stdout: "",
			stderr: "",
		});
		assert.deepEqual(await runCommand(dir, "node", ["-e", FLOOD, "17"], { output: { tail: 4 } }), {
			exitCode: 0,
			stdout: "xxxx",
			stderr: "",
		});
		assert.deepEqual(await runCommand(dir, "node", ["-e", FLOOD, "17", "err"], { output: { tail: 4 } }), {
			exitCode: 0,
			stdout: "",
			stderr: "xxxx",
		});
	});

	it("rejects options it cannot honor before anything is started", async () => {
		const dir = await workspace();
		const options: unknown[] = [
			{ timeoutMs: 0 },
			{ timeoutMs: -1 },
			{ timeoutMs: Number.POSITIVE_INFINITY },
			{ timeoutMs: "1000" },
			{ output: "some" },
			{ output: { tail: -1 } },
			{ output: { tail: 1.5 } },
			{ output: { tail: 16 * MIB + 1 } },
			{ output: {} },
		];
		for (const opts of options) {
			const error = await rejection(
				() => runCommand(dir, "node", ["-e", "0"], opts as RunCommandOptions),
				WorldError,
				"WorldError",
			);
			assert.match(error.message, /must be/);
		}
		await rejection(() => runCommand(dir, "", []), WorldError, "WorldError");
		await rejection(() => runCommand(dir, "node", ["ok", 5 as unknown as string]), WorldError, "WorldError");
	});
});

describe("the commands of a run", () => {
	/** The grace periods of `endLeftoverCommands` in a test: the ladder from SIGTERM to SIGKILL in milliseconds instead of seconds. */
	const GRACE = { killGraceMs: TEST_KILL_GRACE_MS, killFallbackMs: TEST_KILL_FALLBACK_MS };

	/** Lets every gated command of `dir` end, so that nothing stays behind whatever a test found. */
	async function releaseAll(dir: string, count: number): Promise<void> {
		await Promise.all(Array.from({ length: count }, (_, at) => writeFile(join(dir, `cmd-${at}.go`), "").catch(() => undefined)));
	}

	/** A script of the workspace that writes its pid to `<file>.pid` and ends once `<file>` is there, at the latest after a while. */
	const WAIT_SCRIPT = [
		"const fs = require('node:fs');",
		"const file = process.argv[2];",
		"fs.writeFileSync(file + '.pid', String(process.pid));",
		"const deadline = Date.now() + 30000;",
		"const tick = () => {",
		"\tif (fs.existsSync(file) || Date.now() > deadline) process.exit(0);",
		"\tsetTimeout(tick, 10);",
		"};",
		"tick();",
	].join("\n");

	it("records a command of a run while it runs, with its pid, its command line, and when it started, and takes the entry away when the command ends", async () => {
		const dir = await workspace();
		const runDir = await workspace();
		await write(dir, "wait.js", WAIT_SCRIPT);
		const file = join(dir, "go");
		const command = runCommand(dir, "node", ["wait.js", file], undefined, undefined, undefined, runDir);
		try {
			await waitFor(`${file}.pid`);
			await until("the command is on record", async () => (await recorded(runDir)).length === 1);
			const [entry, ...more] = await recorded(runDir);
			assert.deepEqual(more, []);
			assert.deepEqual([entry.command, entry.pid], [`node wait.js ${file}`, Number(await readFile(`${file}.pid`, "utf8"))]);
			assert.ok(Math.abs(Date.parse(entry.startedAt) - Date.now()) < 60_000, "the start time is that of the command");
			assert.equal(isAlive(entry.pid), true);

			await writeFile(file, "");
			assert.deepEqual(await command, { exitCode: 0, stdout: "", stderr: "" });
			// The entry is taken away as the command ends, without holding its caller for the write.
			await until("the entry is taken away", async () => (await recorded(runDir)).length === 0);
			await assert.rejects(stat(join(runDir, "commands.json")), "nothing is on record for a command that ended");
		} finally {
			await writeFile(file, "").catch(() => undefined);
			await command.catch(() => undefined);
		}
	});

	it("cuts a long command line short in the record", async () => {
		const dir = await workspace();
		const runDir = await workspace();
		const file = join(dir, "command");
		const command = runCommand(dir, "node", ["-e", GATED, file, join(dir, "log")], undefined, undefined, undefined, runDir);
		try {
			await waitFor(file);
			await until("the command is on record", async () => (await recorded(runDir)).length === 1);
			const [entry] = await recorded(runDir);
			assert.ok(entry.command.startsWith("node -e const fs = require"));
			assert.ok(entry.command.length <= 200, `the record holds ${entry.command.length} characters`);
		} finally {
			await writeFile(`${file}.go`, "").catch(() => undefined);
			await command.catch(() => undefined);
		}
	});

	it("records nothing for a command that is not given a run directory, nor for one whose run was stopped before it started", async () => {
		const dir = await workspace();
		const runDir = await workspace();
		const file = join(dir, "command");
		const command = runCommand(dir, "node", ["-e", GATED, file, join(dir, "log")]);
		try {
			await waitFor(file);
			await assert.rejects(stat(join(dir, "commands.json")));
			await assert.rejects(stat(join(runDir, "commands.json")));
		} finally {
			await writeFile(`${file}.go`, "").catch(() => undefined);
			await command.catch(() => undefined);
		}

		const stopped = new AbortController();
		stopped.abort();
		const error = await rejection(
			() => runCommand(dir, "node", ["-e", "process.exit(0)"], undefined, stopped.signal, undefined, runDir),
			CancelledError,
			"Cancelled",
		);
		assert.match(error.message, /was not started/);
		await assert.rejects(stat(join(runDir, "commands.json")));
	});

	it("answers with nothing when a run keeps no record of commands, and refuses a record that is not one", async () => {
		const runDir = await workspace();
		assert.deepEqual(await endLeftoverCommands(runDir), []);
		await assert.rejects(stat(join(runDir, "commands.json")), "nothing is written where nothing was recorded");

		await writeFile(join(runDir, "commands.json"), "not a list of commands");
		const error = await rejection(() => endLeftoverCommands(runDir), WorldError, "WorldError");
		assert.match(error.message, /commands\.json/);
	});

	it("ends a command a lost host left running and reports it; a command that ended already is dropped and not reported", {
		skip: POSIX_ONLY,
	}, async () => {
		const dir = await workspace();
		const runDir = await workspace();
		const file = join(dir, "command");
		// The command goes on long after any host that could time it out.
		const command = runCommand(
			dir,
			"node",
			["-e", GATED, file, join(dir, "log")],
			{ timeoutMs: 60_000 },
			undefined,
			undefined,
			runDir,
		);
		await waitFor(file);
		await until("the command is on record", async () => (await recorded(runDir)).length === 1);
		const [entry] = await recorded(runDir);
		assert.ok(entry !== undefined, "the command is on record");
		// One that ended long ago is on record still, as a host that died between two writes leaves it.
		const old = { pid: 2 ** 22 + 12345, command: "an old command", startedAt: "2020-01-01T00:00:00.000Z" };
		await writeFile(join(runDir, "commands.json"), JSON.stringify([old, entry]));
		try {
			// The command was started here, so its start time is known without asking the host for its process list.
			setProcessStartTimes(new Map([[entry.pid, Date.parse(entry.startedAt)]]));
			const ended = await endLeftoverCommands(runDir, GRACE);

			assert.deepEqual(ended, [entry], "the one that still ran was ended, and only it is reported");
			await assertGone(entry.pid, "the command of the lost host");
			assert.equal(groupIsAlive(entry.pid), false);
			assert.deepEqual(await recorded(runDir), []);
		} finally {
			setProcessStartTimes(undefined);
			endGroup(entry.pid);
			await writeFile(`${file}.go`, "").catch(() => undefined);
			await command.catch(() => undefined);
		}
	});

	it("does not signal a process that was given the id of a recorded command since, and drops the entry", {
		skip: POSIX_ONLY,
	}, async () => {
		const dir = await workspace();
		const runDir = await workspace();
		// A process of the user's that has the id a command of the run had: it started at another time.
		const file = join(dir, "other");
		const other = spawn(process.execPath, ["-e", GATED, file, join(dir, "log")], { detached: true, stdio: "ignore" });
		const pid = other.pid;
		if (pid === undefined) return assert.fail("the other process was not started");
		other.unref();
		try {
			await waitFor(file);
			const reused = { pid, command: "node", startedAt: new Date(Date.now() - 3_600_000).toISOString() };
			await writeFile(join(runDir, "commands.json"), JSON.stringify([reused]));

			// This process started just now, not an hour ago as the record says: it took the id over.
			setProcessStartTimes(new Map([[pid, Date.now()]]));
			assert.deepEqual(await endLeftoverCommands(runDir, GRACE), []);

			assert.ok(isAlive(pid), "a process that is not the recorded command was ended");
			assert.deepEqual(await recorded(runDir), [], "the entry of the command that is gone is dropped");
		} finally {
			setProcessStartTimes(undefined);
			endGroup(pid);
		}
	});

	it("ends what a stopped command left in its process group when the host exited before the escalation to SIGKILL, as pi does on shutdown", {
		skip: POSIX_ONLY,
	}, async () => {
		const dir = await workspace();
		const runDir = await workspace();
		const host = spawn(process.execPath, ["--input-type=module", "-e", HOST_THAT_EXITS, dir, runDir], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		host.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
		host.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
		const [code] = (await new Promise<[number | null]>((resolve) => host.on("exit", (status) => resolve([status])))) ?? [null];
		assert.equal(code, 0, output);

		const [entry, ...more] = await recorded(runDir);
		assert.ok(entry !== undefined, "the command that was going on when the host was lost is on record");
		assert.deepEqual(more, []);
		// The command itself honored SIGTERM and is over; what it started ignored it and is still in the group it led.
		assert.equal(isAlive(entry.pid), false);
		assert.equal(groupIsAlive(entry.pid), true);
		try {
			assert.deepEqual(await endLeftoverCommands(runDir, GRACE), [entry]);
			assert.equal(groupIsAlive(entry.pid), false);
			assert.deepEqual(await recorded(runDir), []);
		} finally {
			endGroup(entry.pid);
		}
	});

	it("keeps a stopped command on record while anything it started is left, and takes the entry away once nothing of it is", {
		skip: POSIX_ONLY,
	}, async () => {
		const dir = await workspace();
		const runDir = await workspace();
		const file = join(dir, "stubborn");
		const stop = new AbortController();
		// Long enough that the child that ignores SIGTERM is certainly still there when the command's promise has settled.
		const command = runCommand(
			dir,
			"node",
			["-e", SPAWNER, STUBBORN_WRITER, file],
			undefined,
			stop.signal,
			{ killGraceMs: 1500, killFallbackMs: 500 },
			runDir,
		);
		await waitFor(`${file}.pid`);
		await until("the command is on record", async () => (await recorded(runDir)).length === 1);
		stop.abort();
		const error = await rejection(() => command, CancelledError, "Cancelled");
		assert.match(error.message, /its run was stopped/);

		// The entry stays as long as the child does: a host that exits now leaves the child on record.
		const child = Number(await readFile(`${file}.pid`, "utf8"));
		assert.ok(isAlive(child), "the child that ignored SIGTERM is still there");
		assert.equal((await recorded(runDir)).length, 1, "and the entry of the command with it");

		await assertGone(child, "the child of the command", 8000);
		await until("the entry goes with the last of the command", async () => (await recorded(runDir)).length === 0);
	});

	it(`runs at most ${MAX_CONCURRENT_COMMANDS} commands of the session at once, and the others wait their turn in the order they were asked`, {
		timeout: 60_000,
	}, async () => {
		const dir = await workspace();
		const log = join(dir, "order.log");
		const total = MAX_CONCURRENT_COMMANDS + 4;
		const commands = Array.from({ length: total }, (_, at) =>
			runCommand(dir, "node", ["-e", GATED, join(dir, `cmd-${at}`), log]),
		);
		const sorted = (count: number): number[] => Array.from({ length: count }, (_, at) => at);
		try {
			await until("the first commands started", () => replay(log).started.length === MAX_CONCURRENT_COMMANDS);
			await sleep(150);
			// No command more starts while the first ones run.
			let seen = replay(log);
			assert.deepEqual(
				[...seen.started].sort((left, right) => left - right),
				sorted(MAX_CONCURRENT_COMMANDS),
			);
			assert.deepEqual(seen.ended, []);

			// One ends: of those that wait, the one that asked first starts, and no other.
			await writeFile(join(dir, "cmd-3.go"), "");
			await until("the next command started", () => replay(log).started.length === MAX_CONCURRENT_COMMANDS + 1);
			await sleep(100);
			seen = replay(log);
			assert.equal(seen.started.length, MAX_CONCURRENT_COMMANDS + 1);
			assert.equal(seen.started.at(-1), MAX_CONCURRENT_COMMANDS);
			assert.equal(seen.peak, MAX_CONCURRENT_COMMANDS);

			await writeFile(join(dir, "cmd-7.go"), "");
			await until("the command after it started", () => replay(log).started.length === MAX_CONCURRENT_COMMANDS + 2);
			assert.equal(replay(log).started.at(-1), MAX_CONCURRENT_COMMANDS + 1);

			await releaseAll(dir, total);
			const results = await Promise.all(commands);
			assert.ok(results.every((result) => result.exitCode === 0));
			seen = replay(log);
			assert.equal(seen.peak, MAX_CONCURRENT_COMMANDS, "never a command more than the limit at once");
			assert.deepEqual(seen.started.slice(MAX_CONCURRENT_COMMANDS, MAX_CONCURRENT_COMMANDS + 2), [
				MAX_CONCURRENT_COMMANDS,
				MAX_CONCURRENT_COMMANDS + 1,
			]);
			assert.deepEqual(
				[...seen.started].sort((left, right) => left - right),
				sorted(total),
			);
			assert.deepEqual(seen.ended.length, total);
		} finally {
			await releaseAll(dir, total);
			await Promise.allSettled(commands);
		}
	});

	it("starts nothing for a command that waited its turn and whose run was stopped meanwhile, and the turn it gave up is not lost", async () => {
		const dir = await workspace();
		const log = join(dir, "log");
		const first = Array.from({ length: MAX_CONCURRENT_COMMANDS }, (_, at) =>
			runCommand(dir, "node", ["-e", GATED, join(dir, `cmd-${at}`), log]),
		);
		const stop = new AbortController();
		const waiting = runCommand(dir, "node", ["-e", GATED, join(dir, "cmd-late"), log], undefined, stop.signal);
		try {
			await until("every turn is taken", () => replay(log).started.length === MAX_CONCURRENT_COMMANDS);
			stop.abort();
			const error = await rejection(() => waiting, CancelledError, "Cancelled");
			assert.match(error.message, /was not started/);
			await sleep(100);
			assert.doesNotMatch(readTextOf(log), /cmd-late/, "the command was started for nobody");

			await releaseAll(dir, MAX_CONCURRENT_COMMANDS);
			await Promise.all(first);
			// Every turn is back: as many commands as the limit run at once again.
			const again = Array.from({ length: MAX_CONCURRENT_COMMANDS }, (_, at) =>
				runCommand(dir, "node", ["-e", GATED, join(dir, `cmd-${at}`), log], { timeoutMs: 10_000 }),
			);
			try {
				await until("every turn is taken again", () => replay(log).started.length === 2 * MAX_CONCURRENT_COMMANDS);
				assert.equal(replay(log).peak, MAX_CONCURRENT_COMMANDS);
			} finally {
				await releaseAll(dir, MAX_CONCURRENT_COMMANDS);
				await Promise.allSettled(again);
			}
		} finally {
			await releaseAll(dir, MAX_CONCURRENT_COMMANDS);
			await Promise.allSettled([...first, waiting]);
		}
	});
});
