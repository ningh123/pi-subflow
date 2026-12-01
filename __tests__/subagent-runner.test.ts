import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { compileScript } from "../compiler/index.ts";
import { synthesizeGoalScript } from "../goal.ts";
import { DEFAULT_SETTINGS, type WorkflowSettings } from "../settings.ts";
import {
	type AskEvent,
	type AskOutcome,
	type AskRequest,
	createSubagentRunner,
	QUESTION_POLL_MS,
	type RunnerOverrides,
	STARTUP_TIMEOUT_MS,
	type SubagentRunner,
} from "../subagent/runner.ts";

const AGENT_KEY = "n-reviewer-2d70999a";

/** The fake pi, started the way the tests of a driver would start it: the Node executable and the script. */
const FAKE_PI = [process.execPath, fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url))];

/** The scripts of the stand-ins a test writes below, each in a directory of its own the first time it is asked for. */
const scripts = new Map<string, Promise<string>>();

/** The command that starts a stand-in written in this file, as `piCommand` takes it. */
function script(name: string, source: string): Promise<string[]> {
	let file = scripts.get(name);
	file ??= (async () => {
		const path = join(await temporary(), name);
		await writeFile(path, source, "utf8");
		return path;
	})();
	scripts.set(name, file);
	return file.then((path) => [process.execPath, path]);
}

/**
 * A stand-in for pi that looks a `--session-id` up the way the installed pi 1.6 does
 * (`findById` of `session-manager.js`): among the files of `--session-dir`, the first whose header
 * carries that id and names, as resolved text, the working directory of the process. A session it
 * does not find is started anew, with a warning on stderr, as pi warns. It answers the state, takes
 * the prompt, replies with how many entries its session held, and settles.
 */
const LOOKUP_PI = `
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const optionOf = (name) => argv[argv.indexOf(name) + 1];
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
const lineOf = (value) => JSON.stringify(value) + "\\n";
const sessionId = optionOf("--session-id");
const sessionDir = optionOf("--session-dir");
mkdirSync(sessionDir, { recursive: true });

let sessionFile;
let entries = 0;
for (const name of readdirSync(sessionDir).sort()) {
	if (!name.endsWith(".jsonl")) continue;
	const lines = readFileSync(join(sessionDir, name), "utf8").split("\\n").filter((line) => line !== "");
	let header = null;
	try {
		header = JSON.parse(lines[0]);
	} catch {}
	if (header?.id !== sessionId || typeof header.cwd !== "string" || header.cwd === "") continue;
	if (resolve(header.cwd) !== resolve(process.cwd())) continue;
	sessionFile = join(sessionDir, name);
	entries = lines.length - 1;
	break;
}
if (sessionFile === undefined) {
	process.stderr.write("Warning: No project session found with id '" + sessionId + "'; creating a new session with that id.\\n");
	sessionFile = join(sessionDir, Date.now() + "_" + sessionId + ".jsonl");
	writeFileSync(sessionFile, lineOf({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() }));
}

const handle = async (command) => {
	if (command.type === "get_state") {
		emit({ id: command.id, type: "response", command: "get_state", success: true, data: { sessionFile, sessionId, messageCount: entries } });
		return;
	}
	if (command.type !== "prompt") return;
	emit({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
	emit({ type: "agent_start" });
	const message = {
		role: "assistant",
		content: [{ type: "text", text: entries + " entries before this ask" }],
		usage: { input: 0, output: 0, cost: { total: 0 } },
		stopReason: "stop",
	};
	appendFileSync(
		sessionFile,
		lineOf({ type: "message", message: { role: "user", content: command.message } }) + lineOf({ type: "message", message }),
	);
	emit({ type: "message_end", message });
	emit({ type: "agent_settled", aborted: false });
};

for await (const line of createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })) {
	if (line.trim() !== "") await handle(JSON.parse(line));
}
// Like pi, it leaves when its stdin is closed.
process.exit(0);
`;

/** The command that starts the stand-in which looks a session up as the installed pi does. */
const lookupPi = (): Promise<string[]> => script("lookup-pi.mjs", LOOKUP_PI);

/**
 * A stand-in for pi that answers the state, takes the prompt, replies with a fixed text, and
 * settles. Like the child extension does once the session started, it writes the tools it has into
 * `tools.json` of the ask before it answers anything: the names it was started with after the pi
 * arguments, comma-separated. Started with `empty` or `malformed` instead, it writes a report that
 * is no report: an object that names no tools, or no JSON at all.
 */
const REPORTING_PI = `
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const askDir = dirname(process.env.PI_SUBFLOW_CHILD_CONFIG);
const names = process.argv[2] ?? "";
const report =
	names === "malformed" ? "{not json" : names === "empty" ? "{}" : JSON.stringify({ tools: names.split(",").filter((name) => name !== "") });
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
writeFileSync(join(askDir, "tools.json"), report);

const handle = (command) => {
	if (command.type === "get_state") {
		emit({ id: command.id, type: "response", command: "get_state", success: true, data: { sessionId: "fake" } });
		return;
	}
	if (command.type !== "prompt") return;
	emit({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
	emit({ type: "agent_start" });
	emit({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 0, output: 0, cost: { total: 0 } }, stopReason: "stop" },
	});
	emit({ type: "agent_settled", aborted: false });
};
for await (const line of createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })) {
	if (line.trim() !== "") handle(JSON.parse(line));
}
process.exit(0);
`;

/** The overrides of a runner whose child reports that it has the given tools. */
async function withReportedTools(tools: string[]): Promise<RunnerOverrides> {
	return { piCommand: [...(await script("reporting-pi.mjs", REPORTING_PI)), tools.join(",")] };
}

/**
 * A stand-in for pi whose run is going, and which answers every steering message and every abort
 * with a failure, as a pi would whose stream just ended. Once it was refused the number of
 * commands named after its script, it finishes its reply with what it was sent. An abort settles
 * its run as aborted all the same, as pi does when its run was aborted from elsewhere.
 */
const REFUSING_PI = `
import { createInterface } from "node:readline";

const wanted = Number(process.argv[2] ?? 1);
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
const textTurn = (text) => {
	emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
	emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 0, output: 0, cost: { total: 0 } }, stopReason: "stop" } });
};
const refused = [];
const handle = (command) => {
	if (command.type === "get_state") {
		emit({ id: command.id, type: "response", command: "get_state", success: true, data: { sessionId: "fake" } });
		return;
	}
	if (command.type === "prompt") {
		emit({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
		emit({ type: "agent_start" });
		textTurn("working");
		return;
	}
	refused.push(command.type);
	emit({ id: command.id, type: "response", command: command.type, success: false, error: "the stream ended before it was taken" });
	if (command.type === "abort") {
		emit({ type: "agent_settled", aborted: true });
		return;
	}
	if (refused.length === wanted) {
		textTurn("done with " + refused.join(" and "));
		emit({ type: "agent_settled", aborted: false });
	}
};
for await (const line of createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })) {
	if (line.trim() !== "") handle(JSON.parse(line));
}
process.exit(0);
`;

/**
 * A stand-in for pi that says nothing: with `state` after its script it answers the state and
 * nothing more, without it not even that. It records what it is sent, never leaves on the end of
 * its stdin, and leaves on SIGTERM as a process without a handler does.
 */
const SILENT_PI = `
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const answers = process.argv[2] === "state";
const askDir = dirname(process.env.PI_SUBFLOW_CHILD_CONFIG);
mkdirSync(askDir, { recursive: true });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })) {
	const command = JSON.parse(line);
	appendFileSync(join(askDir, "commands.jsonl"), JSON.stringify(command) + "\\n");
	if (answers && command.type === "get_state") {
		process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: "get_state", success: true, data: { sessionId: "fake" } }) + "\\n");
	}
}
setInterval(() => {}, 1_000);
`;

/** How long one test may take before it fails instead of hanging. */
const TEST_TIMEOUT_MS = 20_000;

/** How long a test waits for something the child is expected to report. */
const WAIT_MS = 5_000;

/** How often the runner of a test looks for a question or a note. */
const POLL_MS = 20;

const OBJECT_SCHEMA = {
	type: "object",
	properties: {
		verdict: { type: "string", enum: ["approve", "reject"] },
		blockers: { type: "array", items: { type: "string" } },
	},
	required: ["verdict"],
	additionalProperties: false,
};
const ARRAY_SCHEMA = { type: "array", items: { type: "string" } };

/** What one assistant message of the fake reports, so a test can add it up. */
const TURN_USAGE = { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, cost: 0.0042 };

/** The environment variables that make the fake fail the way a broken installation would. */
const STARTUP_EXIT_VARIABLE = "FAKE_PI_STARTUP_EXIT";
const STATE_ERROR_VARIABLE = "FAKE_PI_STATE_ERROR";
/** The environment variable that makes the fake linger past the end of its stdin. */
const STDIN_END_DELAY_VARIABLE = "FAKE_PI_STDIN_END_DELAY";

const directories: string[] = [];
const controllers: AbortController[] = [];

afterEach(() => {
	// Whatever a test left running is stopped, so a failing test never leaves a child behind.
	for (const controller of controllers.splice(0)) {
		controller.abort();
	}
	delete process.env[STARTUP_EXIT_VARIABLE];
	delete process.env[STATE_ERROR_VARIABLE];
	delete process.env[STDIN_END_DELAY_VARIABLE];
});

after(async () => {
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A test that fails instead of hanging when a child never ends. */
const test = (name: string, body: () => void | Promise<void>): void => {
	it(name, { timeout: TEST_TIMEOUT_MS }, body);
};

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-"));
	directories.push(dir);
	return dir;
}

/** A run directory with a workspace beside it, and an ask of that run. */
interface Setup {
	runDir: string;
	workspace: string;
	askDir: string;
	questionsDir: string;
	answersDir: string;
	notesDir: string;
	request: AskRequest;
}

/** An ask whose files go into a temporary run directory, with what a test changes on top. */
async function setup(ask: Partial<AskRequest> = {}, askId = "ask-1"): Promise<Setup> {
	const runDir = await temporary();
	const workspace = join(runDir, "workspace");
	await mkdir(workspace, { recursive: true });
	return {
		runDir,
		workspace,
		askDir: join(runDir, "asks", askId),
		questionsDir: join(runDir, "questions"),
		answersDir: join(runDir, "answers"),
		notesDir: join(runDir, "notes"),
		request: {
			runId: "wf-0123456789ab",
			askId,
			agentKey: AGENT_KEY,
			name: "reviewer",
			ordinal: 1,
			instructions: "Review the diff.",
			result: { kind: "text" },
			mcp: false,
			sessionDir: join(runDir, "sessions"),
			cwd: workspace,
			trusted: true,
			...ask,
		},
	};
}

/** A runner that starts the fake pi. */
function runner(overrides: RunnerOverrides = {}): SubagentRunner {
	return createSubagentRunner({ piCommand: FAKE_PI, pollMs: POLL_MS, ...overrides });
}

/** A controller a test can abort; it is aborted again when the test ends, should its ask still be running. */
function controlled(): AbortController {
	const controller = new AbortController();
	controllers.push(controller);
	return controller;
}

/** The events of one ask as they came in, and what a test reads from them. */
class Events {
	readonly all: AskEvent[] = [];

	readonly onEvent = (event: AskEvent): void => {
		this.all.push(event);
	};

	of(type: AskEvent["type"]): AskEvent[] {
		return this.all.filter((event) => event.type === type);
	}

	text(): string {
		return this.of("text")
			.map((event) => (event.type === "text" ? event.delta : ""))
			.join("");
	}

	usage(): AskOutcome["usage"] | undefined {
		const last = this.of("usage").at(-1);
		return last?.type === "usage" ? last.usage : undefined;
	}

	/** Resolves with the first event of a type, and fails when none comes in time. */
	async waitFor(type: AskEvent["type"]): Promise<AskEvent> {
		const deadline = Date.now() + WAIT_MS;
		while (this.of(type).length === 0) {
			if (Date.now() > deadline) {
				assert.fail(
					`no "${type}" event came within ${WAIT_MS} ms; the events were ${this.all.map((event) => event.type).join(", ")}`,
				);
			}
			await sleep(5);
		}
		return this.of(type)[0];
	}
}

/** Runs one ask to its end and returns its outcome with its events. */
async function askOnce(setup: Setup, overrides: RunnerOverrides = {}): Promise<{ outcome: AskOutcome; events: Events }> {
	const events = new Events();
	const outcome = await runner(overrides).ask(setup.request, events.onEvent, controlled().signal);
	return { outcome, events };
}

/** A test that succeeded: its outcome with the events stripped of what each test checks for itself. */
function succeeded(outcome: AskOutcome): Extract<AskOutcome, { ok: true }> {
	assert.ok(outcome.ok, `the ask was expected to succeed, but ended with ${JSON.stringify(outcome)}`);
	return outcome;
}

function failed(outcome: AskOutcome): Extract<AskOutcome, { ok: false }> {
	assert.equal(outcome.ok, false, `the ask was expected to fail, but ended with ${JSON.stringify(outcome)}`);
	return outcome;
}

/** The usage of a text ask that made no tool call, for as many assistant messages as the fake reported. */
function usageOf(turns: number): AskOutcome["usage"] {
	return {
		input: TURN_USAGE.input * turns,
		output: TURN_USAGE.output * turns,
		cacheRead: 0,
		cacheWrite: 0,
		cost: TURN_USAGE.cost * turns,
		turns,
		toolCalls: 0,
	};
}

/** The command line the child of an ask was started with, and the commands it was sent, as the fake recorded them. */
async function recorded(setup: Setup): Promise<{ argv: string[]; commands: Array<Record<string, unknown>> }> {
	const argv = JSON.parse(await readFile(join(setup.askDir, "argv.json"), "utf8")) as string[];
	const commands = (await readFile(join(setup.askDir, "commands.jsonl"), "utf8"))
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
	return { argv, commands };
}

/** Waits until the child of an ask was sent a command of a type, which says it is up and running. */
async function waitForCommand(setup: Setup, type: string): Promise<void> {
	const deadline = Date.now() + WAIT_MS;
	while (true) {
		const commands = await readFile(join(setup.askDir, "commands.jsonl"), "utf8")
			.then((text) => text.split("\n").filter((line) => line !== ""))
			.catch(() => [] as string[]);
		if (commands.some((line) => (JSON.parse(line) as { type?: string }).type === type)) {
			return;
		}
		if (Date.now() > deadline) {
			assert.fail(`the child was not sent a "${type}" command within ${WAIT_MS} ms`);
		}
		await sleep(5);
	}
}

/** The session file the fake pi named after the agent, which is the only one of its directory. */
async function onlySessionFile(context: Setup): Promise<string> {
	const directory = join(context.runDir, "sessions");
	const names = (await readdir(directory)).filter((name) => name.endsWith(".jsonl"));
	assert.equal(names.length, 1, `expected one session file in ${directory}, found ${names.join(", ")}`);
	return join(directory, names[0]);
}

/** A question event, with the record the driver is given. */
type QuestionEvent = Extract<AskEvent, { type: "question" }>;

/** Runs an ask that asks a question, answers it as soon as it is raised, and returns how the ask ended. */
async function askAnswering(
	context: Setup,
	answer = "Use main.",
	overrides: RunnerOverrides = {},
): Promise<{ outcome: AskOutcome; events: Events; question: QuestionEvent; instance: SubagentRunner }> {
	const events = new Events();
	const instance = runner(overrides);
	const pending = instance.ask(context.request, events.onEvent, controlled().signal);
	const question = (await events.waitFor("question")) as QuestionEvent;
	assert.equal(await instance.answer(context.request.askId, question.question.id, answer), true);
	return { outcome: await pending, events, question, instance };
}

describe("subagent runner: how a child is started", () => {
	test("starts one pi child per ask with the session directory and the session id of the agent on its command line", async () => {
		const context = await setup();
		const child = await runner().ask(context.request, () => {}, controlled().signal);
		succeeded(child);

		const { argv } = await recorded(context);

		assert.equal(argv[0], "--mode");
		assert.equal(argv[1], "rpc");
		assert.deepEqual(argv.slice(argv.indexOf("--session-dir"), argv.indexOf("--session-dir") + 2), [
			"--session-dir",
			join(context.runDir, "sessions"),
		]);
		assert.deepEqual(argv.slice(argv.indexOf("--session-id"), argv.indexOf("--session-id") + 2), ["--session-id", AGENT_KEY]);
	});

	test("gives the child the working tools of the settings and the two tools of the protocol", async () => {
		const context = await setup();

		await runner().ask(context.request, () => {}, controlled().signal);

		const { argv } = await recorded(context);
		assert.equal(argv[argv.indexOf("--tools") + 1], "read,bash,edit,write,grep,find,ls,workflow_result,workflow_ask");
	});

	test("gives the child the tools of an agent definition instead, without the tools the settings exclude", async () => {
		const context = await setup({ tools: ["grep", "read", "bash"] });
		const settings: WorkflowSettings = { ...DEFAULT_SETTINGS, childExcludeTools: ["bash"] };

		await runner({ settings }).ask(context.request, () => {}, controlled().signal);

		const { argv } = await recorded(context);
		assert.equal(argv[argv.indexOf("--tools") + 1], "grep,read,workflow_result,workflow_ask");
		assert.equal(argv[argv.indexOf("--exclude-tools") + 1], "bash");
	});

	test("starts the child of an agent definition that names no tool with the two tools of the protocol alone", async () => {
		const context = await setup({ tools: [] });

		succeeded(await runner().ask(context.request, () => {}, controlled().signal));

		const { argv } = await recorded(context);
		assert.equal(argv[argv.indexOf("--tools") + 1], "workflow_result,workflow_ask");
	});

	test("writes the files of the ask before the child starts, and the child reads its configuration from there", async () => {
		const context = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA }, maxToolCalls: 7, persona: "You are strict." });

		await runner().ask(context.request, () => {}, controlled().signal);

		const config = JSON.parse(await readFile(join(context.askDir, "config.json"), "utf8"));
		assert.equal(config.askId, "ask-1");
		assert.equal(config.agentKey, AGENT_KEY);
		assert.equal(config.maxToolCalls, 7);
		assert.equal(config.maxQuestions, 3);
		assert.deepEqual(config.result, { kind: "json", schema: OBJECT_SCHEMA });
		assert.equal(await readFile(join(context.askDir, "persona.md"), "utf8"), "You are strict.");
	});

	test("asks for the state of the child first and sends the prompt only once that was answered", async () => {
		const context = await setup({ instructions: "Review the diff.", result: { kind: "json", schema: OBJECT_SCHEMA } });

		await runner().ask(context.request, () => {}, controlled().signal);

		const { commands } = await recorded(context);
		assert.deepEqual(
			commands.map((command) => command.type),
			["get_state", "prompt"],
		);
		assert.equal(commands[0].id, "pi-subflow-state");
		assert.equal(commands[1].id, "pi-subflow-prompt");
		assert.equal(
			commands[1].message,
			"Review the diff.\n\nWhen you are done, submit your final answer by calling the `workflow_result` tool with the answer as its arguments; do not put the answer in your reply.",
		);
	});

	test("names the output file of an ask in the prompt, as the driver resolved it, and checks nothing itself", async () => {
		const context = await setup({
			instructions: "Review the diff. [fake:text:Report written.]",
			outputPath: "/workspace/docs/report.md",
		});

		const outcome = await runner().ask(context.request, () => {}, controlled().signal);

		const { commands } = await recorded(context);
		assert.equal(commands[0].type, "get_state");
		assert.equal(
			commands[1].message,
			"Review the diff. [fake:text:Report written.]\n\nWrite your full report to the file /workspace/docs/report.md and answer with a short summary of it.",
		);
		// The output file was never written: whether it exists is the driver's to check, so the reply is still returned.
		assert.equal(succeeded(outcome).value, "Report written.");
	});

	test("does not start a child for an ask that was cancelled before it began", async () => {
		const context = await setup();
		const controller = new AbortController();
		controller.abort();

		const outcome = await runner().ask(context.request, () => {}, controller.signal);

		assert.deepEqual(failed(outcome), {
			ok: false,
			code: "Cancelled",
			message: "The ask was cancelled before its subagent started.",
			usage: usageOf(0),
			touched: "none",
		});
		await assert.rejects(readFile(join(context.askDir, "argv.json"), "utf8"), { code: "ENOENT" });
	});

	test("puts the files of an ask where createAskDir says, and points the child at them", async () => {
		const context = await setup();
		const elsewhere = join(await temporary(), "elsewhere");
		const instance = runner();
		instance.createAskDir = () => elsewhere;

		const outcome = await instance.ask(context.request, () => {}, controlled().signal);

		succeeded(outcome);
		assert.deepEqual((await readdir(elsewhere)).sort(), ["argv.json", "commands.jsonl", "config.json", "stderr.log"]);
	});

	test("starts the child in the working directory of the ask", async () => {
		const context = await setup();

		await runner().ask(context.request, () => {}, controlled().signal);

		// The system reports a directory by its real path, where the temporary directory is reached through a link.
		const header = JSON.parse((await readFile(await onlySessionFile(context), "utf8")).split("\n")[0]);
		assert.equal(header.cwd, await realpath(context.workspace));
	});
});

describe("subagent runner: a text reply", () => {
	test("returns the final reply as the value with the usage the child reported", async () => {
		const context = await setup({ instructions: "Review. [fake:text:It looks good.]" });

		const { outcome, events } = await askOnce(context);

		const reply = succeeded(outcome);
		assert.equal(reply.value, "It looks good.");
		assert.equal(reply.text, "It looks good.");
		assert.deepEqual(reply.usage, usageOf(1));
		assert.equal(reply.touched, "none");
		assert.deepEqual(events.usage(), usageOf(1));
	});

	test("reports the session file of the agent relative to the run directory", async () => {
		const context = await setup();

		const reply = succeeded((await askOnce(context)).outcome);

		assert.match(reply.sessionFile, /^sessions\/[0-9]+_n-reviewer-2d70999a\.jsonl$/);
		assert.equal(await onlySessionFile(context), join(context.runDir, reply.sessionFile));
	});

	test("streams the text of the reply as deltas while it arrives", async () => {
		const context = await setup({ instructions: "[fake:text:Hello world]" });

		const { events } = await askOnce(context);

		// The fake reports its text as two deltas, cut at the middle of the text.
		assert.deepEqual(
			events.of("text").map((event) => (event.type === "text" ? event.delta : "")),
			["Hello", " world"],
		);
		assert.equal(events.text(), "Hello world");
	});

	test("reports the tail of what the subagent thinks and of what it writes, once it makes no tool call", async () => {
		const context = await setup({
			instructions: "[fake:thinking:Let me look at the diff first.:I will read src/a.ts and then fix the test.]",
		});

		const { events } = await askOnce(context);

		const writing = events.of("writing").flatMap((event) => (event.type === "writing" ? [event] : []));
		assert.deepEqual([...new Set(writing.map((event) => event.kind))], ["thinking", "text"]);
		assert.equal(
			writing.filter((event) => event.kind === "thinking").at(-1)?.tail,
			"Let me look at the diff first.",
			"the whole thought is the last tail of its kind",
		);
		assert.equal(writing.filter((event) => event.kind === "text").at(-1)?.tail, "I will read src/a.ts and then fix the test.");
	});

	test("reports a long stream of text in steps of forty characters, not once per delta", async () => {
		// Six deltas of ten characters: the first reports the tail, the fifth is the first to reach the step.
		const text = "abcdefghij".repeat(6);
		const context = await setup({ instructions: `[fake:stream:${text}]` });

		const { events } = await askOnce(context);

		const tails = events.of("writing").flatMap((event) => (event.type === "writing" ? [event.tail] : []));
		assert.deepEqual(
			tails.map((tail) => tail.length),
			[10, 50, 60],
			"one report for the first delta, one once forty characters gathered, and the end of the block",
		);
		assert.equal(tails.at(-1), text);
	});

	test("starts the tail of a later reply on its own, never on top of the one before it", async () => {
		const context = await setup({
			instructions: `[fake:stream:${"one ".repeat(6).trim()}] [fake:stream:${"two ".repeat(6).trim()}] [fake:tool:read:{"path":"a.ts"}] [fake:stream:${"three ".repeat(6).trim()}]`,
		});

		const { events } = await askOnce(context);

		const tails = events.of("writing").flatMap((event) => (event.type === "writing" ? [event.tail] : []));
		// Two reports of the first reply, two of the one behind it, and two of the one behind the tool call.
		assert.deepEqual(tails.slice(2, 4), ["two two tw", "two two two two two two"]);
		assert.deepEqual(tails.slice(4), ["three thre", "three three three three three three"]);
		assert.equal(
			tails.slice(2).some((tail) => tail.includes("one")),
			false,
			"no tail of a later reply carries the one before it",
		);
	});

	test("adds up the usage of every assistant message, across the turns of the ask", async () => {
		const context = await setup({ instructions: "[fake:text:first] [fake:text:second] [fake:text:third]" });

		const reply = succeeded((await askOnce(context)).outcome);

		assert.deepEqual(reply.usage, usageOf(3));
		assert.equal(reply.value, "third");
	});

	test("takes the text of the last assistant message that made no tool call as the reply", async () => {
		const context = await setup({
			instructions: '[fake:text:Let me look.] [fake:tool:read:{"path":"a.ts"}] [fake:text:Found it.]',
		});

		const reply = succeeded((await askOnce(context)).outcome);

		assert.equal(reply.value, "Found it.");
		assert.equal(reply.usage.turns, 3);
	});

	test("reports a tool call as the activity of the ask, as the tool and what it works on", async () => {
		const context = await setup({
			instructions: '[fake:tool:bash:{"command":"npm test --silent"}] [fake:tool:read:{"path":"src/a.ts"}] [fake:text:done]',
		});

		const { events } = await askOnce(context);

		assert.deepEqual(
			events.of("activity").map((event) => (event.type === "activity" ? event.activity : "")),
			["bash npm test --silent", "read src/a.ts"],
		);
	});

	test("puts a tool call on one line, however its argument was written, and never shows more than a short start of it", async () => {
		const context = await setup({
			instructions: `[fake:tool:bash:{"command":"npm   test\\n  --silent"}] [fake:tool:bash:{"command":"${"x".repeat(200)}"}] [fake:text:done]`,
		});

		const { events } = await askOnce(context);
		const activities = events.of("activity").map((event) => (event.type === "activity" ? event.activity : ""));

		assert.equal(activities[0], "bash npm test --silent");
		assert.equal(activities[1].length, 120);
		assert.equal(activities[1].endsWith("…"), true);
		assert.equal(activities[1].startsWith("bash xxxxxxxx"), true);
	});

	test("counts a tool call of a working tool, and says the ask read the workspace for a tool that only reads", async () => {
		const context = await setup({
			instructions:
				'[fake:tool:read:{"path":"a.ts"}] [fake:tool:grep:{"pattern":"todo"}] [fake:tool:find:{"pattern":"*.ts"}] [fake:text:done]',
		});

		const { outcome, events } = await askOnce(context);
		const reply = succeeded(outcome);

		assert.equal(reply.usage.toolCalls, 3);
		assert.equal(reply.touched, "read");
		assert.deepEqual(
			events.of("touched").map((event) => (event.type === "touched" ? event.touched : "")),
			["read"],
		);
	});

	test("says the ask wrote to the workspace for a tool that changes anything, and keeps that once it is said", async () => {
		const context = await setup({
			instructions:
				'[fake:tool:bash:{"command":"npm test"}] [fake:tool:read:{"path":"a.ts"}] [fake:tool:edit:{"path":"a.ts"}] [fake:text:done]',
		});

		const { outcome, events } = await askOnce(context);

		assert.equal(succeeded(outcome).touched, "write");
		assert.deepEqual(
			events.of("touched").map((event) => (event.type === "touched" ? event.touched : "")),
			["write"],
		);
	});

	test("counts a call of a tool it has never heard of as a write", async () => {
		const context = await setup({ instructions: '[fake:tool:mcp__server__tool:{"query":"x"}] [fake:text:done]' });

		const reply = succeeded((await askOnce(context)).outcome);

		assert.equal(reply.touched, "write");
		assert.equal(reply.usage.toolCalls, 1);
	});

	test("never counts a call of one of the two protocol tools, and never lets one decide what the ask touched", async () => {
		const context = await setup({ instructions: "[fake:question:Which?] [fake:note:Just so you know.] [fake:text:done]" });

		const { outcome, events } = await askAnswering(context);
		const reply = succeeded(outcome);

		assert.equal(reply.usage.toolCalls, 0);
		assert.equal(reply.touched, "none");
		assert.equal(events.of("touched").length, 0);
		assert.deepEqual(
			events.of("activity").map((event) => (event.type === "activity" ? event.activity : "")),
			['workflow_ask {"question":"Which?","blocking":true}', 'workflow_ask {"question":"Just so you know.","blocking":false}'],
		);
	});
});

describe("subagent runner: a typed result", () => {
	test("returns what the subagent submitted through workflow_result, whatever the abort that follows says", async () => {
		const context = await setup({
			result: { kind: "json", schema: OBJECT_SCHEMA },
			instructions: '[fake:result:{"verdict":"reject","blockers":["race"]}]',
		});

		const { outcome, events } = await askOnce(context);
		const reply = succeeded(outcome);

		assert.deepEqual(reply.value, { verdict: "reject", blockers: ["race"] });
		assert.equal(reply.text, "");
		assert.equal(reply.touched, "none");
		assert.deepEqual(
			events.of("activity").map((event) => (event.type === "activity" ? event.activity : "")),
			['workflow_result {"verdict":"reject","blockers":["race"]}'],
		);
	});

	test("reads the answer the child left in result.json for a schema that is not an object, already out from behind its value property", async () => {
		const context = await setup({
			result: { kind: "json", schema: ARRAY_SCHEMA },
			instructions: '[fake:result:{"value":["a","b"]}]',
		});

		assert.deepEqual(succeeded((await askOnce(context)).outcome).value, ["a", "b"]);
	});

	test("reads the reply as JSON when nothing was submitted and the reply is JSON", async () => {
		const context = await setup({
			result: { kind: "json", schema: OBJECT_SCHEMA },
			instructions: '[fake:text:{"verdict":"approve","blockers":[]}]',
		});

		const reply = succeeded((await askOnce(context)).outcome);

		assert.deepEqual(reply.value, { verdict: "approve", blockers: [] });
		assert.equal(reply.text, '{"verdict":"approve","blockers":[]}');
	});

	test("strips a code fence around the reply before reading it, with its language tag on a line of its own", async () => {
		const context = await setup({
			result: { kind: "json", schema: OBJECT_SCHEMA },
			instructions: '[fake:text:```json\n{"verdict":"approve"}\n```]',
		});

		assert.deepEqual(succeeded((await askOnce(context)).outcome).value, { verdict: "approve" });
	});

	test("strips a code fence whose language tag shares its line with the JSON", async () => {
		const context = await setup({
			result: { kind: "json", schema: OBJECT_SCHEMA },
			instructions: '[fake:text:```json{"verdict":"approve"}```]',
		});

		assert.deepEqual(succeeded((await askOnce(context)).outcome).value, { verdict: "approve" });
	});

	test("does not mistake a reply that is fenced but not JSON for an answer", async () => {
		const context = await setup({
			result: { kind: "json", schema: OBJECT_SCHEMA },
			instructions: "[fake:text:```json\nnot json\n```]",
		});

		assert.equal(failed((await askOnce(context)).outcome).code, "ResultValidation");
	});

	test("reads a reply that is not an object from behind its value property too", async () => {
		// The reply is an array, not the object a call of the tool would have been, and it matches the schema.
		const context = await setup({ result: { kind: "json", schema: ARRAY_SCHEMA }, instructions: '[fake:text:["a","b"]]' });

		assert.deepEqual(succeeded((await askOnce(context)).outcome).value, ["a", "b"]);
	});

	test("fails with ResultValidation carrying the reply when nothing was submitted and the reply is not JSON", async () => {
		const context = await setup({
			result: { kind: "json", schema: OBJECT_SCHEMA },
			instructions: "[fake:text:I could not decide.]",
		});

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		assert.equal(
			outcome.message,
			"The subagent settled without submitting an answer of the requested type, and its reply is not JSON:\nI could not decide.",
		);
		assert.deepEqual(outcome.usage, usageOf(1));
	});

	test("fails with ResultValidation when the subagent settles having submitted nothing and said nothing", async () => {
		const context = await setup({
			result: { kind: "json", schema: OBJECT_SCHEMA },
			instructions: '[fake:tool:read:{"path":"a.ts"}]',
		});

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		assert.equal(outcome.message, "The subagent settled without submitting an answer of the requested type and without a reply.");
		assert.equal(outcome.touched, "read");
	});

	test("does not read the result an earlier attempt of the same ask left on disk", async () => {
		const context = await setup({ result: { kind: "json", schema: OBJECT_SCHEMA }, instructions: "[fake:text:I am not done.]" });
		await mkdir(context.askDir, { recursive: true });
		await writeFile(join(context.askDir, "result.json"), '{"verdict":"approve"}', "utf8");

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		await assert.rejects(readFile(join(context.askDir, "result.json"), "utf8"), { code: "ENOENT" });
	});

	test("returns the answer a child submitted before its own time limit ended it: the answer outranks the stop", async () => {
		// The child puts the answer in result.json and never settles; the time limit of the ask ends it.
		const context = await setup({
			result: { kind: "json", schema: OBJECT_SCHEMA },
			instructions: '[fake:result-hang:{"verdict":"approve"}]',
			timeoutMs: 400,
		});

		const reply = succeeded((await askOnce(context)).outcome);

		assert.deepEqual(reply.value, { verdict: "approve" });
	});
});

describe("subagent runner: a typed answer that no schema allows", () => {
	/**
	 * The schemas of a compiled goal run: reference 0 is the plan the planner is asked for, 1 the
	 * typed string answer of a worker, 2 the verdict the verifier returns. A malformed answer of the
	 * plan or of the verdict would once have reached the script and tripped it; now it fails the ask
	 * at the runner.
	 */
	async function goalSchemas(): Promise<{ plan: unknown; verdict: unknown }> {
		const compiled = await compileScript(
			{ text: synthesizeGoalScript("Make the coupon test pass.", 2), path: "/virtual/goal.ts" },
			"run",
		);
		assert.ok(compiled.ok, JSON.stringify(compiled.ok ? [] : compiled.diagnostics));
		const [plan, , verdict] = Object.values(compiled.script.schemas);
		return { plan, verdict };
	}

	test("rejects a null answer submitted for the plan, on the primary result.json path", async () => {
		const { plan } = await goalSchemas();
		const context = await setup({ result: { kind: "json", schema: plan }, instructions: "[fake:result:null]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		assert.equal(outcome.message, "The answer did not match the schema: expected object; found null.");
	});

	test("rejects a plan whose tasks are not an array", async () => {
		const { plan } = await goalSchemas();
		const context = await setup({
			result: { kind: "json", schema: plan },
			instructions: '[fake:result:{"tasks":"write the module","criteria":[]}]',
		});

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		assert.match(outcome.message, /The answer did not match the schema/);
		assert.match(outcome.message, /tasks: expected array/);
	});

	test("rejects a task of the plan that is missing its fields", async () => {
		const { plan } = await goalSchemas();
		const context = await setup({
			result: { kind: "json", schema: plan },
			instructions: '[fake:result:{"tasks":[{"title":"only a title"}],"criteria":[{"name":"c","check":"c"}]}]',
		});

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		assert.match(outcome.message, /tasks\[0\]\.detail/);
	});

	test("rejects a null verdict printed in the reply, which parses but is no verdict", async () => {
		const { verdict } = await goalSchemas();
		const context = await setup({ result: { kind: "json", schema: verdict }, instructions: "[fake:text:null]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		assert.equal(outcome.message, "The answer did not match the schema: expected object; found null.");
	});

	test("rejects a verdict whose results are not an array", async () => {
		const { verdict } = await goalSchemas();
		const context = await setup({
			result: { kind: "json", schema: verdict },
			instructions: '[fake:text:{"pass":true,"results":"none"}]',
		});

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		assert.match(outcome.message, /results: expected array/);
	});

	test("rejects a result of the verdict that is missing its name or its pass", async () => {
		const { verdict } = await goalSchemas();
		const context = await setup({
			result: { kind: "json", schema: verdict },
			instructions: '[fake:text:{"pass":true,"results":[{"name":"tests pass"}]}]',
		});

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ResultValidation");
		assert.match(outcome.message, /results\[0\]\.pass/);
	});
});

describe("subagent runner: questions and notes", () => {
	test("raises a question the subagent asked as one event that carries the record of it", async () => {
		const context = await setup({ instructions: "[fake:question:Which branch should I rebase onto?] [fake:text:done]" });

		const { outcome, events, question } = await askAnswering(context);
		succeeded(outcome);

		// The runner looked many times while the question was on disk, at 20 ms a look.
		assert.equal(events.of("question").length, 1);
		assert.deepEqual(question.question, {
			id: question.question.id,
			askId: "ask-1",
			agent: AGENT_KEY,
			question: "Which branch should I rebase onto?",
			evidence: "",
			askedAt: question.question.askedAt,
		});
		assert.match(question.question.id, /^q-[0-9a-f]{12}$/);
		assert.equal(typeof question.question.askedAt, "number");
	});

	test("passes the answer to the child as a file named after the question, and the child goes on with it", async () => {
		const context = await setup({ instructions: "[fake:steer] [fake:question:Which branch?] [fake:text:done]" });

		const { outcome, question } = await askAnswering(context, "Use main.");
		const answer = JSON.parse(await readFile(join(context.answersDir, `${question.question.id}.json`), "utf8"));

		assert.equal(succeeded(outcome).value, "done\nAnswered: Use main.");
		assert.equal(answer.id, question.question.id);
		assert.equal(answer.answer, "Use main.");
		assert.equal(typeof answer.answeredAt, "number");
	});

	test("returns false from answer for an ask that is not running", async () => {
		const context = await setup();
		const instance = runner();

		assert.equal(await instance.answer("ask-none", "q-0123456789ab", "nobody asked"), false);
		await instance.ask(context.request, () => {}, controlled().signal);
		assert.equal(await instance.answer("ask-1", "q-0123456789ab", "too late"), false);
		assert.deepEqual(await readdir(context.answersDir), []);
	});

	test("refuses an answer whose id is not an id, so that an answer can never land outside the answers directory", async () => {
		const context = await setup({ instructions: "[fake:question:Which?] [fake:text:done]" });
		const events = new Events();
		const instance = runner();
		const pending = instance.ask(context.request, events.onEvent, controlled().signal);
		const question = (await events.waitFor("question")) as QuestionEvent;

		for (const id of ["../escaped", "..", "a/b", "", ".hidden", "x".repeat(200), "q-1 "]) {
			assert.equal(await instance.answer("ask-1", id, "no"), false, JSON.stringify(id));
		}
		assert.equal(await instance.answer("ask-1", question.question.id, "yes"), true);
		succeeded(await pending);

		// The one answer that was accepted is the one file in the directory, and nothing was written outside it.
		assert.deepEqual((await readdir(context.answersDir)).sort(), [`${question.question.id}.json`]);
		await assert.rejects(readFile(join(context.runDir, "escaped.json"), "utf8"), { code: "ENOENT" });
	});

	test("raises a note as one event for the log, and no question for it", async () => {
		const context = await setup({ instructions: "[fake:note:Skipping the flaky test.] [fake:text:done]" });

		const { outcome, events } = await askOnce(context);
		succeeded(outcome);

		assert.equal(events.of("question").length, 0);
		assert.deepEqual(
			events.of("note").map((event) => (event.type === "note" ? [event.agent, event.message] : [])),
			[[AGENT_KEY, "Skipping the flaky test."]],
		);
		assert.equal((await readdir(context.notesDir)).length, 1);
	});

	test("raises a note the child left among its last calls, which a look scheduled before it could have missed", async () => {
		const context = await setup({ instructions: "[fake:text:first] [fake:note:last thing] [fake:text:done]" });

		const { outcome, events } = await askOnce(context);
		succeeded(outcome);

		assert.equal(events.of("note").length, 1);
	});

	test("does not raise a question that belongs to another ask of the run", async () => {
		const context = await setup({ instructions: "[fake:wait:300] [fake:text:done]" });
		const events = new Events();
		const pending = runner().ask(context.request, events.onEvent, controlled().signal);
		await waitForCommand(context, "prompt");
		await writeFile(
			join(context.questionsDir, "q-other00000000.json"),
			JSON.stringify({
				id: "q-other00000000",
				askId: "ask-2",
				agent: "someone",
				question: "theirs, not ours",
				evidence: "",
				askedAt: 1,
			}),
		);

		succeeded(await pending);

		assert.equal(events.of("question").length, 0);
	});

	test("does not raise again a question an earlier attempt of the same ask left unanswered", async () => {
		const context = await setup({ instructions: "[fake:wait:200] [fake:text:done]" });
		await mkdir(context.questionsDir, { recursive: true });
		await writeFile(
			join(context.questionsDir, "q-stale00000000.json"),
			JSON.stringify({
				id: "q-stale00000000",
				askId: "ask-1",
				agent: AGENT_KEY,
				question: "asked before the pause",
				evidence: "",
				askedAt: 1,
			}),
		);
		const events = new Events();

		succeeded(await runner().ask(context.request, events.onEvent, controlled().signal));

		assert.equal(events.of("question").length, 0);
	});
});

describe("subagent runner: steering", () => {
	test("delivers a steering message to the running child", async () => {
		const context = await setup({ instructions: "[fake:steer] [fake:wait:300] [fake:text:done]" });
		const instance = runner();
		const pending = instance.ask(context.request, () => {}, controlled().signal);
		await waitForCommand(context, "prompt");

		assert.equal(await instance.steer("ask-1", "Use the main branch.", "steer"), true);
		assert.equal(succeeded(await pending).value, "done\nSteered: Use the main branch.");
		assert.deepEqual(
			(await recorded(context)).commands.map((command) => command.type),
			["get_state", "prompt", "steer"],
		);
	});

	test("delivers a follow-up message as a follow-up command", async () => {
		const context = await setup({ instructions: "[fake:steer] [fake:wait:300] [fake:text:done]" });
		const instance = runner();
		const pending = instance.ask(context.request, () => {}, controlled().signal);
		await waitForCommand(context, "prompt");

		assert.equal(await instance.steer("ask-1", "Then run the linter.", "follow_up"), true);
		assert.equal(succeeded(await pending).value, "done\nSteered: Then run the linter.");
		assert.deepEqual(
			(await recorded(context)).commands.map((command) => command.type),
			["get_state", "prompt", "follow_up"],
		);
	});

	test("returns false while no ask of that id is running, so that the driver holds the message for the next ask", async () => {
		const context = await setup({ instructions: "[fake:steer] [fake:wait:300] [fake:text:done]" });
		const instance = runner();
		const pending = instance.ask(context.request, () => {}, controlled().signal);

		// The child of the ask is not started yet, and later the ask is over.
		assert.equal(await instance.steer("ask-1", "too early", "steer"), false);
		await waitForCommand(context, "prompt");
		assert.equal(await instance.steer("ask-1", "in time", "steer"), true);
		assert.equal(succeeded(await pending).value, "done\nSteered: in time");
		assert.equal(await instance.steer("ask-1", "too late", "steer"), false);
		assert.equal(await instance.steer("ask-none", "nobody there", "steer"), false);
	});

	test("answers a steer with false while the child of the ask is inside the grace its abort was given", async () => {
		const context = await setup({ instructions: "[fake:hang:ignore-abort]" });
		const events = new Events();
		const instance = runner();
		const controller = controlled();
		const pending = instance.ask(context.request, events.onEvent, controller.signal);
		await events.waitFor("text");

		// The runner has told the child to end and is waiting out its grace: the abort has gone out,
		// the signals are armed, and no run of the child will take a message any more. A steer that is
		// written into the stdin of such a child is one the caller would be told landed, while nobody
		// would ever act on it, so the runner refuses it as it refuses a child that is gone.
		controller.abort();
		assert.equal(await instance.steer(context.request.askId, "nobody acts on this", "steer"), false);
		assert.equal(await instance.answer(context.request.askId, "q-late", "nor this"), false);

		assert.equal(failed(await pending).code, "Cancelled");
		// Nothing reached the child past the abort: the steer and the answer were refused, not written.
		assert.deepEqual(
			(await recorded(context)).commands.map((command) => command.type),
			["get_state", "prompt", "abort"],
		);
	});
});

/** A retry of the provider as pi reports it on stdout. */
const RETRY = (message: string): string =>
	`{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"${message}"}`;

describe("subagent runner: abort and time limit", () => {
	test("ends a running ask as Cancelled when its signal is aborted, and hands back what the child reported until then", async () => {
		const context = await setup({ instructions: '[fake:tool:edit:{"path":"a.ts"}] [fake:hang]' });
		const events = new Events();
		const controller = controlled();
		const pending = runner().ask(context.request, events.onEvent, controller.signal);
		await events.waitFor("usage");
		await events.waitFor("text");

		controller.abort();

		assert.deepEqual(failed(await pending), {
			ok: false,
			code: "Cancelled",
			message: "The ask was cancelled and its subagent was stopped.",
			usage: { ...usageOf(2), toolCalls: 1 },
			touched: "write",
		});
		assert.equal(events.text(), "working");
	});

	test("ends an ask as Cancelled even when its child ignores the abort command, by stopping it with SIGTERM after two seconds", async () => {
		const context = await setup({ instructions: "[fake:hang:ignore-abort]" });
		const events = new Events();
		const controller = controlled();
		const pending = runner().ask(context.request, events.onEvent, controller.signal);
		await events.waitFor("text");

		const abortedAt = Date.now();
		controller.abort();
		const outcome = failed(await pending);
		const elapsed = Date.now() - abortedAt;

		assert.equal(outcome.code, "Cancelled");
		assert.equal(elapsed >= 1_900, true, `the child was stopped after ${elapsed} ms, not after the two-second grace`);
		assert.deepEqual(outcome.usage, usageOf(1));
	});

	test("ends an ask as BudgetExceeded when it runs out of time, with what the child reported until then", async () => {
		const context = await setup({ instructions: '[fake:tool:read:{"path":"a.ts"}] [fake:hang]', timeoutMs: 150 });

		const { outcome, events } = await askOnce(context);

		assert.deepEqual(failed(outcome), {
			ok: false,
			code: "BudgetExceeded",
			message: "The ask ran out of time: its limit is 150 ms, and its subagent was stopped.",
			usage: { ...usageOf(2), toolCalls: 1 },
			touched: "read",
		});
		assert.equal(events.text(), "working");
	});

	test("does not end an ask that settles inside its time limit", async () => {
		const context = await setup({ instructions: "[fake:text:in time]", timeoutMs: 10_000 });

		assert.equal(succeeded((await askOnce(context)).outcome).value, "in time");
	});

	test("takes a time limit of zero as no limit", async () => {
		const context = await setup({ instructions: "[fake:text:no limit]", timeoutMs: 0 });

		assert.equal(succeeded((await askOnce(context)).outcome).value, "no limit");
	});

	test("looks for a question every half a second unless told otherwise", () => {
		assert.equal(QUESTION_POLL_MS, 500);
	});

	test("gives a child thirty seconds for its state and thirty for its answer to the prompt, unless told otherwise", () => {
		assert.equal(STARTUP_TIMEOUT_MS, 30_000);
	});
});

describe("subagent runner: the tail of a stopped child", () => {
	test("escalates to SIGKILL a child that ignores the abort command and SIGTERM, and still ends the ask as Cancelled", async () => {
		const context = await setup({ instructions: "[fake:hang:ignore-abort:ignore-signals]" });
		const events = new Events();
		const controller = controlled();
		const pending = runner().ask(context.request, events.onEvent, controller.signal);
		await events.waitFor("text");

		const abortedAt = Date.now();
		controller.abort();
		const outcome = failed(await pending);
		const elapsed = Date.now() - abortedAt;

		assert.equal(outcome.code, "Cancelled");
		assert.equal(outcome.message, "The ask was cancelled and its subagent was stopped.");
		assert.deepEqual(outcome.usage, usageOf(1));
		// Only the whole abort ladder reaches this far: the abort command is swallowed, the SIGTERM two
		// seconds later is ignored, and the SIGKILL five seconds after that is what finally ends the child.
		assert.equal(elapsed >= 6_900, true, `the child was force-killed after ${elapsed} ms, not after the two graces together`);
		// The child noted the SIGTERM it ignored, which says the escalation went through its middle step.
		const signals = (await readFile(join(context.askDir, "signals.jsonl"), "utf8"))
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => (JSON.parse(line) as { signal: string }).signal);
		assert.deepEqual(signals, ["SIGTERM"]);
		// The abort was the last command the child was sent; the signals did the rest.
		assert.deepEqual(
			(await recorded(context)).commands.map((command) => command.type),
			["get_state", "prompt", "abort"],
		);
	});

	test("answers a message for a child whose stdin pipe is already closed with false, and settles the ask as AgentFailed", async () => {
		process.env[STATE_ERROR_VARIABLE] = "No model selected.";
		process.env[STDIN_END_DELAY_VARIABLE] = "800";
		const context = await setup();
		const instance = runner();
		const pending = instance.ask(context.request, () => {}, controlled().signal);
		await waitForCommand(context, "get_state");
		// The refusal of the state request has the runner close its end of the stdin pipe, while the child
		// itself lingers past the end: the ask is still live, and the pipe of the ask is not. The end is
		// waited for, for only once the child saw it is the pipe of the runner surely closed already.
		const stdinEndSeen = join(context.askDir, "stdin-end.json");
		const deadline = Date.now() + WAIT_MS;
		while ((await readFile(stdinEndSeen, "utf8").catch(() => null)) === null) {
			if (Date.now() > deadline) {
				assert.fail(`the child never noted the end of its stdin within ${WAIT_MS} ms`);
			}
			await sleep(5);
		}

		assert.equal(await instance.steer(context.request.askId, "nobody reads this", "steer"), false);

		// The message reached for a dead pipe and no crash came of it: the ask ends the way a child that
		// would not report its state always ends.
		const outcome = failed(await pending);
		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /pi did not report its state: No model selected\./);
	});

	test("keeps the first stop of an ask: a time limit that runs out on a child already stopped changes nothing", async () => {
		const context = await setup({ instructions: "[fake:hang:ignore-abort]", timeoutMs: 300 });
		const events = new Events();
		const controller = controlled();
		const pending = runner().ask(context.request, events.onEvent, controller.signal);
		await events.waitFor("text");

		const abortedAt = Date.now();
		controller.abort();
		const outcome = failed(await pending);
		const elapsed = Date.now() - abortedAt;

		// The cancellation was there first, so the time limit of 300 ms is turned away, and the SIGTERM of the
		// two-second grace is what ends the child.
		assert.equal(outcome.code, "Cancelled");
		assert.equal(outcome.message, "The ask was cancelled and its subagent was stopped.");
		assert.equal(elapsed >= 1_900, true, `the child was stopped after ${elapsed} ms, not after the two-second grace`);
	});

	test("aborts a child whose signal was aborted while the ask was still being prepared", async () => {
		const context = await setup();
		const controller = controlled();
		const instance = runner();
		const pending = instance.ask(context.request, () => {}, controller.signal);
		// The abort lands while the ask waits for its directories, before a child exists and before the runner
		// listens for the signal; the runner notices it itself once the child is up.
		controller.abort();

		assert.equal(failed(await pending).code, "Cancelled");
		// The child was told to abort as soon as it was asked for its state, and before it was given the prompt.
		assert.deepEqual(
			(await recorded(context)).commands.map((command) => command.type),
			["get_state", "abort", "prompt"],
		);
	});
});

describe("subagent runner: failures", () => {
	test("reports a child that exited before its run settled as AgentFailed, with its exit code and the end of what it wrote to stderr", async () => {
		const context = await setup({ instructions: "[fake:stderr:Error: no such model] [fake:exit:3]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.equal(
			outcome.message,
			"The subagent ended before its run settled: it exited with code 3.\nWhat the subagent last wrote to stderr:\nError: no such model",
		);
		assert.deepEqual(outcome.usage, usageOf(0));
	});

	test("reports a child that was killed by a signal before its run settled as AgentFailed, naming the signal", async () => {
		const context = await setup({ instructions: "[fake:stderr:FATAL ERROR: heap out of memory] [fake:signal:SIGKILL]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.equal(
			outcome.message,
			"The subagent ended before its run settled: it was killed by SIGKILL.\nWhat the subagent last wrote to stderr:\nFATAL ERROR: heap out of memory",
		);
	});

	test("writes what the child wrote to stderr, its end, to stderr.log of the ask", async () => {
		const context = await setup({ instructions: "[fake:stderr:first line] [fake:stderr:last line] [fake:text:done]" });

		await askOnce(context);

		assert.equal(await readFile(join(context.askDir, "stderr.log"), "utf8"), "first line\nlast line\n");
	});

	test("keeps no more than the last 64 KiB of what the child wrote to stderr", async () => {
		const line = (n: number): string => `[fake:stderr:${"x".repeat(19_990)} line ${n}]`;
		// The five lines are about 100 KiB, more than a pipe takes at once, and the exit of the fake
		// drops the writes that have not left it yet, which once cut line 5 off the tail. The wait
		// lets the child hand every write to the pipe before `[fake:exit:1]` ends it.
		const context = await setup({
			instructions: `${line(1)} ${line(2)} ${line(3)} ${line(4)} ${line(5)} [fake:wait:200] [fake:exit:1]`,
		});

		const outcome = failed((await askOnce(context)).outcome);
		const log = await readFile(join(context.askDir, "stderr.log"), "utf8");

		assert.equal(log.length, 64 * 1024);
		assert.equal(log.endsWith(" line 5\n"), true);
		assert.equal(log.includes("line 1"), false);
		assert.equal(outcome.message.endsWith(" line 5"), true);
	});

	test("reports a child that exited before it answered the state request as AgentFailed", async () => {
		process.env[STARTUP_EXIT_VARIABLE] = "7";
		const context = await setup();

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /exited with code 7/);
		assert.match(outcome.message, /exiting at startup/);
	});

	test("reports a child whose executable cannot be started as AgentFailed", async () => {
		const context = await setup();

		const outcome = failed((await askOnce(context, { piCommand: ["/no/such/pi-binary"] })).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /could not be started: .*ENOENT/);
	});

	test("reports a command the node child_process itself refuses as AgentFailed", async () => {
		const context = await setup();

		const outcome = failed((await askOnce(context, { piCommand: [undefined as unknown as string] })).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /could not be started: The "file" argument must be of type string/);
	});

	test("reports a child that would not report its state as AgentFailed, and sends it no prompt", async () => {
		process.env[STATE_ERROR_VARIABLE] = "No model selected.";
		const context = await setup();

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /pi did not report its state: No model selected\./);
		assert.deepEqual(
			(await recorded(context)).commands.map((command) => command.type),
			["get_state"],
		);
	});

	test("reports a prompt the child would not take as AgentFailed", async () => {
		const context = await setup({ instructions: "[fake:reject:No model selected.]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /pi did not take the prompt: No model selected\./);
	});

	test("reports a prompt the child handled without starting a run as AgentFailed", async () => {
		const context = await setup({ instructions: "[fake:handled]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /handled the prompt without starting a run/);
	});

	test("ends an ask whose run stopped with a provider error that a retry cannot fix as ProviderError", async () => {
		const context = await setup({ instructions: "[fake:error:401 Incorrect API key provided]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "ProviderError");
		assert.equal(outcome.message, "401 Incorrect API key provided");
		assert.deepEqual(outcome.usage, usageOf(1));
	});

	test("ends an ask whose run stopped with a provider error that a retry may fix as Transient", async () => {
		const context = await setup({ instructions: "[fake:error:529 overloaded]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "Transient");
		assert.equal(outcome.message, "529 overloaded");
	});

	test("ends an ask whose run was aborted by something other than the runner as Cancelled", async () => {
		const context = await setup({ instructions: "[fake:aborted]" });

		const outcome = failed((await askOnce(context)).outcome);

		assert.equal(outcome.code, "Cancelled");
		assert.equal(outcome.message, "The run of the subagent was aborted before it finished.");
		assert.deepEqual(outcome.usage, usageOf(1));
	});

	test("fails an ask whose listener throws, instead of letting that reach the session, and stops its child", async () => {
		const context = await setup({ instructions: "[fake:hang]" });
		const seen: AskEvent[] = [];

		const outcome = await runner().ask(
			context.request,
			(event) => {
				seen.push(event);
				throw new Error("the driver could not record that");
			},
			controlled().signal,
		);

		assert.equal(failed(outcome).code, "AgentFailed");
		assert.match(failed(outcome).message, /failed in a listener of its events: the driver could not record that/);
		// The listener was not called again after it threw, and the child was stopped all the same.
		assert.equal(seen.length, 1);
	});
});

describe("subagent runner: reading what the child writes", () => {
	test("ignores a line on stdout that is not a record, and keeps it with the stderr", async () => {
		const context = await setup({ instructions: "[fake:noise:this is not a record] [fake:text:done]" });

		const { outcome, events } = await askOnce(context);

		assert.equal(succeeded(outcome).value, "done");
		assert.equal(
			events.all.every((event) => event.type !== "waiting-provider"),
			true,
		);
		assert.equal(await readFile(join(context.askDir, "stderr.log"), "utf8"), "this is not a record\n");
	});

	test("reads a record that ends with a carriage return and a line feed", async () => {
		const context = await setup({ instructions: `[fake:crlf:${RETRY("503 Service Unavailable")}] [fake:text:done]` });

		const { outcome, events } = await askOnce(context);

		succeeded(outcome);
		assert.deepEqual(events.of("waiting-provider"), [{ type: "waiting-provider", message: "503 Service Unavailable" }]);
	});

	test("reads a record that arrived in two pieces", async () => {
		const context = await setup({ instructions: `[fake:split:${RETRY("Connection error.")}] [fake:text:done]` });

		const { outcome, events } = await askOnce(context);

		succeeded(outcome);
		assert.deepEqual(events.of("waiting-provider"), [{ type: "waiting-provider", message: "Connection error." }]);
	});

	test("does not split a record at a Unicode line separator inside it", async () => {
		const reply = "first\u2028second\u2029third";
		const context = await setup({ instructions: `[fake:text:${reply}]` });

		const { outcome, events } = await askOnce(context);

		assert.equal(succeeded(outcome).value, reply);
		assert.equal(events.text(), reply);
	});
});

describe("subagent runner: a child whose pipes something it started keeps open", () => {
	test("ends an ask whose child exited before its run settled once the grace for its pipes is over, and claims no pipes were held", async () => {
		const context = await setup({ instructions: "[fake:leak]" });
		const startedAt = Date.now();

		const outcome = failed((await askOnce(context, { closeGraceMs: 25, exitDeadlineMs: 250 })).outcome);
		const elapsed = Date.now() - startedAt;

		assert.equal(outcome.code, "AgentFailed");
		// The close came past the grace, where the runner made it come, so nothing is known of who held
		// the pipes: the message says the child ended early, and no more.
		assert.equal(outcome.message, "The subagent ended before its run settled: it exited with code 0.");
		assert.deepEqual(outcome.usage, usageOf(0));
		// The ask ended long before the limit of the test; a leaked interval would hold this whole test file open instead.
		assert.equal(elapsed < 5_000, true, `the ask took ${elapsed} ms to end`);
	});

	test("says a process its child started held its pipes when the ask has to end at the deadline of its exit", async () => {
		const context = await setup({ instructions: "[fake:leak]" });

		// The deadline is the shorter one, so the ask ends while the grandchild still holds the pipes,
		// and the close that comes after says nothing against what the deadline knew.
		const outcome = failed((await askOnce(context, { closeGraceMs: 250, exitDeadlineMs: 25 })).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.equal(
			outcome.message,
			"The subagent ended before its run settled: it exited with code 0, and a process it started held its pipes open until the runner let them go.",
		);
		assert.deepEqual(outcome.usage, usageOf(0));
	});

	test("does not say the pipes were held when the close comes on its own just past the grace", async () => {
		const context = await setup({ instructions: "[fake:leak:60]" });

		// The grandchild lets the pipes go after 60 ms, a moment past the grace of 25 ms: the close is
		// a late one of a flush that was still going, and a message that claimed the pipes were held
		// would say what nobody knows.
		const outcome = failed((await askOnce(context, { closeGraceMs: 25, exitDeadlineMs: 250 })).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.equal(outcome.message, "The subagent ended before its run settled: it exited with code 0.");
		assert.equal(outcome.message.includes("held its pipes open"), false);
	});

	test("keeps the outcome of a run that settled, when a process its child started holds the pipes past the exit", async () => {
		const context = await setup({ instructions: "[fake:text:done] [fake:hold]" });

		const reply = succeeded((await askOnce(context, { closeGraceMs: 25, exitDeadlineMs: 250 })).outcome);

		assert.equal(reply.value, "done");
		assert.equal(reply.text, "done");
	});
});

describe("subagent runner: records that are not what the protocol says", () => {
	test("ignores a record of a known type without its fields, and reads the records that follow it", async () => {
		const context = await setup({
			instructions:
				'[fake:malformed:{"type":"message_update"}] ' +
				'[fake:malformed:{"type":"message_update","assistantMessageEvent":"no"}] ' +
				'[fake:malformed:{"type":"message_end"}] ' +
				'[fake:malformed:{"type":"tool_execution_start","args":{"path":"a.ts"}}] ' +
				'[fake:malformed:{"type":"response","success":true,"id":"pi-subflow-state"}] ' +
				'[fake:malformed:{"type":"auto_retry_start"}] ' +
				"[fake:text:still here]",
		});

		const { outcome, events } = await askOnce(context);

		assert.equal(succeeded(outcome).value, "still here");
		assert.equal(events.text(), "still here");
		assert.equal(events.of("activity").length, 0);
		assert.deepEqual(events.of("waiting-provider"), [{ type: "waiting-provider" }]);
		assert.deepEqual(events.usage(), usageOf(1));
	});
});

describe("subagent runner: asks of one runner", () => {
	test("keeps two running asks apart: an answer or a message for one never reaches the other", async () => {
		const first = await setup(
			{ instructions: "[fake:steer] [fake:question:First?] [fake:wait:200] [fake:text:first done]" },
			"ask-1",
		);
		const second = await setup(
			{ instructions: "[fake:steer] [fake:question:Second?] [fake:wait:200] [fake:text:second done]" },
			"ask-2",
		);
		const instance = runner();
		const eventsOfFirst = new Events();
		const eventsOfSecond = new Events();
		const firstPending = instance.ask(first.request, eventsOfFirst.onEvent, controlled().signal);
		const secondPending = instance.ask(second.request, eventsOfSecond.onEvent, controlled().signal);
		const firstQuestion = (await eventsOfFirst.waitFor("question")) as QuestionEvent;
		const secondQuestion = (await eventsOfSecond.waitFor("question")) as QuestionEvent;

		assert.notEqual(firstQuestion.question.id, secondQuestion.question.id);
		assert.equal(await instance.answer("ask-1", firstQuestion.question.id, "to the first"), true);
		assert.equal(await instance.answer("ask-2", secondQuestion.question.id, "to the second"), true);
		assert.equal(await instance.steer("ask-1", "only for the first", "steer"), true);

		assert.equal(succeeded(await firstPending).value, "first done\nSteered: only for the first\nAnswered: to the first");
		assert.equal(succeeded(await secondPending).value, "second done\nAnswered: to the second");
		assert.equal(eventsOfFirst.of("question").length, 1);
		assert.equal(eventsOfSecond.of("question").length, 1);
	});
});

describe("subagent runner: the tool budget of an ask", () => {
	test("hands the child the tool calls earlier attempts of the ask made, and reports the calls of this attempt alone", async () => {
		// An earlier attempt of this ask made two calls before it ended; this one makes one more.
		const context = await setup({
			maxToolCalls: 4,
			toolCallsUsed: 2,
			instructions: '[fake:tool:read:{"path":"a.ts"}] [fake:text:done]',
		});

		const reply = succeeded((await askOnce(context)).outcome);

		const config = JSON.parse(await readFile(join(context.askDir, "config.json"), "utf8"));
		assert.equal(config.maxToolCalls, 4);
		assert.equal(config.toolCallsUsed, 2);
		// What an attempt reports is what it spent alone: the driver keeps the sum over the attempts of the ask.
		assert.deepEqual(reply.usage, { ...usageOf(2), toolCalls: 1 });
	});
});

describe("subagent runner: tools the child does not have", () => {
	/** What the notes of an ask said, each with the agent it is put under. */
	function notes(events: Events): Array<[string, string]> {
		return events.of("note").map((event) => (event.type === "note" ? [event.agent, event.message] : ["", ""]));
	}

	test("tells the log, in one note under the agent, which tools it asked for that the child does not have", async () => {
		const context = await setup({ tools: ["read", "lsp", "bash", "codemode-review"] });

		const { outcome, events } = await askOnce(context, await withReportedTools(["bash", "read", "workflow_ask"]));

		assert.equal(succeeded(outcome).value, "done");
		assert.deepEqual(notes(events), [
			[AGENT_KEY, "pi has no tools named `lsp`, `codemode-review`, so the subagent was started without them."],
		]);
	});

	test("names one tool in the singular", async () => {
		const context = await setup({ tools: ["read", "lsp"] });

		const { events } = await askOnce(context, await withReportedTools(["read"]));

		assert.deepEqual(notes(events), [[AGENT_KEY, "pi has no tool named `lsp`, so the subagent was started without it."]]);
	});

	test("says nothing when the child has every tool it was asked for", async () => {
		const context = await setup({ tools: ["read", "bash"] });

		const { events } = await askOnce(context, await withReportedTools(["bash", "read", "workflow_ask", "edit"]));

		assert.deepEqual(notes(events), []);
	});

	test("holds a pattern out of the note, and the tools of an MCP server while MCP is on, which are known only once their server connected", async () => {
		const on = await setup({ tools: ["read", "mcp__docs__search", "mcp__*"], mcp: true });
		const off = await setup({ tools: ["read", "mcp__docs__search", "mcp__*"], mcp: false });

		assert.deepEqual(notes((await askOnce(on, await withReportedTools(["read"]))).events), []);
		assert.deepEqual(notes((await askOnce(off, await withReportedTools(["read"]))).events), [
			[AGENT_KEY, "pi has no tool named `mcp__docs__search`, so the subagent was started without it."],
		]);
	});

	test("says nothing for a child that never reported its tools, and never reads the report an earlier attempt left", async () => {
		// The first attempt of the ask reports that a tool is missing; the second is started with a child that
		// reports nothing, in the same directory.
		const context = await setup({ tools: ["read", "lsp"] });
		const first = new Events();
		succeeded(await runner(await withReportedTools(["read"])).ask(context.request, first.onEvent, controlled().signal));
		const second = new Events();

		succeeded(await runner().ask(context.request, second.onEvent, controlled().signal));

		assert.equal(notes(first).length, 1);
		assert.deepEqual(notes(second), []);
	});

	test("says nothing on a report that is no report, rather than naming every tool missing", async () => {
		for (const kind of ["empty", "malformed"]) {
			const context = await setup({ tools: ["read", "lsp"] });

			const { outcome, events } = await askOnce(context, {
				piCommand: [...(await script("reporting-pi.mjs", REPORTING_PI)), kind],
			});

			assert.equal(succeeded(outcome).value, "done", kind);
			assert.deepEqual(notes(events), [], kind);
		}
	});
});

describe("subagent runner: a refusal that is not about the prompt", () => {
	test("ends an ask with its answer when pi refuses a steering message and a follow-up, and keeps each refusal with the stderr of the ask", async () => {
		const context = await setup();
		const events = new Events();
		const instance = runner({ piCommand: [...(await script("refusing-pi.mjs", REFUSING_PI)), "2"] });
		const pending = instance.ask(context.request, events.onEvent, controlled().signal);
		await events.waitFor("text");

		assert.equal(await instance.steer(context.request.askId, "Use the main branch.", "steer"), true);
		assert.equal(await instance.steer(context.request.askId, "Then run the linter.", "follow_up"), true);

		// The run was healthy: neither refusal closed the pipe of the child, and its answer is the result.
		assert.equal(succeeded(await pending).value, "done with steer and follow_up");
		assert.deepEqual(
			events.of("text").map((event) => (event.type === "text" ? event.delta : "")),
			["working", "done with steer and follow_up"],
		);
		assert.equal(
			await readFile(join(context.askDir, "stderr.log"), "utf8"),
			"pi refused the steer command: the stream ended before it was taken\n" +
				"pi refused the follow_up command: the stream ended before it was taken\n",
		);
	});

	test("ends an ask as Cancelled when pi refuses the abort of its cancellation, once the run settles as aborted all the same", async () => {
		const context = await setup();
		const events = new Events();
		const controller = controlled();
		const pending = runner({ piCommand: [...(await script("refusing-pi.mjs", REFUSING_PI)), "1"] }).ask(
			context.request,
			events.onEvent,
			controller.signal,
		);
		await events.waitFor("text");

		controller.abort();

		assert.equal(failed(await pending).code, "Cancelled");
		assert.equal(
			await readFile(join(context.askDir, "stderr.log"), "utf8"),
			"pi refused the abort command: the stream ended before it was taken\n",
		);
	});

	test("takes a failed answer to the state and to the prompt for what it is, each under its own name", async () => {
		// A record with the id of one of the two commands the runner waits for is the only failure that ends an ask.
		const refused = (id: string, command: string): string =>
			`[fake:malformed:{"type":"response","id":"${id}","command":"${command}","success":false,"error":"no model"}]`;
		const state = failed((await askOnce(await setup({ instructions: refused("pi-subflow-state", "get_state") }))).outcome);
		assert.equal(state.code, "AgentFailed");
		assert.equal(state.message, "pi did not report its state: no model");

		const prompt = failed((await askOnce(await setup({ instructions: refused("pi-subflow-prompt", "prompt") }))).outcome);
		assert.equal(prompt.code, "AgentFailed");
		assert.equal(prompt.message, "pi did not take the prompt: no model");
	});
});

describe("subagent runner: a child that does not leave on the end of its stdin", () => {
	/** Runs an ask whose child lingers a minute past the end of its stdin, and gives it 200 ms before it is killed. */
	async function lingering(instructions: string): Promise<{ outcome: Extract<AskOutcome, { ok: false }>; elapsed: number }> {
		process.env[STDIN_END_DELAY_VARIABLE] = "60000";
		const context = await setup({ instructions });
		const startedAt = Date.now();
		const outcome = failed((await askOnce(context, { exitGraceMs: 200 })).outcome);
		return { outcome, elapsed: Date.now() - startedAt };
	}

	test("ends an ask whose child refused its state by killing the child after the grace, instead of waiting for it for good", async () => {
		process.env[STATE_ERROR_VARIABLE] = "No model selected.";
		const { outcome, elapsed } = await lingering("nothing");

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /pi did not report its state: No model selected\./);
		assert.equal(elapsed < 5_000, true, `the ask took ${elapsed} ms`);
	});

	test("does the same after a prompt the child would not take", async () => {
		const { outcome, elapsed } = await lingering("[fake:reject:No model selected.]");

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /pi did not take the prompt: No model selected\./);
		assert.equal(elapsed < 5_000, true, `the ask took ${elapsed} ms`);
	});

	test("and after a prompt the child handled without starting a run", async () => {
		const { outcome, elapsed } = await lingering("[fake:handled]");

		assert.equal(outcome.code, "AgentFailed");
		assert.match(outcome.message, /handled the prompt without starting a run/);
		assert.equal(elapsed < 5_000, true, `the ask took ${elapsed} ms`);
	});
});

describe("subagent runner: a child that reports late or not at all, and a directory that is gone", () => {
	/** The commands the silent stand-in was sent, in order. */
	async function sentTo(context: Setup): Promise<string[]> {
		return (await readFile(join(context.askDir, "commands.jsonl"), "utf8"))
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => (JSON.parse(line) as { type: string }).type);
	}

	test("ends an ask whose child never reports its state, saying what the child did not report, and stops the child", async () => {
		const context = await setup();
		const startedAt = Date.now();

		const outcome = failed(
			(await askOnce(context, { piCommand: await script("silent-pi.mjs", SILENT_PI), startupTimeoutMs: 150 })).outcome,
		);

		assert.equal(outcome.code, "AgentFailed");
		assert.equal(outcome.message, "pi did not report its state within 150 ms of being asked, so it was stopped.");
		assert.deepEqual(outcome.usage, usageOf(0));
		// The child never left on its own: the stop ladder ended it, with the abort first and SIGTERM after the grace.
		const elapsed = Date.now() - startedAt;
		assert.equal(elapsed >= 1_900 && elapsed < 5_000, true, `the ask took ${elapsed} ms`);
		// No prompt went to a child that never said it was ready.
		assert.deepEqual(await sentTo(context), ["get_state", "abort"]);
	});

	test("ends an ask whose child never says whether it took the prompt, and sends no second prompt", async () => {
		const context = await setup();

		const outcome = failed(
			(await askOnce(context, { piCommand: [...(await script("silent-pi.mjs", SILENT_PI)), "state"], startupTimeoutMs: 150 }))
				.outcome,
		);

		assert.equal(outcome.code, "AgentFailed");
		assert.equal(
			outcome.message,
			"pi did not say whether it took the prompt within 150 ms of being given it, so it was stopped.",
		);
		assert.deepEqual(await sentTo(context), ["get_state", "prompt", "abort"]);
	});

	test("names the directory of an ask that is gone, and starts no child", async () => {
		const context = await setup();
		const gone = join(context.runDir, "gone");

		const outcome = failed((await askOnce({ ...context, request: { ...context.request, cwd: gone } })).outcome);

		assert.equal(outcome.code, "AgentFailed");
		assert.equal(outcome.message, `The subagent could not be started: its working directory does not exist: ${gone}.`);
		await assert.rejects(readFile(join(context.askDir, "argv.json"), "utf8"), { code: "ENOENT" });
	});

	test("names a working directory that is not a directory", async () => {
		const context = await setup();
		const file = join(context.runDir, "a-file");
		await writeFile(file, "", "utf8");

		const outcome = failed((await askOnce({ ...context, request: { ...context.request, cwd: file } })).outcome);

		assert.equal(outcome.message, `The subagent could not be started: its working directory is not a directory: ${file}.`);
		await assert.rejects(readFile(join(context.askDir, "argv.json"), "utf8"), { code: "ENOENT" });
	});
});

describe("subagent runner: the conversation of an agent", () => {
	test("continues the conversation of an agent in a worktree after an amend copied its sessions and made its worktree again", async () => {
		// The run before the amend: the agent works in a worktree under the run directory, and the header of its
		// session names that directory, as pi writes it.
		const superseded = await temporary();
		const oldWorktree = join(superseded, "worktrees", AGENT_KEY);
		await mkdir(oldWorktree, { recursive: true });
		const first = succeeded(
			await runner({ piCommand: await lookupPi() }).ask(
				{ ...(await setup()).request, sessionDir: join(superseded, "sessions"), cwd: oldWorktree },
				() => {},
				controlled().signal,
			),
		);
		assert.equal(first.value, "0 entries before this ask");

		// The amend, as the engine does it: the sessions are copied and the worktree is made again, both under
		// the directory of the new run. The header of the copied session still names the old worktree.
		const amended = await setup();
		const worktree = join(amended.runDir, "worktrees", AGENT_KEY);
		await mkdir(worktree, { recursive: true });
		await cp(join(superseded, "sessions"), join(amended.runDir, "sessions"), { recursive: true });

		const reply = succeeded(
			await runner({ piCommand: await lookupPi() }).ask({ ...amended.request, cwd: worktree }, () => {}, controlled().signal),
		);

		// The child found the conversation where the lookup rule of pi looks for it: one session file, the copied one,
		// whose header now names the new worktree; and no empty session was started in its place.
		assert.equal(reply.value, "2 entries before this ask");
		const names = (await readdir(join(amended.runDir, "sessions"))).filter((name) => name.endsWith(".jsonl"));
		assert.equal(names.length, 1, `the sessions of the amended run are ${names.join(", ")}`);
		assert.equal(reply.sessionFile, join("sessions", names[0]));
		assert.equal(
			JSON.parse((await readFile(join(amended.runDir, reply.sessionFile), "utf8")).split("\n")[0]).cwd,
			await realpath(worktree),
		);
		assert.equal((await readFile(join(amended.askDir, "stderr.log"), "utf8")).includes("No project session found"), false);
	});
});
