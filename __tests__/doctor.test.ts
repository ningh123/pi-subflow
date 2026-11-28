import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { compileScript } from "../compiler/index.ts";
import type { CompiledScript } from "../compiler/types.ts";
import { type DoctorDependencies, type DoctorLine, formatDoctorLine, runDoctor } from "../doctor.ts";
import { startSandbox } from "../runtime/sandbox.ts";
import { projectDir, projectKey, runJsonPath, runsDir } from "../store/paths.ts";

/** The environment variable pi reads its agent directory from. */
const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

/** The variable that turns the RPC confirmations off. */
const AUTO_APPROVE_VARIABLE = "PI_SUBFLOW_AUTO_APPROVE";

/** The frontmatter of a definition that can be used. */
const DEFINITION = "version: 1\nname: reviewer\ndescription: Reviews a diff for defects";

/** What the doctor says to do about each failure and each warning that has a fix. */
const PI_FIX =
	"Run that command with --version in a terminal, since a subagent is started with exactly that command; reinstall pi (@earendil-works/pi-coding-agent) when it prints no version.";
const PI_OLD_FIX =
	"Update pi (@earendil-works/pi-coding-agent) to 1.6.0 or later, the version pi-subflow is built for, and reload the session.";
const SANDBOX_FIX =
	"Reinstall the package with its dependencies (npm install) and reload: the QuickJS engine of @earendil-works/pi-codemode did not start, and no workflow runs without it.";
const COMPILER_FIX =
	"Reinstall the package with its dependencies (npm install) and reload, so that typescript and facade.d.ts are whole again.";
const GIT_FIX = "Install git, or put it on the PATH; worktree subagents and the git calls of a script need it.";
const STORAGE_FIX = 'Make the directory writable, or set "storageDir" in the "subflow" settings to a directory you can write to.';
const SETTINGS_FIX = 'Correct it in the "subflow" settings of pi, or remove the key: the default is used until then.';
const REPOSITORY_FIX = "Run git init there, or work without worktree subagents and the git calls of a script.";
const DEFINITION_FIX = "Fix the file by hand: a definition has a version of 1, a name equal to its file name, and a description.";
const DAMAGED_RUN_FIX = "Delete the directory by hand: no command can use what it holds, and nothing deletes it for you.";

/** Small stand-ins for a command, each started with the Node that runs the tests. */
const SCRIPTS = {
	version: 'process.stdout.write("1.6.0\\n");',
	git: 'process.stdout.write("git version 2.50.1 (Apple Git-155)\\n");',
	fails: 'process.stderr.write("boom: no provider\\n");\nprocess.exit(1);',
	silent: "",
	hangs: "setInterval(() => {}, 1000);",
	old: 'process.stdout.write("1.5.2\\n");',
	prefixed: 'process.stdout.write("pi version 1.7.0\\n");',
	wordly: 'process.stdout.write("hello there\\n");',
} as const;

const directories: string[] = [];
const savedAgentDir = process.env[AGENT_DIR_VARIABLE];
const savedAutoApprove = process.env[AUTO_APPROVE_VARIABLE];
let bin = "";

before(async () => {
	bin = await temporary();
	for (const [name, source] of Object.entries(SCRIPTS)) {
		await writeFile(join(bin, `${name}.mjs`), source, "utf8");
	}
});

after(async () => {
	restoreAgentDir();
	restoreAutoApprove();
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Puts the approval variable back to what it was before a test changed it. */
function restoreAutoApprove(): void {
	if (savedAutoApprove === undefined) delete process.env[AUTO_APPROVE_VARIABLE];
	else process.env[AUTO_APPROVE_VARIABLE] = savedAutoApprove;
}

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-doctor-"));
	directories.push(dir);
	return dir;
}

/** Points pi's agent directory at an empty temporary directory, so no definition of the user is read. */
async function withAgentDir(): Promise<string> {
	const agentDir = join(await temporary(), "agent");
	process.env[AGENT_DIR_VARIABLE] = agentDir;
	return agentDir;
}

function restoreAgentDir(): void {
	if (savedAgentDir === undefined) delete process.env[AGENT_DIR_VARIABLE];
	else process.env[AGENT_DIR_VARIABLE] = savedAgentDir;
}

/** A temporary directory that is an empty git repository. */
async function repository(): Promise<string> {
	const dir = await temporary();
	const init = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
	assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
	return dir;
}

/** The command that starts one of the stand-in scripts. */
function script(name: keyof typeof SCRIPTS): string[] {
	return [process.execPath, join(bin, `${name}.mjs`)];
}

/** Writes a definition file, creating the directories on the way. */
async function definition(path: string, frontmatter: string): Promise<string> {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, `---\n${frontmatter}\n---\n\nYou review diffs.\n`, "utf8");
	return path;
}

/** What the doctor needs for a session where everything is in place: a git repository, no agent definitions, a storage directory that does not exist yet. */
async function depsOf(extra: Partial<DoctorDependencies> = {}): Promise<DoctorDependencies & { agentDir: string }> {
	const agentDir = await withAgentDir();
	const cwd = await repository();
	return {
		piCommand: script("version"),
		sandbox: async () => undefined,
		gitCommand: script("git"),
		cwd,
		trusted: true,
		storageDir: join(agentDir, "subflow"),
		rawSettings: { maxConcurrentSubagentsPerRun: 4 },
		commandTimeoutMs: 10_000,
		agentDir,
		...extra,
	};
}

/** The lines of the doctor about a check. */
function lineOf(lines: readonly DoctorLine[], name: string): DoctorLine[] {
	return lines.filter((line) => line.name === name);
}

/** The `n`th line of the doctor about a check; the assertion says when there is none. */
function nth(lines: readonly DoctorLine[], name: string, index = 0): DoctorLine {
	const line = lineOf(lines, name)[index];
	assert.ok(line !== undefined, `the doctor printed no line ${index} about ${name}`);
	return line;
}

/** The line of the doctor about one run directory, named by the path its message starts with. */
function lineAbout(lines: readonly DoctorLine[], path: string): DoctorLine {
	const line = lines.find((item) => item.name === "stored runs" && item.message.startsWith(`${path} `));
	assert.ok(line !== undefined, `the doctor printed no line about ${path}`);
	return line;
}

/** The runs directory of the project the doctor looks at. */
function runsDirectoryOf(deps: DoctorDependencies): string {
	return runsDir(projectDir(deps.storageDir, projectKey(deps.cwd)));
}

/** A record with every field a record must have, as a driver leaves one behind. */
function storedRecord(id: string): Record<string, unknown> {
	return {
		version: 1,
		id,
		name: "Review the checkout",
		status: "completed",
		createdAt: "2026-11-21T12:00:00.000Z",
		startedAt: "2026-11-21T12:00:00.000Z",
		endedAt: "2026-11-21T12:05:00.000Z",
		cwd: "/work/proj",
		sessionId: "session-1",
		ownerPid: 1,
		scriptPath: "/work/proj/review.workflow.ts",
		originalPath: "/runs/wf-kept000000001/original.ts",
		effectivePath: "/runs/wf-kept000000001/effective.ts",
		scriptHash: "aa".repeat(32),
		source: { kind: "script" },
		options: { maxConcurrency: 8 },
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
	};
}

describe("runDoctor", () => {
	it("passes every check when everything is in place, with one line each and in order", async () => {
		delete process.env[AUTO_APPROVE_VARIABLE];
		const deps = await depsOf();
		await definition(join(deps.cwd, ".pi", "agents", "implementer.md"), DEFINITION.replaceAll("reviewer", "implementer"));
		await definition(join(deps.cwd, ".pi", "agents", "judge.md"), DEFINITION.replaceAll("reviewer", "judge"));

		const lines = await runDoctor(deps);

		assert.deepEqual(lines, [
			{ level: "ok", name: "pi child", message: "1.6.0" },
			{ level: "ok", name: "sandbox", message: "ok" },
			{ level: "ok", name: "compiler", message: "ok" },
			{ level: "ok", name: "git", message: "2.50.1 (Apple Git-155)" },
			{ level: "ok", name: "storage", message: deps.storageDir },
			{ level: "ok", name: "stored runs", message: "none stored" },
			{ level: "ok", name: "settings", message: "ok" },
			{ level: "ok", name: "agent definitions", message: "2 defined" },
		]);
		assert.deepEqual(lines.map(formatDoctorLine), [
			"✓ pi child 1.6.0",
			"✓ sandbox ok",
			"✓ compiler ok",
			"✓ git 2.50.1 (Apple Git-155)",
			`✓ storage ${deps.storageDir}`,
			"✓ stored runs none stored",
			"✓ settings ok",
			"✓ agent definitions 2 defined",
		]);
	});

	it("creates the storage directory, writes in it, and leaves nothing behind", async () => {
		const deps = await depsOf();

		assert.deepEqual(await readdir(deps.storageDir).catch(() => undefined), undefined);

		const lines = await runDoctor(deps);

		assert.deepEqual(lineOf(lines, "storage"), [{ level: "ok", name: "storage", message: deps.storageDir }]);
		assert.deepEqual(await readdir(deps.storageDir), []);
	});

	it("fails the pi child with the reason when its command cannot start, fails, prints nothing, or never ends", async () => {
		delete process.env[AUTO_APPROVE_VARIABLE];
		const cases: Array<[string[], RegExp, number | undefined]> = [
			[[join(bin, "no-such-pi-xyz")], /^cannot run ".*no-such-pi-xyz": spawn .* ENOENT$/, undefined],
			[script("fails"), /^exited with code 1: boom: no provider$/, undefined],
			[script("silent"), /^printed nothing$/, undefined],
			[script("hangs"), /^".*" timed out after 300 ms$/, 300],
			[[], /^names no command to start$/, undefined],
		];
		for (const [piCommand, reason, commandTimeoutMs] of cases) {
			const deps = await depsOf({ piCommand, commandTimeoutMs });

			const lines = await runDoctor(deps);

			const [line] = lineOf(lines, "pi child");
			assert.equal(line?.level, "fail", JSON.stringify(piCommand));
			assert.match(line?.message ?? "", reason);
			assert.equal(line?.fix, PI_FIX);
			// A failed check ends the doctor for nobody: what comes after is still checked.
			assert.deepEqual(
				lines.map((item) => [item.level, item.name]),
				[
					["fail", "pi child"],
					["ok", "sandbox"],
					["ok", "compiler"],
					["ok", "git"],
					["ok", "storage"],
					["ok", "stored runs"],
					["ok", "settings"],
					["ok", "agent definitions"],
				],
				JSON.stringify(piCommand),
			);
		}
	});

	it("takes what the pi child prints on its first line, from stderr when stdout says nothing", async () => {
		const stderr = join(bin, "stderr.mjs");
		await writeFile(stderr, 'process.stdout.write("\\n");\nprocess.stderr.write("  1.7.0-beta  \\nmore\\n");\n', "utf8");

		const lines = await runDoctor(await depsOf({ piCommand: [process.execPath, stderr] }));

		assert.deepEqual(lineOf(lines, "pi child"), [{ level: "ok", name: "pi child", message: "1.7.0-beta" }]);
	});

	it("reports the version of the pi child, and fails it below the version the package is built for, or when it prints none", async () => {
		const cases: Array<[string[], DoctorLine]> = [
			[
				script("old"),
				{
					level: "fail",
					name: "pi child",
					message: "1.5.2 is below 1.6.0, the version pi-subflow is built for",
					fix: PI_OLD_FIX,
				},
			],
			// Whatever leads the number: the version is what is read, and what the line says.
			[script("prefixed"), { level: "ok", name: "pi child", message: "1.7.0" }],
			[script("wordly"), { level: "fail", name: "pi child", message: 'printed no version: "hello there"', fix: PI_FIX }],
		];
		for (const [piCommand, expected] of cases) {
			const lines = await runDoctor(await depsOf({ piCommand }));
			assert.deepEqual(lineOf(lines, "pi child"), [expected], JSON.stringify(piCommand));
			// A failed check ends the doctor for nobody.
			assert.equal(nth(lines, "git").level, "ok", JSON.stringify(piCommand));
		}
		const old = await runDoctor(await depsOf({ piCommand: script("old") }));
		assert.equal(
			formatDoctorLine(nth(old, "pi child")),
			`✗ pi child: 1.5.2 is below 1.6.0, the version pi-subflow is built for → ${PI_OLD_FIX}`,
		);
	});

	it("fails the sandbox with the reason the caller's function rejects with, and takes its message otherwise", async () => {
		const broken = await runDoctor(
			await depsOf({
				sandbox: async () => {
					throw new Error("QuickJS engine did not load");
				},
			}),
		);
		assert.deepEqual(lineOf(broken, "sandbox"), [
			{ level: "fail", name: "sandbox", message: "QuickJS engine did not load", fix: SANDBOX_FIX },
		]);

		const talking = await runDoctor(await depsOf({ sandbox: async () => "QuickJS 2025-04-26, 256 MiB" }));
		assert.deepEqual(lineOf(talking, "sandbox"), [{ level: "ok", name: "sandbox", message: "QuickJS 2025-04-26, 256 MiB" }]);

		const blank = await runDoctor(await depsOf({ sandbox: async () => "" }));
		assert.deepEqual(lineOf(blank, "sandbox"), [{ level: "ok", name: "sandbox", message: "ok" }]);
	});

	it("fails the sandbox check when its probe never reports, as a command that never ends fails, and goes on", async () => {
		const lines = await runDoctor(await depsOf({ sandbox: () => new Promise(() => {}), commandTimeoutMs: 200 }));

		assert.deepEqual(lineOf(lines, "sandbox"), [
			{ level: "fail", name: "sandbox", message: "the sandbox probe did not answer within 200 ms", fix: SANDBOX_FIX },
		]);
		assert.equal(nth(lines, "compiler").level, "ok", "a probe that hangs holds the doctor no longer than a command does");

		// A probe that answers after the doctor gave up adds nothing.
		const late = await runDoctor(
			await depsOf({ sandbox: () => new Promise((resolve) => setTimeout(() => resolve("late"), 150)), commandTimeoutMs: 50 }),
		);
		assert.deepEqual(lineOf(late, "sandbox"), [
			{ level: "fail", name: "sandbox", message: "the sandbox probe did not answer within 50 ms", fix: SANDBOX_FIX },
		]);
	});

	it("passes the sandbox check with the real sandbox of the package", async () => {
		// What a caller passes: a trivial script that needs no host, checked for its answer.
		const nothing = (): void => undefined;
		const probe = async (): Promise<string | undefined> => {
			const session = startSandbox({ js: "return 6 * 7;", onCall: nothing, onIdle: nothing, onVmEvent: nothing });
			try {
				const result = await session.result;
				if (!result.ok) throw new Error(`the sandbox failed: ${result.error.message}`);
				if (result.value !== 42) throw new Error("the sandbox computed something else than 42");
			} finally {
				await session.close();
			}
			return undefined;
		};

		const lines = await runDoctor(await depsOf({ sandbox: probe }));

		assert.deepEqual(lineOf(lines, "sandbox"), [{ level: "ok", name: "sandbox", message: "ok" }]);
	});

	it("compiles a probe script of one phase and one ask, and fails when the compiler does not", async () => {
		const sources: string[] = [];
		const seen = await runDoctor(
			await depsOf({
				compile: async (source) => {
					sources.push(source.text);
					return { ok: true as const, script: await compiledProbe() };
				},
			}),
		);
		assert.deepEqual(lineOf(seen, "compiler"), [{ level: "ok", name: "compiler", message: "ok" }]);
		assert.equal(
			sources[0],
			[
				'phase("Doctor")',
				'const probe = agent("probe", "You answer with one word.");',
				'const answer = await probe.ask("Say yes.");',
				"return answer;",
			].join("\n"),
		);

		const diagnostics = await runDoctor(
			await depsOf({
				compile: async () => ({
					ok: false as const,
					diagnostics: [{ line: 2, column: 7, code: "TS2322", message: "Type 'string' is not assignable to type 'never'." }],
				}),
			}),
		);
		assert.deepEqual(lineOf(diagnostics, "compiler"), [
			{
				level: "fail",
				name: "compiler",
				message: "the probe script did not compile: 2:7 TS2322 Type 'string' is not assignable to type 'never'.",
				fix: COMPILER_FIX,
			},
		]);

		const thrown = await runDoctor(
			await depsOf({
				compile: async () => {
					throw new Error("Cannot read facade.d.ts");
				},
			}),
		);
		assert.deepEqual(lineOf(thrown, "compiler"), [
			{ level: "fail", name: "compiler", message: "Cannot read facade.d.ts", fix: COMPILER_FIX },
		]);

		const elsewhere = await runDoctor(
			await depsOf({
				compile: async () => ({ ok: true as const, script: { ...(await compiledProbe()), phases: [] } }),
			}),
		);
		assert.deepEqual(lineOf(elsewhere, "compiler"), [
			{
				level: "fail",
				name: "compiler",
				message: "the probe script compiled into something else than one phase and one ask",
				fix: COMPILER_FIX,
			},
		]);
		const notJavaScript = await runDoctor(
			await depsOf({
				compile: async () => ({ ok: true as const, script: { ...(await compiledProbe()), js: "this is not (" } }),
			}),
		);
		assert.equal(nth(notJavaScript, "compiler").level, "fail");
		assert.equal(nth(notJavaScript, "compiler").fix, COMPILER_FIX);
	});

	it("warns, with what to do, when the workspace is no git repository", async () => {
		const plain = await temporary();
		const deps = await depsOf({ cwd: plain });

		const lines = await runDoctor(deps);

		assert.deepEqual(lineOf(lines, "git"), [
			{ level: "ok", name: "git", message: "2.50.1 (Apple Git-155)" },
			{ level: "warning", name: "git", message: `${plain} is not a git repository`, fix: REPOSITORY_FIX },
		]);
		assert.equal(formatDoctorLine(nth(lines, "git", 1)), `! ${plain} is not a git repository → ${REPOSITORY_FIX}`);

		const inside = await runDoctor(await depsOf());
		assert.deepEqual(lineOf(inside, "git"), [{ level: "ok", name: "git", message: "2.50.1 (Apple Git-155)" }]);
	});

	it("fails git with the reason when its command cannot run", async () => {
		const missing = join(bin, "no-such-git-xyz");

		const lines = await runDoctor(await depsOf({ gitCommand: [missing] }));

		assert.deepEqual(lineOf(lines, "git"), [
			{ level: "fail", name: "git", message: `cannot run "${missing}": spawn ${missing} ENOENT`, fix: GIT_FIX },
		]);
		assert.equal(formatDoctorLine(nth(lines, "git")), `✗ git: cannot run "${missing}": spawn ${missing} ENOENT → ${GIT_FIX}`);
	});

	it("fails the storage check when the directory cannot be made or written, with what to do", async () => {
		const blocked = join(await temporary(), "file");
		await writeFile(blocked, "not a directory", "utf8");

		const lines = await runDoctor(await depsOf({ storageDir: join(blocked, "runs") }));

		const line = nth(lines, "storage");
		assert.equal(line.level, "fail");
		assert.match(line.message, /^cannot create .*: (EEXIST|ENOTDIR).*$/);
		assert.equal(line.fix, STORAGE_FIX);
	});

	it("warns once per run directory without a usable record, with its path, its reason, and what to do", async () => {
		const deps = await depsOf();
		const runs = runsDirectoryOf(deps);
		const torn = join(runs, "wf-torn000000001");
		await mkdir(torn, { recursive: true });
		await writeFile(runJsonPath(torn), '{"version":1,"id":"wf-torn000000001"', "utf8");
		const empty = join(runs, "wf-empty00000001");
		await mkdir(empty, { recursive: true });

		const lines = await runDoctor(deps);

		const tornLine = lineAbout(lines, torn);
		assert.equal(tornLine.level, "warning");
		assert.ok(tornLine.message.startsWith(`${torn} cannot be used: its run.json holds no JSON: `), tornLine.message);
		assert.equal(tornLine.fix, DAMAGED_RUN_FIX);
		assert.equal(formatDoctorLine(tornLine), `! ${tornLine.message} → ${DAMAGED_RUN_FIX}`);
		const emptyLine = lineAbout(lines, empty);
		assert.equal(emptyLine.level, "warning");
		assert.equal(emptyLine.message, `${empty} cannot be used: it holds no run.json.`);
		assert.equal(emptyLine.fix, DAMAGED_RUN_FIX);
		// The doctor diagnoses and deletes nothing: both directories are still there.
		assert.deepEqual((await readdir(runs)).sort(), ["wf-empty00000001", "wf-torn000000001"]);
	});

	it("counts the stored runs of the project, and says none are stored when there are none", async () => {
		const deps = await depsOf();
		const runs = runsDirectoryOf(deps);
		const kept = join(runs, "wf-kept000000001");
		await mkdir(kept, { recursive: true });
		await writeFile(runJsonPath(kept), `${JSON.stringify(storedRecord("wf-kept000000001"))}\n`, "utf8");
		// The directory a run is made in before it takes its name holds no run of its own.
		await mkdir(join(runs, ".new"), { recursive: true });

		const lines = await runDoctor(deps);

		assert.deepEqual(lineOf(lines, "stored runs"), [{ level: "ok", name: "stored runs", message: "1 stored" }]);

		const untouched = await runDoctor(await depsOf());
		assert.deepEqual(lineOf(untouched, "stored runs"), [{ level: "ok", name: "stored runs", message: "none stored" }]);
	});

	it("warns once per problem of the settings, with the line the settings write and what to do about it", async () => {
		const lines = await runDoctor(await depsOf({ rawSettings: { maxConcurrentSubagentsPerRun: 0, nope: true } }));

		const warned = '"subflow.nope" is not a known setting and is ignored.';
		assert.deepEqual(lineOf(lines, "settings"), [
			{
				level: "warning",
				name: "settings",
				message:
					'"subflow.maxConcurrentSubagentsPerRun" must be a whole number of at least 1; 0 was given, so the default 5 is used.',
				fix: SETTINGS_FIX,
			},
			{ level: "warning", name: "settings", message: warned, fix: SETTINGS_FIX },
		]);
		assert.deepEqual(lineOf(lines, "settings").map(formatDoctorLine), [
			`! "subflow.maxConcurrentSubagentsPerRun" must be a whole number of at least 1; 0 was given, so the default 5 is used. → ${SETTINGS_FIX}`,
			`! ${warned} → ${SETTINGS_FIX}`,
		]);
	});

	it("warns once per agent definition that cannot be used, with its path, its reason, and what to do", async () => {
		const deps = await depsOf();
		const project = await definition(
			join(deps.cwd, ".pi", "agents", "auditor.md"),
			DEFINITION.replace("name: reviewer", "name: judge"),
		);
		await definition(join(deps.cwd, ".pi", "agents", "implementer.md"), DEFINITION.replaceAll("reviewer", "implementer"));
		await mkdir(join(deps.agentDir, "agents"), { recursive: true });
		const broken = join(deps.agentDir, "agents", "broken.md");
		await writeFile(broken, "no frontmatter here\n", "utf8");

		const lines = await runDoctor(deps);

		assert.deepEqual(lineOf(lines, "agent definitions"), [
			{
				level: "warning",
				name: "agent definitions",
				message: `${project} cannot be used: \`name\` is "judge", but the file is named "auditor.md".`,
				fix: DEFINITION_FIX,
			},
			{
				level: "warning",
				name: "agent definitions",
				message: `${broken} cannot be used: \`version\` is missing; it must be \`1\`.`,
				fix: DEFINITION_FIX,
			},
		]);
		assert.equal(
			formatDoctorLine(nth(lines, "agent definitions")),
			`! ${project} cannot be used: \`name\` is "judge", but the file is named "auditor.md". → ${DEFINITION_FIX}`,
		);

		// A project that is not trusted has no definitions read, so nothing of it can be wrong.
		const untrusted = await runDoctor({ ...deps, trusted: false });
		assert.deepEqual(lineOf(untrusted, "agent definitions"), [
			{
				level: "warning",
				name: "agent definitions",
				message: `${broken} cannot be used: \`version\` is missing; it must be \`1\`.`,
				fix: DEFINITION_FIX,
			},
		]);
	});

	it("says that no agent is defined when none is, which is no problem", async () => {
		const lines = await runDoctor(await depsOf());

		assert.deepEqual(lineOf(lines, "agent definitions"), [{ level: "ok", name: "agent definitions", message: "none defined" }]);
	});
});

describe("the approval rule", () => {
	it("adds no line when neither the setting nor the environment asks for it", async () => {
		delete process.env[AUTO_APPROVE_VARIABLE];

		const lines = await runDoctor(await depsOf());

		assert.deepEqual(lineOf(lines, "autoApprove"), []);
	});

	it("names the setting when that alone skips the confirmation", async () => {
		delete process.env[AUTO_APPROVE_VARIABLE];

		const lines = await runDoctor(await depsOf({ rawSettings: { autoApprove: true } }));

		assert.deepEqual(lineOf(lines, "autoApprove"), [
			{
				level: "warning",
				name: "autoApprove",
				message: 'on ("subflow.autoApprove" setting): spawn and update skip the confirmation',
				fix: 'Set "subflow.autoApprove" to false to ask the user again.',
			},
		]);
	});

	it("names the variable when that alone skips the confirmation", async () => {
		process.env[AUTO_APPROVE_VARIABLE] = "1";
		try {
			const lines = await runDoctor(await depsOf());

			assert.deepEqual(lineOf(lines, "autoApprove"), [
				{
					level: "warning",
					name: "autoApprove",
					message: "on (PI_SUBFLOW_AUTO_APPROVE=1): spawn and update skip the confirmation",
					fix: "Unset PI_SUBFLOW_AUTO_APPROVE to ask the user again.",
				},
			]);
		} finally {
			restoreAutoApprove();
		}
	});

	it("names both sources when they skip the confirmation together", async () => {
		process.env[AUTO_APPROVE_VARIABLE] = "1";
		try {
			const lines = await runDoctor(await depsOf({ rawSettings: { autoApprove: true } }));

			assert.deepEqual(lineOf(lines, "autoApprove"), [
				{
					level: "warning",
					name: "autoApprove",
					message: 'on ("subflow.autoApprove" setting and PI_SUBFLOW_AUTO_APPROVE=1): spawn and update skip the confirmation',
					fix: 'Unset PI_SUBFLOW_AUTO_APPROVE to ask the user again, and set "subflow.autoApprove" to false.',
				},
			]);
		} finally {
			restoreAutoApprove();
		}
	});
});

describe("formatDoctorLine", () => {
	it("prints a check that passed with its message, one that failed with its reason and its fix, and a warning by itself", () => {
		assert.equal(formatDoctorLine({ level: "ok", name: "pi child", message: "1.6.0" }), "✓ pi child 1.6.0");
		assert.equal(
			formatDoctorLine({ level: "fail", name: "sandbox", message: "QuickJS engine did not load", fix: SANDBOX_FIX }),
			`✗ sandbox: QuickJS engine did not load → ${SANDBOX_FIX}`,
		);
		assert.equal(
			formatDoctorLine({ level: "warning", name: "settings", message: '"subflow.nope" is not a known setting and is ignored.' }),
			'! "subflow.nope" is not a known setting and is ignored.',
		);
		assert.equal(
			formatDoctorLine({ level: "warning", name: "git", message: "/w is not a git repository", fix: REPOSITORY_FIX }),
			`! /w is not a git repository → ${REPOSITORY_FIX}`,
		);
	});

	it("prints a failure that names no fix without an arrow", () => {
		assert.equal(formatDoctorLine({ level: "fail", name: "storage", message: "EACCES" }), "✗ storage: EACCES");
	});
});

/** What compiling a script produces, for a check that has to hand the doctor a compiled script. */
async function compiledProbe(): Promise<CompiledScript> {
	const result = await compileScript(
		{ text: 'phase("Probe")\nawait agent("probe", "x").ask("y");', path: "/virtual/probe.ts" },
		"run",
	);
	assert.ok(result.ok);
	return result.script;
}
