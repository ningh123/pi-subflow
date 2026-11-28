import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
	ToolCallEvent,
	ToolCallEventResult,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { DEFAULT_SETTINGS } from "../settings.ts";
import childExtension, { registerChildTools } from "../subagent/child-extension.ts";
import {
	ASK_TOOL,
	type AskRequest,
	buildInvocation,
	CHILD_CONFIG_ENV,
	CHILD_ENV,
	CONFIG_FILE,
	childExtensionPath,
	effectiveTools,
	findSessionFile,
	formatInstructions,
	PERSONA_FILE,
	PROTOCOL_TOOLS,
	piInvocation,
	RESULT_FILE,
	RESULT_TOOL,
	TOOLS_FILE,
	unwrapResult,
	writeAskFiles,
} from "../subagent/invocation.ts";

const AGENT_KEY = "n-reviewer-2d70999a";

/** How long a test waits for the extension to write a file before it fails instead of hanging. */
const FILE_TIMEOUT_MS = 2000;

/** How often the extension of a test looks for an answer: fast, so a test never waits a quarter of a second. */
const POLL_MS = 5;

const OBJECT_SCHEMA = {
	type: "object",
	properties: { verdict: { type: "string", enum: ["approve", "reject"] } },
	required: ["verdict"],
	additionalProperties: false,
};
const ARRAY_SCHEMA = { type: "array", items: { type: "string" } };

type Hook = (event: ToolCallEvent) => ToolCallEventResult | undefined;

/** A handler of `session_start` as pi calls it when a session starts. */
type Start = (event: { type: "session_start"; reason: "startup" }) => void | Promise<void>;

/** What the extension registered, which is all a test can observe of it. */
interface Registered {
	pi: ExtensionAPI;
	tools: Map<string, ToolDefinition>;
	hooks: Hook[];
	/** The handlers of `session_start`, which pi calls once every extension is loaded. */
	starts: Start[];
	/** The tools pi has, in a session that is going: what `getAllTools` answers. */
	available: string[];
}

/** The directories of a run that a test wrote the files of an ask into. */
interface Setup {
	runDir: string;
	askDir: string;
	questionsDir: string;
	answersDir: string;
	notesDir: string;
	configPath: string;
}

/** What running one of the tools gave back: its result and how often it aborted the run. */
interface Outcome {
	result: AgentToolResult<unknown>;
	aborts: number;
}

/** A question the extension has written, by the id the parent answers it with. */
interface Asked {
	id: string;
	pending: Promise<Outcome>;
}

const directories: string[] = [];
const savedChild = process.env[CHILD_ENV];
const savedConfig = process.env[CHILD_CONFIG_ENV];
let calls = 0;

before(() => {
	delete process.env[CHILD_ENV];
	delete process.env[CHILD_CONFIG_ENV];
});

after(async () => {
	restoreEnvironment();
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

function restoreEnvironment(): void {
	if (savedChild === undefined) {
		delete process.env[CHILD_ENV];
	} else {
		process.env[CHILD_ENV] = savedChild;
	}
	if (savedConfig === undefined) {
		delete process.env[CHILD_CONFIG_ENV];
	} else {
		process.env[CHILD_CONFIG_ENV] = savedConfig;
	}
}

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-"));
	directories.push(dir);
	return dir;
}

/** A fake `pi` that keeps what the extension registers instead of running an agent. */
function fakePi(available: string[] = []): Registered {
	const registered: Registered = {
		tools: new Map(),
		hooks: [],
		starts: [],
		available,
		pi: {
			registerTool: (tool: ToolDefinition) => {
				registered.tools.set(tool.name, tool);
			},
			on: (event: "tool_call" | "session_start", handler: Hook | Start) => {
				if (event === "session_start") {
					registered.starts.push(handler as Start);
				} else {
					registered.hooks.push(handler as Hook);
				}
				return () => {};
			},
			getAllTools: () => registered.available.map((name) => ({ name })),
		} as unknown as ExtensionAPI,
	};
	return registered;
}

/** Starts the session the way pi does once every extension is loaded, which is when the tools of the child are known. */
async function startSession(registered: Registered): Promise<void> {
	for (const start of registered.starts) {
		await start({ type: "session_start", reason: "startup" });
	}
}

/** A fake context: all the extension needs of it is the abort of the run. */
function fakeContext(): { ctx: ExtensionToolContext; aborts: () => number } {
	let aborts = 0;
	const ctx = {
		abort: () => {
			aborts += 1;
		},
	} as unknown as ExtensionToolContext;
	return { ctx, aborts: () => aborts };
}

/** Writes the files of an ask into a temporary run directory, as the parent does before it starts a child, and points the environment at them. */
async function setup(ask: Partial<AskRequest> = {}): Promise<Setup> {
	const runDir = await temporary();
	const askDir = join(runDir, "asks", "ask-1");
	await writeAskFiles(
		{
			runId: "wf-0123456789ab",
			askId: "ask-1",
			agentKey: AGENT_KEY,
			name: "reviewer",
			ordinal: 1,
			instructions: "Review the diff.",
			result: { kind: "text" },
			mcp: false,
			sessionDir: join(runDir, "sessions"),
			cwd: runDir,
			trusted: true,
			...ask,
		},
		askDir,
	);
	const configPath = join(askDir, "config.json");
	process.env[CHILD_ENV] = "1";
	process.env[CHILD_CONFIG_ENV] = configPath;
	return {
		runDir,
		askDir,
		questionsDir: join(runDir, "questions"),
		answersDir: join(runDir, "answers"),
		notesDir: join(runDir, "notes"),
		configPath,
	};
}

/**
 * Writes a configuration file of an ask by hand, for the files a parent of another mind could
 * write — without the limit of questions, or with a limit of its own — and points the environment
 * at it. The directories of the run are left to the child, which makes its own.
 */
async function setupRawConfig(fields: Record<string, unknown> = {}): Promise<Setup> {
	const runDir = await temporary();
	const questionsDir = join(runDir, "questions");
	const answersDir = join(runDir, "answers");
	const notesDir = join(runDir, "notes");
	const configPath = join(runDir, CONFIG_FILE);
	await writeFile(
		configPath,
		JSON.stringify({
			runId: "wf-0123456789ab",
			askId: "ask-raw",
			agentKey: AGENT_KEY,
			questionsDir,
			answersDir,
			notesDir,
			result: { kind: "text" },
			...fields,
		}),
		"utf8",
	);
	process.env[CHILD_ENV] = "1";
	process.env[CHILD_CONFIG_ENV] = configPath;
	return { runDir, askDir: runDir, questionsDir, answersDir, notesDir, configPath };
}

/** Registers the extension of a subagent and returns what it registered. */
async function register(options: Parameters<typeof registerChildTools>[1] = {}): Promise<Registered> {
	const registered = fakePi();
	await registerChildTools(registered.pi, { pollMs: POLL_MS, ...options });
	return registered;
}

/** Runs a registered tool the way pi runs it when the model calls it. */
function run(registered: Registered, name: string, params: unknown, signal?: AbortSignal): Promise<Outcome> {
	const tool = registered.tools.get(name);
	assert.ok(tool, `the tool ${name} is registered`);
	const context = fakeContext();
	calls += 1;
	return Promise.resolve(tool.execute(`call-${calls}`, params as never, signal, undefined, context.ctx)).then((result) => ({
		result,
		aborts: context.aborts(),
	}));
}

/** The text a tool result gives the model. */
function textOf(result: AgentToolResult<unknown>): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** The files of a directory that end in `.json`, by name. */
async function jsonFiles(directory: string): Promise<string[]> {
	const names = await readdir(directory).catch(() => []);
	return names.filter((name) => name.endsWith(".json")).sort();
}

/**
 * Starts a blocking question and waits until a question file that was not there before is in the
 * questions directory. If none comes in time, the wait for the answer is aborted and drained
 * first, so a failing test never leaves a poll loop running.
 */
async function askQuestion(
	registered: Registered,
	context: Setup,
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Asked> {
	const known = new Set(await jsonFiles(context.questionsDir));
	const controller = new AbortController();
	signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
	const pending = run(registered, ASK_TOOL, params, controller.signal);
	const deadline = Date.now() + FILE_TIMEOUT_MS;
	for (;;) {
		const fresh = (await jsonFiles(context.questionsDir)).filter((name) => !known.has(name));
		if (fresh.length > 0) {
			return { id: fresh[0].slice(0, -".json".length), pending };
		}
		if (Date.now() > deadline) {
			controller.abort();
			await pending;
			assert.fail(`no new question was written within ${FILE_TIMEOUT_MS} ms`);
		}
		await sleep(5);
	}
}

/** Answers a question the way the parent does: a file named after the question. */
async function writeAnswer(context: Setup, id: string, answer: string): Promise<void> {
	await mkdir(context.answersDir, { recursive: true });
	await writeFile(join(context.answersDir, `${id}.json`), JSON.stringify({ id, answer, answeredAt: 3 }), "utf8");
}

/** Runs code while everything written to stderr is collected, so the reason of a warning can be read. */
async function captureStderr(runCode: () => Promise<void>): Promise<string> {
	const original = process.stderr.write;
	let written = "";
	process.stderr.write = ((chunk: string | Uint8Array) => {
		written += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		await runCode();
	} finally {
		process.stderr.write = original;
	}
	return written;
}

/**
 * The harness a loader test materializes into a temporary directory and runs as a child process.
 * It loads the child extension the way pi does, through `jiti`, registers it into a fake `pi`,
 * and, in the protocol mode, runs the tools the way the model calls them while the test answers
 * its questions through the files of the run, as the parent does. The report it prints at the end
 * says what registered, what the tools answered, and what was warned. It runs out of process,
 * because pi loads the extension in a child of its own as well.
 */
const LOADER_HARNESS = `
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const mode = process.argv[2];
const extensionPath = process.argv[3];
const jitiPath = process.argv[4];
const configPath = process.env.PI_SUBFLOW_CHILD_CONFIG;
const report = {};

const jiti = await import(jitiPath);
const createJiti = jiti.createJiti ?? jiti.default.createJiti;
const load = () => createJiti(extensionPath, { moduleCache: false }).import(extensionPath, { default: true });

function fakePi() {
	const tools = new Map();
	const hooks = [];
	const starts = [];
	const pi = {
		registerTool: (tool) => tools.set(tool.name, tool),
		on: (event, hook) => (event === "session_start" ? starts : hooks).push(hook),
		getAllTools: () => [{ name: "bash" }, { name: "read" }, ...[...tools.keys()].map((name) => ({ name }))],
	};
	return { pi, tools, hooks, starts };
}

/** Starts the session the way pi does once every extension is loaded, and returns what was reported about the tools. */
async function startSession(registered) {
	for (const start of registered.starts) await start({ type: "session_start", reason: "startup" });
	return JSON.parse(readFileSync(join(dirname(configPath), "tools.json"), "utf8")).tools;
}

function fakeContext() {
	let aborts = 0;
	return { ctx: { abort: () => { aborts += 1; } }, count: () => aborts };
}

function textOf(result) {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

const write = process.stderr.write.bind(process.stderr);
let warnings = "";
process.stderr.write = (chunk) => {
	warnings += String(chunk);
	return true;
};

try {
	const extension = await load();
	if (mode === "register") {
		// A load takes the mark of the subagent away, as it does in a child of a run. Every load below is
		// given the mark again first, because each stands for a process of its own.
		const marked = () => {
			process.env.PI_SUBFLOW_CHILD = "1";
		};
		delete process.env.PI_SUBFLOW_CHILD;
		const inert = fakePi();
		await extension(inert.pi);
		report.inert = [...inert.tools.keys()];
		report.inertMarked = process.env.PI_SUBFLOW_CHILD;

		marked();
		delete process.env.PI_SUBFLOW_CHILD_CONFIG;
		const withoutConfig = fakePi();
		await extension(withoutConfig.pi);
		report.withoutConfig = [...withoutConfig.tools.keys()];
		// What a process this one starts sees: no mark, so a pi of its own is no subagent.
		report.seenByItsChildren = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.env.PI_SUBFLOW_CHILD))"]).toString();
		report.markedAfterLoad = process.env.PI_SUBFLOW_CHILD;

		marked();
		process.env.PI_SUBFLOW_CHILD_CONFIG = join(dirname(configPath), "no-such-config.json");
		const unreadable = fakePi();
		await extension(unreadable.pi);
		report.unreadable = [...unreadable.tools.keys()];

		marked();
		const invalidPath = join(dirname(configPath), "not-a-config.json");
		writeFileSync(invalidPath, '{"askId":"a"}', "utf8");
		process.env.PI_SUBFLOW_CHILD_CONFIG = invalidPath;
		const invalid = fakePi();
		await extension(invalid.pi);
		report.invalid = [...invalid.tools.keys()];

		marked();
		process.env.PI_SUBFLOW_CHILD_CONFIG = configPath;
		const registered = fakePi();
		await extension(registered.pi);
		report.registered = [...registered.tools.keys()];
		report.hooks = registered.hooks.length;
		report.configKept = process.env.PI_SUBFLOW_CHILD_CONFIG;
		report.reportedTools = await startSession(registered);
	}
	if (mode === "protocol") {
		const registered = fakePi();
		await extension(registered.pi);
		report.registered = [...registered.tools.keys()];
		report.hooks = registered.hooks.length;
		report.reportedTools = await startSession(registered);

		const call = (toolName) => ({ type: "tool_call", toolCallId: "c", toolName, input: {} });
		report.firstCall = registered.hooks[0](call("read")) ?? null;
		report.blockedReason = registered.hooks[0](call("bash"))?.reason ?? null;

		const result = registered.tools.get("workflow_result");
		const { ctx, count } = fakeContext();
		report.resultText = textOf(await result.execute("c1", { verdict: "reject" }, undefined, undefined, ctx));
		report.resultAborts = count();

		const ask = registered.tools.get("workflow_ask");
		report.noteText = textOf(await ask.execute("c2", { question: "A note for the main agent.", blocking: false }));
		report.answer = textOf(await ask.execute("c3", { question: "Which branch?" }));
		report.badAnswer = textOf(await ask.execute("c4", { question: "Go on?" }));
		const controller = new AbortController();
		const stopped = ask.execute("c5", { question: "One more?" }, controller.signal);
		controller.abort();
		report.stopped = textOf(await stopped);
		report.limit = textOf(await ask.execute("c6", { question: "A fourth question?" }));
	}
} catch (error) {
	report.error = error instanceof Error ? error.stack : String(error);
}
process.stderr.write = write;
report.warnings = warnings;
console.log(JSON.stringify(report));
`;

/** The file of `jiti`, a dependency of pi, or a skip when this package cannot reach it. */
function jitiPath(context: TestContext): string | undefined {
	try {
		return fileURLToPath(import.meta.resolve("jiti"));
	} catch (error) {
		context.skip(`jiti, a dependency of pi, is not in reach of this package: ${(error as Error).message}`);
		return undefined;
	}
}

/**
 * Watches the questions of the run while the harness is going and answers them as the parent
 * does: a real answer for "Which branch?", and a file that holds no answer for "Go on?". A
 * question of any other text stays unanswered, so its ask stops before the main agent answered.
 */
async function answerHarnessQuestions(paths: Setup): Promise<void> {
	let answered = 0;
	const seen = new Set<string>();
	const deadline = Date.now() + FILE_TIMEOUT_MS;
	for (;;) {
		for (const name of await jsonFiles(paths.questionsDir)) {
			if (seen.has(name)) {
				continue;
			}
			seen.add(name);
			const question = JSON.parse(await readFile(join(paths.questionsDir, name), "utf8")) as { question: string };
			const answer =
				question.question === "Which branch?"
					? JSON.stringify({ id: name.slice(0, -".json".length), answer: "Use main.", answeredAt: 3 })
					: question.question === "Go on?"
						? "{not json"
						: undefined;
			if (answer !== undefined) {
				answered += 1;
				await mkdir(paths.answersDir, { recursive: true });
				await writeFile(join(paths.answersDir, name), answer, "utf8");
			}
		}
		if (answered >= 2) {
			return;
		}
		if (Date.now() > deadline) {
			assert.fail(`the harness did not ask its questions within ${FILE_TIMEOUT_MS} ms`);
		}
		await sleep(5);
	}
}

/**
 * Runs the loader harness of one test in a child process, answering its questions on the way,
 * and returns the report it printed. The process must exit cleanly and without an error.
 */
async function runLoaderHarness(
	context: TestContext,
	mode: "register" | "protocol",
	paths: Setup,
): Promise<Record<string, unknown>> {
	const jiti = jitiPath(context);
	if (jiti === undefined) {
		return {};
	}
	const directory = await temporary();
	const harness = join(directory, "loader-harness.mjs");
	await writeFile(harness, LOADER_HARNESS, "utf8");
	// The copy the loader makes is a process of pi's own, and its coverage is not this suite's:
	// node hands the runner's coverage directory down to every child, so the harness is given one
	// of its own, which goes away with the directory of the test.
	const env = { ...process.env, NODE_V8_COVERAGE: join(directory, "coverage") };
	const child = spawn(process.execPath, [harness, mode, childExtensionPath(), jiti], { env });
	let stdout = "";
	let stderrText = "";
	child.stdout.on("data", (chunk: string | Uint8Array) => {
		stdout += String(chunk);
	});
	child.stderr.on("data", (chunk: string | Uint8Array) => {
		stderrText += String(chunk);
	});
	const done = new Promise<number | null>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code) => {
			resolve(code);
		});
	});
	if (mode === "protocol") {
		await answerHarnessQuestions(paths);
	}
	const code = await done;
	assert.equal(code, 0, `the loader harness exited with ${code}: ${stderrText || stdout}`);
	const report = JSON.parse(stdout) as Record<string, unknown>;
	assert.equal(report.error, undefined, `the loader harness failed: ${String(report.error)}`);
	return report;
}

describe("childExtension", () => {
	it("registers nothing in a session that is not a subagent, even when a configuration file is named", async () => {
		await setup();
		delete process.env[CHILD_ENV];
		const registered = fakePi();

		await childExtension(registered.pi);

		assert.deepEqual([...registered.tools.keys()], []);
		assert.equal(registered.hooks.length, 0);
	});

	it("registers nothing unless the variable says exactly 1, so no other value turns the extension on", async () => {
		await setup();
		for (const value of ["0", "true", "yes", "1 "]) {
			process.env[CHILD_ENV] = value;
			const registered = fakePi();

			await childExtension(registered.pi);

			assert.deepEqual([...registered.tools.keys()], [], JSON.stringify(value));
		}
	});

	it("registers the tools and the hook of a typed ask with a budget from the environment alone", async () => {
		const context = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA }, maxToolCalls: 2 });
		const registered = fakePi();

		await childExtension(registered.pi);

		assert.deepEqual([...registered.tools.keys()], [RESULT_TOOL, ASK_TOOL]);
		assert.equal(registered.hooks.length, 1);
		assert.equal(process.env[CHILD_CONFIG_ENV], context.configPath);
	});

	it("removes the mark of the subagent from its own environment once it loaded, so that only the child itself is marked", async () => {
		const context = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA }, maxToolCalls: 1 });
		const registered = fakePi();
		assert.equal(process.env[CHILD_ENV], "1");

		await childExtension(registered.pi);

		// The mark was read before it went, so everything is registered all the same.
		assert.deepEqual([...registered.tools.keys()], [RESULT_TOOL, ASK_TOOL]);
		assert.equal(registered.hooks.length, 1);
		assert.equal(CHILD_ENV in process.env, false);
		// The configuration file stays named: it marks nothing by itself, and a child this subagent starts names its own.
		assert.equal(process.env[CHILD_CONFIG_ENV], context.configPath);
	});

	it("keeps the mark of a session that is no subagent, which was never this extension's to take", async () => {
		await setup();
		process.env[CHILD_ENV] = "0";

		await childExtension(fakePi().pi);

		assert.equal(process.env[CHILD_ENV], "0");
	});

	it("answers a question asked through the default registration, which looks for the answer at the default interval", async () => {
		const context = await setup();
		const registered = fakePi();
		await childExtension(registered.pi);

		const { id, pending } = await askQuestion(registered, context, { question: "Which branch?" });
		await writeAnswer(context, id, "Use main.");

		assert.equal(textOf((await pending).result), "Use main.");
		assert.equal((await pending).aborts, 0);
	});

	it("loads through the TypeScript loader pi uses, in a child process of its own, and runs the whole protocol there", async (context) => {
		const paths = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA }, maxToolCalls: 1 });
		const report = await runLoaderHarness(context, "protocol", paths);

		assert.deepEqual(report.registered, [RESULT_TOOL, ASK_TOOL]);
		assert.equal(report.hooks, 1);
		assert.equal(report.firstCall, null);
		assert.match(String(report.blockedReason), /This task has run its limit of 1 tool call/);
		assert.match(String(report.blockedReason), /Submit it with the `workflow_result` tool\./);
		assert.match(String(report.resultText), /submitted/);
		assert.equal(report.resultAborts, 1);
		assert.match(String(report.noteText), /note was left/);
		assert.equal(report.answer, "Use main.");
		assert.match(String(report.badAnswer), /could not be read/);
		assert.match(String(report.stopped), /stopped before the main agent answered/);
		assert.match(String(report.limit), /This task has asked its 3 questions/);
		// Loaded the way pi loads it, the extension reported the tools of the child once its session started.
		assert.deepEqual(report.reportedTools, ["bash", "read", "workflow_ask", "workflow_result"]);
		assert.equal((await jsonFiles(paths.questionsDir)).length, 3);
		assert.equal((await jsonFiles(paths.notesDir)).length, 1);
		assert.equal(existsSync(join(paths.askDir, RESULT_FILE)), true);
	});

	it("loads through the TypeScript loader pi uses and registers from the environment alone, staying inert outside a subagent", async (context) => {
		const paths = await setup();
		const report = await runLoaderHarness(context, "register", paths);

		assert.deepEqual(report.inert, []);
		assert.equal(report.inertMarked, undefined);
		assert.deepEqual(report.withoutConfig, []);
		// The load took the mark away: a process this one starts sees none, and the configuration file is still named.
		assert.equal(report.markedAfterLoad, undefined);
		assert.equal(report.seenByItsChildren, "undefined");
		assert.equal(report.configKept, paths.configPath);
		assert.deepEqual(report.unreadable, []);
		assert.deepEqual(report.invalid, []);
		assert.deepEqual(report.registered, [ASK_TOOL]);
		assert.equal(report.hooks, 0);
		assert.deepEqual(report.reportedTools, ["bash", "read", "workflow_ask"]);
		const warnings = String(report.warnings);
		assert.match(warnings, /no configuration file is named/);
		assert.match(warnings, /the configuration file .*no-such-config\.json could not be read/);
		assert.match(warnings, /is not one of this package/);
		assert.match(warnings, /`runId` must be a non-empty text/);
	});
});

describe("registerChildTools", () => {
	it("registers nothing, and says why on stderr, when no configuration file is named", async () => {
		delete process.env[CHILD_CONFIG_ENV];
		const registered = fakePi();

		const stderr = await captureStderr(() => registerChildTools(registered.pi, {}));

		assert.deepEqual([...registered.tools.keys()], []);
		assert.match(stderr, /pi-subflow: the tools of a subagent are not registered, because no configuration file is named\./);
	});

	it("registers nothing, and says why on stderr, when the configuration file cannot be read", async () => {
		const registered = fakePi();
		const configPath = join(await temporary(), "no-such-config.json");

		const stderr = await captureStderr(async () => {
			await registerChildTools(registered.pi, { configPath });
		});

		assert.deepEqual([...registered.tools.keys()], []);
		assert.equal(stderr.includes("could not be read"), true);
		assert.equal(stderr.includes("ENOENT"), true);
	});

	it("registers nothing, and says which field is wrong, when the file is not a configuration of this package", async () => {
		const directory = await temporary();
		const complete = '{"runId":"r","askId":"a","agentKey":"k","questionsDir":"/q","answersDir":"/a","notesDir":"/n"';
		const cases: Array<[string, string]> = [
			["[1, 2]", "it is not an object"],
			['{"askId":"a"}', "`runId` must be a non-empty text"],
			[`${complete},"maxToolCalls":-1}`, "`maxToolCalls` must be a whole number of tool calls, 0 or more"],
			[`${complete},"toolCallsUsed":-1}`, "`toolCallsUsed` must be a whole number of tool calls, 0 or more"],
			[`${complete},"toolCallsUsed":"3"}`, "`toolCallsUsed` must be a whole number of tool calls, 0 or more"],
			[`${complete},"maxQuestions":"3"}`, "`maxQuestions` must be a whole number, 0 or more"],
			[`${complete},"result":{"kind":"xml"}}`, '`result` must be an object whose `kind` is "text" or "json"'],
			[`${complete},"result":{"kind":"json"}}`, '`result` of kind "json" must have a `schema`'],
		];
		for (const [index, [content, reason]] of cases.entries()) {
			const configPath = join(directory, `${index}.json`);
			await writeFile(configPath, content, "utf8");
			const registered = fakePi();

			const stderr = await captureStderr(async () => {
				await registerChildTools(registered.pi, { configPath });
			});

			assert.deepEqual([...registered.tools.keys()], [], content);
			assert.equal(stderr.includes(reason), true, `${content} -> ${stderr}`);
		}
	});

	it("reads the configuration file the environment names when no other is given", async () => {
		await setup({ result: { kind: "json", schema: OBJECT_SCHEMA } });
		const registered = fakePi();

		await registerChildTools(registered.pi, { pollMs: POLL_MS });

		assert.deepEqual([...registered.tools.keys()].sort(), [ASK_TOOL, RESULT_TOOL]);
	});

	it("takes a file that leaves the limit of questions out as the default limit", async () => {
		const context = await setupRawConfig();
		const registered = await register({ configPath: context.configPath });

		for (let i = 1; i <= 3; i += 1) {
			const controller = new AbortController();
			const { pending } = await askQuestion(registered, context, { question: `Question ${i}?` }, controller.signal);
			controller.abort();
			assert.equal((await pending).result.isError, true, String(i));
		}

		const fourth = await run(registered, ASK_TOOL, { question: "A fourth question?" });

		assert.equal(fourth.result.isError, true);
		assert.match(textOf(fourth.result), /This task has asked its 3 questions, so the main agent is not asked again\./);
		assert.equal((await jsonFiles(context.questionsDir)).length, 3);
	});

	it("refuses every blocking question of an ask whose file sets the limit of questions to 0, but still takes its notes", async () => {
		const context = await setupRawConfig({ maxQuestions: 0 });
		const registered = await register({ configPath: context.configPath });

		const refused = await run(registered, ASK_TOOL, { question: "Any question at all?" });
		const note = await run(registered, ASK_TOOL, { question: "A note, though.", blocking: false });

		assert.equal(refused.result.isError, true);
		assert.match(textOf(refused.result), /This task has asked its 0 questions/);
		assert.deepEqual(await jsonFiles(context.questionsDir), []);
		assert.equal(note.result.isError, undefined);
		assert.match(textOf(note.result), /note was left/);
		assert.equal((await jsonFiles(context.notesDir)).length, 1);
	});

	it("registers the question tool, and neither the result tool nor a budget hook, for a text ask without a budget", async () => {
		await setup();

		const registered = await register();

		assert.deepEqual([...registered.tools.keys()], [ASK_TOOL]);
		assert.equal(registered.hooks.length, 0);
	});

	it("takes a budget of zero, a negative one, or none at all as no budget and registers no hook", async () => {
		for (const maxToolCalls of [undefined, 0]) {
			await setup({ maxToolCalls });

			const registered = await register();

			assert.equal(registered.hooks.length, 0, String(maxToolCalls));
		}
	});

	it("registers one budget hook for any positive budget", async () => {
		for (const maxToolCalls of [1, 2, 40]) {
			await setup({ maxToolCalls });

			const registered = await register();

			assert.equal(registered.hooks.length, 1, String(maxToolCalls));
		}
	});

	it("reports the tools the child has, once the session started, into tools.json beside its configuration", async () => {
		const context = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA } });
		const registered = fakePi(["workflow_ask", "read", "bash", "workflow_result"]);

		await registerChildTools(registered.pi, { pollMs: POLL_MS });

		// pi binds no tool query to an extension until the session starts, so nothing is reported before that.
		assert.equal(existsSync(join(context.askDir, TOOLS_FILE)), false);

		await startSession(registered);

		assert.deepEqual(JSON.parse(await readFile(join(context.askDir, TOOLS_FILE), "utf8")), {
			tools: ["bash", "read", "workflow_ask", "workflow_result"],
		});
	});

	it("reports again when a session starts again, with the tools it has then", async () => {
		const context = await setup();
		const registered = fakePi(["read"]);
		await registerChildTools(registered.pi, { pollMs: POLL_MS });
		await startSession(registered);

		registered.available = ["read", "grep", "mcp__docs__search"];
		await startSession(registered);

		assert.deepEqual(JSON.parse(await readFile(join(context.askDir, TOOLS_FILE), "utf8")), {
			tools: ["grep", "mcp__docs__search", "read"],
		});
	});

	it("reports nothing, and says nothing, on a pi that binds no tool query to an extension", async () => {
		const context = await setup();
		const registered = fakePi();
		(registered.pi as unknown as { getAllTools?: unknown }).getAllTools = undefined;

		await registerChildTools(registered.pi, { pollMs: POLL_MS });
		const stderr = await captureStderr(() => startSession(registered));

		assert.equal(existsSync(join(context.askDir, TOOLS_FILE)), false);
		assert.equal(stderr, "");
	});

	it("says on stderr when the report cannot be written, and fails no session over it", async () => {
		const context = await setup();
		// A directory where the report goes keeps the file from taking its place.
		await mkdir(join(context.askDir, TOOLS_FILE));
		const registered = fakePi(["read"]);
		await registerChildTools(registered.pi, { pollMs: POLL_MS });

		const stderr = await captureStderr(() => startSession(registered));

		assert.match(stderr, /^pi-subflow: the tools of the subagent could not be reported: .+\n$/);
	});

	it("registers the result tool for a typed ask, with the schema of the ask as its parameters", async () => {
		await setup({ result: { kind: "json", schema: OBJECT_SCHEMA } });

		const registered = await register();

		assert.deepEqual(registered.tools.get(RESULT_TOOL)?.parameters, OBJECT_SCHEMA);
	});

	it("puts the schema of a typed ask behind one value property when its top level is not an object", async () => {
		await setup({ result: { kind: "json", schema: ARRAY_SCHEMA } });

		const registered = await register();

		assert.deepEqual(registered.tools.get(RESULT_TOOL)?.parameters, {
			type: "object",
			properties: { value: ARRAY_SCHEMA },
			required: ["value"],
			additionalProperties: false,
		});
	});

	it("gives the question tool a question, optional evidence, and an optional blocking flag as its parameters", async () => {
		await setup();
		const registered = await register();

		const parameters = registered.tools.get(ASK_TOOL)?.parameters as { properties: Record<string, unknown>; required?: string[] };

		assert.deepEqual(Object.keys(parameters.properties), ["question", "evidence", "blocking"]);
		assert.deepEqual(parameters.required, ["question"]);
	});
});

describe("workflow_result", () => {
	it("writes the arguments to result.json next to the configuration file, and then aborts the run", async () => {
		const context = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA } });
		const registered = await register();

		const { result, aborts } = await run(registered, RESULT_TOOL, { verdict: "reject" });

		assert.deepEqual(JSON.parse(await readFile(join(context.askDir, RESULT_FILE), "utf8")), { verdict: "reject" });
		assert.equal(aborts, 1);
		assert.equal(result.isError, undefined);
		assert.match(textOf(result), /submitted/);
	});

	it("writes the answer from behind value when the schema of the ask made the tool wrap it", async () => {
		const context = await setup({ result: { kind: "json", schema: ARRAY_SCHEMA } });
		const registered = await register();

		await run(registered, RESULT_TOOL, { value: ["a", "b"] });

		assert.deepEqual(JSON.parse(await readFile(join(context.askDir, RESULT_FILE), "utf8")), ["a", "b"]);
		assert.equal(unwrapResult({ verdict: "not a value" }, ARRAY_SCHEMA), undefined);
	});

	it("refuses a second submission, keeps the first answer in the file, and aborts nothing more", async () => {
		const context = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA } });
		const registered = await register();

		const first = await run(registered, RESULT_TOOL, { verdict: "reject" });
		const second = await run(registered, RESULT_TOOL, { verdict: "approve" });

		assert.equal(first.result.isError, undefined);
		assert.equal(second.result.isError, true);
		assert.match(textOf(second.result), /The result for this ask was already submitted/);
		assert.equal(second.aborts, 0, "the refused call aborts nothing");
		assert.deepEqual(JSON.parse(await readFile(join(context.askDir, RESULT_FILE), "utf8")), { verdict: "reject" });
	});

	it("lets one of two parallel submissions answer, and refuses the other, so the rename never races", async () => {
		const context = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA } });
		const registered = await register();

		const [first, second] = await Promise.all([
			run(registered, RESULT_TOOL, { verdict: "reject" }),
			run(registered, RESULT_TOOL, { verdict: "approve" }),
		]);

		// The call that reached the tool first answers; the other is refused before it can write.
		assert.equal(first.result.isError, undefined);
		assert.equal(first.aborts, 1);
		assert.equal(second.result.isError, true);
		assert.match(textOf(second.result), /The result for this ask was already submitted/);
		assert.deepEqual(JSON.parse(await readFile(join(context.askDir, RESULT_FILE), "utf8")), { verdict: "reject" });
	});

	it("is not registered for a text ask, so nothing is ever submitted for one", async () => {
		const context = await setup();
		const registered = await register();

		assert.equal(registered.tools.has(RESULT_TOOL), false);
		assert.equal(existsSync(join(context.askDir, RESULT_FILE)), false);
	});
});

describe("workflow_ask", () => {
	it("writes a blocking question to the questions directory and returns the answer once its file is there", async () => {
		const context = await setup();
		const registered = await register();

		const { id, pending } = await askQuestion(registered, context, {
			question: "Which branch?",
			evidence: "git status shows two.",
		});
		await writeAnswer(context, id, "Use main.");
		const { result, aborts } = await pending;

		assert.equal(textOf(result), "Use main.");
		assert.equal(result.isError, undefined);
		assert.equal(aborts, 0);
		assert.deepEqual(await jsonFiles(context.questionsDir), [`${id}.json`]);
		const question = JSON.parse(await readFile(join(context.questionsDir, `${id}.json`), "utf8"));
		assert.deepEqual(Object.keys(question).sort(), ["agent", "askId", "askedAt", "evidence", "id", "question"]);
		assert.equal(question.id, id);
		assert.match(id, /^q-[0-9a-f]{12}$/);
		assert.equal(question.askId, "ask-1");
		assert.equal(question.agent, AGENT_KEY);
		assert.equal(question.question, "Which branch?");
		assert.equal(question.evidence, "git status shows two.");
		assert.equal(typeof question.askedAt, "number");
	});

	it("blocks by default and takes evidence as empty when the subagent gives none", async () => {
		const context = await setup();
		const registered = await register();

		const { id, pending } = await askQuestion(registered, context, { question: "Which branch?" });
		const outcome = await Promise.race([pending, sleep(100).then(() => "still waiting")]);

		assert.equal(outcome, "still waiting");
		assert.deepEqual(await jsonFiles(context.notesDir), []);
		assert.equal(JSON.parse(await readFile(join(context.questionsDir, `${id}.json`), "utf8")).evidence, "");

		await writeAnswer(context, id, "main");
		assert.equal(textOf((await pending).result), "main");
	});

	it("returns an error result when the run is aborted before the answer", async () => {
		const context = await setup();
		const registered = await register();
		const controller = new AbortController();

		const { pending } = await askQuestion(registered, context, { question: "Go on?" }, controller.signal);
		controller.abort();
		const { result } = await pending;

		assert.equal(result.isError, true);
		assert.match(textOf(result), /stopped before the main agent answered/);
	});

	it("returns an error result when the answer file is there but holds no answer", async () => {
		const context = await setup();
		const registered = await register();
		const { id, pending } = await askQuestion(registered, context, { question: "Go on?" });
		await mkdir(context.answersDir, { recursive: true });
		await writeFile(join(context.answersDir, `${id}.json`), "{not json", "utf8");

		const { result } = await pending;

		assert.equal(result.isError, true);
		assert.match(textOf(result), /could not be read/);
	});

	it("returns an error result when the answer in the file is there but is not text", async () => {
		const context = await setup();
		const registered = await register();
		const { id, pending } = await askQuestion(registered, context, { question: "Go on?" });
		await mkdir(context.answersDir, { recursive: true });
		await writeFile(join(context.answersDir, `${id}.json`), JSON.stringify({ id, answer: { verdict: "maybe" } }), "utf8");

		const { result } = await pending;

		assert.equal(result.isError, true);
		assert.match(textOf(result), /could not be read/);
	});

	it("refuses the fourth question of an ask and tells the subagent to proceed on its best judgment and say so", async () => {
		const context = await setup();
		const registered = await register();
		for (let i = 1; i <= 3; i += 1) {
			const { id, pending } = await askQuestion(registered, context, { question: `Question ${i}?` });
			await writeAnswer(context, id, "Yes");
			assert.equal(textOf((await pending).result), "Yes");
		}

		const fourth = await run(registered, ASK_TOOL, { question: "A fourth question?" });

		assert.equal(fourth.result.isError, true);
		assert.match(textOf(fourth.result), /This task has asked its 3 questions, so the main agent is not asked again\./);
		assert.match(textOf(fourth.result), /Proceed on your best judgment and say in your answer that you did\./);
		assert.equal((await jsonFiles(context.questionsDir)).length, 3);
	});

	it("counts a question that was aborted before its answer against the limit", async () => {
		const context = await setup();
		const registered = await register();
		for (let i = 1; i <= 3; i += 1) {
			const controller = new AbortController();
			const { pending } = await askQuestion(registered, context, { question: `Question ${i}?` }, controller.signal);
			controller.abort();
			assert.equal((await pending).result.isError, true);
		}

		const fourth = await run(registered, ASK_TOOL, { question: "A fourth question?" });

		assert.equal(fourth.result.isError, true);
		assert.match(textOf(fourth.result), /asked its 3 questions/);
	});

	it("limits the questions of one ask only, which is one child process, and not the questions of a run", async () => {
		const context = await setup();
		const first = await register();
		for (let i = 1; i <= 3; i += 1) {
			const { id, pending } = await askQuestion(first, context, { question: `Question ${i}?` });
			await writeAnswer(context, id, "Yes");
			await pending;
		}
		assert.match(textOf((await run(first, ASK_TOOL, { question: "A fourth question?" })).result), /asked its 3 questions/);

		// The next ask of the same run is a new child: its extension counts again.
		const next = await register();
		const controller = new AbortController();
		const question = await askQuestion(next, context, { question: "Question 1 of the next ask?" }, controller.signal);
		controller.abort();

		assert.match(question.id, /^q-[0-9a-f]{12}$/);
		assert.equal((await question.pending).result.isError, true);
	});

	it("leaves a note in the notes directory at once and returns without waiting for an answer", async () => {
		const context = await setup();
		const registered = await register();
		// The parent makes no directory for notes before the child runs; the child makes its own.
		assert.equal(existsSync(context.notesDir), false);

		const { result, aborts } = await run(registered, ASK_TOOL, {
			question: "Skipping the flaky test.",
			evidence: "It failed twice.",
			blocking: false,
		});

		assert.equal(existsSync(context.notesDir), true);
		assert.equal(result.isError, undefined);
		assert.match(textOf(result), /note was left/);
		assert.equal(aborts, 0);
		assert.deepEqual(await jsonFiles(context.questionsDir), []);
		const [noteFile] = await jsonFiles(context.notesDir);
		assert.equal(typeof noteFile, "string");
		const note = JSON.parse(await readFile(join(context.notesDir, noteFile as string), "utf8"));
		assert.equal(note.id, (noteFile as string).slice(0, -".json".length));
		assert.equal(note.askId, "ask-1");
		assert.equal(note.agent, AGENT_KEY);
		assert.equal(note.question, "Skipping the flaky test.");
		assert.equal(note.evidence, "It failed twice.");
		assert.equal(typeof note.askedAt, "number");
	});

	it("does not count a note against the limit of questions", async () => {
		const context = await setup();
		const registered = await register();
		for (let i = 1; i <= 5; i += 1) {
			assert.equal((await run(registered, ASK_TOOL, { question: `Note ${i}.`, blocking: false })).result.isError, undefined);
		}

		const controller = new AbortController();
		const { id, pending } = await askQuestion(registered, context, { question: "A real question?" }, controller.signal);
		controller.abort();

		assert.equal(typeof id, "string");
		assert.equal((await jsonFiles(context.notesDir)).length, 5);
		assert.equal((await pending).result.isError, true);
	});

	it("gives each note and each question an id of its own", async () => {
		const context = await setup();
		const registered = await register();
		await run(registered, ASK_TOOL, { question: "One.", blocking: false });
		await run(registered, ASK_TOOL, { question: "Two.", blocking: false });

		const notes = await jsonFiles(context.notesDir);

		assert.equal(notes.length, 2);
		assert.notEqual(notes[0], notes[1]);
	});
});

describe("budget hook", () => {
	const call = (toolName: string): ToolCallEvent =>
		({ type: "tool_call", toolCallId: "c", toolName, input: {} }) as ToolCallEvent;

	/** A registered extension of an ask with a budget, and its hook. */
	async function withBudget(ask: Partial<AskRequest>): Promise<Hook> {
		await setup({ maxToolCalls: 1, ...ask });
		const registered = await register();
		const [hook] = registered.hooks;
		assert.ok(hook, "the budget hook is registered");
		return hook;
	}

	it("lets working tools run until the budget is reached, then blocks with a reason", async () => {
		const hook = await withBudget({ maxToolCalls: 1 });

		assert.equal(hook(call("read")), undefined);
		const blocked = hook(call("bash"));

		assert.deepEqual(Object.keys(blocked ?? {}).sort(), ["block", "reason"]);
		assert.equal(blocked?.block, true);
		assert.match(
			blocked?.reason ?? "",
			/This task has run its limit of 1 tool call, so this call and every later one is blocked\./,
		);
		assert.match(blocked?.reason ?? "", /Stop using tools and give your final answer now, with what you have\./);
	});

	it("counts to the budget before it blocks, in the singular and in the plural", async () => {
		const hook = await withBudget({ maxToolCalls: 2 });

		assert.equal(hook(call("read")), undefined);
		assert.equal(hook(call("bash")), undefined);
		assert.match(hook(call("edit"))?.reason ?? "", /its limit of 2 tool calls/);
	});

	it("counts from the tool calls earlier attempts of the ask made, so the budget holds for the whole ask and not for one attempt", async () => {
		// Attempts before this one spent two of the three calls the ask may make: one is left.
		const hook = await withBudget({ maxToolCalls: 3, toolCallsUsed: 2 });

		assert.equal(hook(call("read")), undefined);
		assert.match(hook(call("bash"))?.reason ?? "", /This task has run its limit of 3 tool calls/);
	});

	it("blocks every working call at once when the earlier attempts used the whole budget, and still never a protocol tool", async () => {
		const hook = await withBudget({ maxToolCalls: 2, toolCallsUsed: 2, result: { kind: "json", schema: OBJECT_SCHEMA } });

		for (const tool of ["read", "bash", "mcp__server__tool"]) {
			assert.equal(hook(call(tool))?.block, true, tool);
		}
		for (const tool of PROTOCOL_TOOLS) {
			assert.equal(hook(call(tool)), undefined, tool);
		}
	});

	it("keeps blocking after the budget is reached, whatever tool is called", async () => {
		const hook = await withBudget({ maxToolCalls: 1 });
		assert.equal(hook(call("read")), undefined);

		for (const tool of ["bash", "edit", "mcp__server__tool", "codemode", "a-tool-nobody-registered", "read"]) {
			assert.equal(hook(call(tool))?.block, true, tool);
		}
	});

	it("never counts and never blocks the two protocol tools", async () => {
		const hook = await withBudget({ result: { kind: "json", schema: OBJECT_SCHEMA } });

		for (const tool of PROTOCOL_TOOLS) {
			assert.equal(hook(call(tool)), undefined, `${tool} before the budget`);
		}
		assert.equal(hook(call("read")), undefined);
		for (const tool of PROTOCOL_TOOLS) {
			assert.equal(hook(call(tool)), undefined, `${tool} after the budget`);
		}
		assert.equal(hook(call("grep"))?.block, true);
		assert.equal(hook(call(RESULT_TOOL)), undefined);
		assert.equal(hook(call(ASK_TOOL)), undefined);
	});

	it("names workflow_result in the reason of a typed ask and leaves it out for a text ask", async () => {
		const typed = await withBudget({ result: { kind: "json", schema: OBJECT_SCHEMA } });
		const text = await withBudget({});

		const typedReason = spend(typed);
		const textReason = spend(text);

		assert.match(
			typedReason,
			/Stop using tools and give your final answer now, with what you have\. Submit it with the `workflow_result` tool\./,
		);
		assert.match(textReason, /Stop using tools and give your final answer now, with what you have\.$/);
	});

	it("asks for no early termination, because that would end the run before the subagent could answer", async () => {
		const hook = await withBudget({ maxToolCalls: 1 });

		const blocked = spendCall(hook);

		assert.equal(blocked?.block, true);
		assert.equal("terminate" in (blocked ?? {}), false);
	});

	/** Runs one allowed call and returns the reason the hook gives the next call. */
	function spend(hook: Hook): string {
		assert.equal(hook(call("read")), undefined);
		return hook(call("read"))?.reason ?? "";
	}

	/** Runs one allowed call and returns what the hook gives the next call. */
	function spendCall(hook: Hook): ToolCallEventResult | undefined {
		assert.equal(hook(call("read")), undefined);
		return hook(call("read"));
	}
});

describe("the handoff from an invocation to the child extension", () => {
	/** The typed ask of a handoff test, with what a test changes on top. */
	function handoffAsk(overrides: Partial<AskRequest> = {}): AskRequest {
		return {
			runId: "wf-0123456789ab",
			askId: "ask-1",
			agentKey: AGENT_KEY,
			name: "reviewer",
			ordinal: 1,
			instructions: "Review the diff.",
			persona: "You are a strict reviewer.",
			model: "acme/agent-model",
			thinking: "high",
			result: { kind: "json", schema: OBJECT_SCHEMA },
			maxToolCalls: 4,
			outputPath: "/workspace/report.md",
			mcp: false,
			sessionDir: "/runs/wf-0123456789ab/sessions",
			cwd: "/workspace",
			trusted: true,
			...overrides,
		};
	}

	/** The whole command line of a handoff invocation, on top of default options a test changes. */
	function handoffArgs(askRequest: AskRequest, overrides: Partial<Parameters<typeof buildInvocation>[1]> = {}): string[] {
		return buildInvocation(askRequest, { tools: ["read"], childExtensions: "none", ...overrides }).args;
	}

	it("starts the child from the files and the environment the parent builds, and the child registers, answers, and leaves a session", async () => {
		const runDir = await temporary();
		const sessionDir = join(runDir, "sessions");
		const askRequest = handoffAsk({ sessionDir, cwd: runDir, outputPath: join(runDir, "report.md") });
		const invocation = buildInvocation(askRequest, {
			tools: effectiveTools(askRequest, DEFAULT_SETTINGS),
			childExtensions: "none",
		});

		// The invocation starts the child the way the process this test runs in is started, and
		// falls back to `pi` from the path, or to the pi executable itself, when it cannot.
		assert.equal(invocation.command, piInvocation().command);
		assert.equal(piInvocation({ execPath: process.execPath, entry: undefined }).command, "pi");
		assert.equal(piInvocation({ execPath: "/usr/local/bin/pi", entry: "/$bunfs/root/pi" }).command, "/usr/local/bin/pi");

		// The command line names the child extension of this package, the model, the thinking
		// level, and the persona of the ask, and the working tools with the two protocol tools.
		const args = invocation.args;
		assert.equal(args[args.indexOf("--extension") + 1], childExtensionPath());
		assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--append-system-prompt")), [
			"--model",
			"acme/agent-model",
			"--thinking",
			"high",
		]);
		assert.equal(args[args.indexOf("--append-system-prompt") + 1], join(invocation.askDir, PERSONA_FILE));
		assert.deepEqual(args[args.indexOf("--tools") + 1].split(","), [
			...effectiveTools(askRequest, DEFAULT_SETTINGS),
			...PROTOCOL_TOOLS,
		]);

		// The environment names the child, and the configuration file the child extension reads.
		assert.equal(invocation.env[CHILD_ENV], "1");
		assert.equal(invocation.env[CHILD_CONFIG_ENV], join(invocation.askDir, CONFIG_FILE));

		// The parent writes the files of the ask, persona included, into the directory the invocation named.
		await writeAskFiles(askRequest, invocation.askDir);
		assert.equal(existsSync(join(invocation.askDir, PERSONA_FILE)), true);

		// A directory of sessions that is not there yet holds no session of the agent.
		assert.equal(await findSessionFile(join(runDir, "no-such-sessions"), AGENT_KEY), undefined);

		// Until pi writes the session of the agent, the parent finds none: only the sessions of
		// other agents are there, and a symlink of this agent that points nowhere.
		await mkdir(sessionDir, { recursive: true });
		await writeFile(join(sessionDir, "2026-11-24T10-00-00-000Z_other-agent.jsonl"), "", "utf8");
		await symlink(join(sessionDir, "gone"), join(sessionDir, `2026-11-24T09-00-00-000Z_${AGENT_KEY}.jsonl`));
		const older = join(sessionDir, `2026-11-24T10-30-00-000Z_${AGENT_KEY}.jsonl`);
		await writeFile(older, "", "utf8");
		await utimes(older, 10, 10);
		assert.equal(await findSessionFile(sessionDir, AGENT_KEY), older);

		// Once the child has run, the parent finds the newest session pi named after the agent.
		const sessionPath = join(sessionDir, `2026-11-24T11-00-00-000Z_${AGENT_KEY}.jsonl`);
		await writeFile(sessionPath, "", "utf8");
		await utimes(sessionPath, 20, 20);
		assert.equal(await findSessionFile(sessionDir, AGENT_KEY), sessionPath);

		// Registered from the environment alone, the child submits its answer into the directory
		// the invocation named, and aborts the run so no parallel call keeps the subagent working.
		process.env[CHILD_ENV] = invocation.env[CHILD_ENV];
		process.env[CHILD_CONFIG_ENV] = invocation.env[CHILD_CONFIG_ENV];
		const registered = fakePi();
		await childExtension(registered.pi);
		assert.deepEqual([...registered.tools.keys()], [RESULT_TOOL, ASK_TOOL]);
		assert.equal(registered.hooks.length, 1);

		// The prompt of the ask tells the subagent to submit with the tool the child registers
		// and to write the full report where the driver will look for it.
		const prompt = formatInstructions(askRequest);
		assert.equal(prompt.includes("When you are done, submit your final answer by calling the `workflow_result` tool"), true);
		assert.equal(
			prompt.includes(`Write your full report to the file ${join(runDir, "report.md")} and answer with a short summary of it.`),
			true,
		);

		const outcome = await run(registered, RESULT_TOOL, { verdict: "approve" });
		assert.equal(outcome.aborts, 1);
		assert.equal(existsSync(join(invocation.askDir, RESULT_FILE)), true);
		assert.deepEqual(JSON.parse(await readFile(join(invocation.askDir, RESULT_FILE), "utf8")), { verdict: "approve" });
	});

	it("keeps every discovered extension out of the child unless the setting and the ask allow it, and passes the excluded tools", () => {
		const tails: Array<["none" | "user", boolean, string[]]> = [
			["none", false, ["--no-extensions"]],
			["none", true, ["--no-extensions", "--extension", "builtin:mcp"]],
			["user", false, ["--no-mcp"]],
			["user", true, ["--extension", "builtin:mcp"]],
		];
		for (const [childExtensions, mcp, tail] of tails) {
			const args = handoffArgs(handoffAsk({ mcp }), { childExtensions, tools: ["read"] });
			assert.deepEqual(args.slice(args.indexOf("--approve") + 1), tail, `${childExtensions} with mcp ${mcp}`);
		}

		const excluded = handoffArgs(handoffAsk(), { excluded: ["bash", "mcp__*"] });
		assert.deepEqual(excluded.slice(excluded.indexOf("--exclude-tools"), excluded.indexOf("--exclude-tools") + 2), [
			"--exclude-tools",
			"bash,mcp__*",
		]);

		// An untrusted project runs with `--no-approve`, and a blank model or thinking level of the
		// agent falls back to the one of the session of the parent.
		assert.equal(handoffArgs(handoffAsk({ trusted: false })).includes("--no-approve"), true);
		assert.equal(handoffArgs(handoffAsk({ trusted: false })).includes("--approve"), false);
		const fallback = handoffArgs(
			handoffAsk({ model: " ", thinking: "  ", defaultModel: "acme/session-model", defaultThinking: "medium" }),
		);
		assert.deepEqual(fallback.slice(fallback.indexOf("--model"), fallback.indexOf("--append-system-prompt")), [
			"--model",
			"acme/session-model",
			"--thinking",
			"medium",
		]);
	});
});
