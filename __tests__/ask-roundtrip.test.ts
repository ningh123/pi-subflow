import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { type AskOutcome, type AskRequest, createSubagentRunner, type RunnerOverrides } from "../subagent/runner.ts";

const AGENT_KEY = "n-reviewer-2d70999a";

/** The real child extension, which the stand-in loads the way pi loads it in a subagent. */
const CHILD_EXTENSION = fileURLToPath(new URL("../subagent/child-extension.ts", import.meta.url));
/** The names the two protocol tools carry, from the module the extension itself reads them from. */
const INVOCATION = fileURLToPath(new URL("../subagent/invocation.ts", import.meta.url));

/**
 * A stand-in for pi whose subagent runs the real child extension: it registers the tools of the
 * extension the way pi does, and when the instructions of the ask begin with JSON, it calls the
 * registered `workflow_result` with that JSON as the arguments of the tool — the arguments pi
 * hands `execute` after it checked them against the parameters of the tool. The extension writes
 * `result.json` itself and aborts the run, which pi reports as an aborted settle, as it does in a
 * real subagent. Instructions that begin with `[garbage]` write a file no reader could parse, as a
 * child killed mid-write would leave one. Instructions that begin with `[reply]` never call the
 * tool: the JSON after the marker is the child's final message, and the run settles unsubmitted.
 *
 * Everything else of the protocol is the least pi can say: the state, the taking of the prompt,
 * and a settle.
 */
const ROUNDTRIP_PI = `
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { registerChildTools } from ${JSON.stringify(CHILD_EXTENSION)};
import { RESULT_TOOL } from ${JSON.stringify(INVOCATION)};

const configPath = process.env.PI_SUBFLOW_CHILD_CONFIG;
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\\n");

const tools = new Map();
const starts = [];
const pi = {
	registerTool: (tool) => tools.set(tool.name, tool),
	on: (event, handler) => {
		if (event === "session_start") starts.push(handler);
		return () => {};
	},
	getAllTools: () => [],
};
await registerChildTools(pi, { pollMs: 5 });
for (const start of starts) await start({ type: "session_start", reason: "startup" });

const settle = (aborted) => emit({ type: "agent_settled", aborted });

const handle = async (command) => {
	if (command.type === "get_state") {
		emit({ id: command.id, type: "response", command: "get_state", success: true, data: { sessionId: "roundtrip" } });
		return;
	}
	if (command.type !== "prompt") return;
	emit({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
	emit({ type: "agent_start" });
	const payload = (command.message ?? "").split("\\n\\n")[0].trim();
	if (payload === "[garbage]") {
		writeFileSync(join(dirname(configPath), "result.json"), "{not json at all");
		settle(true);
		return;
	}
	if (payload.startsWith("[reply]")) {
		const reply = payload.slice("[reply]".length).trim();
		emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: reply }],
				usage: { input: 0, output: 0, cost: { total: 0 } },
				stopReason: "stop",
			},
		});
		settle(false);
		return;
	}
	const tool = tools.get(RESULT_TOOL);
	if (tool === undefined) {
		settle(false);
		return;
	}
	// The run of a subagent ends aborted once the result is in, because the extension aborts it.
	await tool.execute("call-1", JSON.parse(payload), undefined, undefined, { abort: () => {} });
	settle(true);
};

for await (const line of createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })) {
	if (line.trim() !== "") await handle(JSON.parse(line));
}
process.exit(0);
`;

/** How long one test may take before it fails instead of hanging. */
const TEST_TIMEOUT_MS = 20_000;

const directories: string[] = [];

after(async () => {
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-"));
	directories.push(dir);
	return dir;
}

/** The command that starts the stand-in, as `piCommand` takes it. */
async function roundtripPi(): Promise<string[]> {
	const path = join(await temporary(), "roundtrip-pi.mjs");
	await writeFile(path, ROUNDTRIP_PI, "utf8");
	return [process.execPath, path];
}

/** A run directory with a workspace beside it, and the request of one typed ask of that run. */
interface Setup {
	runDir: string;
	askDir: string;
	request: AskRequest;
}

/** An ask of a run in a temporary directory, with the schema of its answer and the instructions its child reads. */
async function setup(schema: unknown, instructions: string): Promise<Setup> {
	const runDir = await temporary();
	const workspace = join(runDir, "workspace");
	await mkdir(workspace, { recursive: true });
	const request: AskRequest = {
		runId: "wf-0123456789ab",
		askId: "ask-1",
		agentKey: AGENT_KEY,
		name: "reviewer",
		ordinal: 1,
		instructions,
		result: { kind: "json", schema },
		mcp: false,
		sessionDir: join(runDir, "sessions"),
		cwd: workspace,
		trusted: true,
	};
	return { runDir, askDir: join(runDir, "asks", "ask-1"), request };
}

/** Runs one ask of the setup against the stand-in, whose child runs the real extension. */
async function roundtrip(context: Setup, overrides: RunnerOverrides = {}): Promise<AskOutcome> {
	const runner = createSubagentRunner({ piCommand: await roundtripPi(), pollMs: 20, ...overrides });
	return runner.ask(context.request, () => {}, new AbortController().signal);
}

/** A test that fails instead of hanging when a child never ends. */
const test = (name: string, body: () => void | Promise<void>): void => {
	it(name, { timeout: TEST_TIMEOUT_MS }, body);
};

/** A test that succeeded: its outcome with the events stripped of what each test checks for itself. */
function succeeded(outcome: AskOutcome): Extract<AskOutcome, { ok: true }> {
	assert.ok(outcome.ok, `the ask was expected to succeed, but ended with ${JSON.stringify(outcome)}`);
	return outcome;
}

/** A test that was refused: its outcome narrowed to the failure. */
function rejected(outcome: AskOutcome): Extract<AskOutcome, { ok: false }> {
	assert.ok(!outcome.ok, `the ask was expected to be refused, but ended with ${JSON.stringify(outcome)}`);
	return outcome;
}

describe("a typed ask, from the result tool of the child extension to the reader of the runner", () => {
	test("settles a string ask with the answer the child submitted", async () => {
		const context = await setup({ type: "string" }, '{"value":"ready"}');

		const outcome = await roundtrip(context);

		assert.equal(succeeded(outcome).value, "ready");
	});

	test("settles a number ask with the answer the child submitted", async () => {
		const context = await setup({ type: "number" }, '{"value":42}');

		assert.equal(succeeded(await roundtrip(context)).value, 42);
	});

	test("settles a boolean ask with the answer the child submitted", async () => {
		const context = await setup({ type: "boolean" }, '{"value":true}');

		assert.equal(succeeded(await roundtrip(context)).value, true);
	});

	test("settles an array ask with the answer the child submitted", async () => {
		const context = await setup({ type: "array", items: { type: "string" } }, '{"value":["a","b"]}');

		assert.deepEqual(succeeded(await roundtrip(context)).value, ["a", "b"]);
	});

	test("settles an object ask with the answer the child submitted", async () => {
		const context = await setup(
			{
				type: "object",
				properties: { verdict: { type: "string", enum: ["approve", "reject"] } },
				required: ["verdict"],
				additionalProperties: false,
			},
			'{"verdict":"reject"}',
		);

		assert.deepEqual(succeeded(await roundtrip(context)).value, { verdict: "reject" });
	});

	test("holds the answer of a string ask as it was submitted, bare, in result.json", async () => {
		const context = await setup({ type: "string" }, '{"value":"ready"}');

		await roundtrip(context);

		assert.equal((await readFile(join(context.askDir, "result.json"), "utf8")).trim(), '"ready"');
	});

	test("treats a result.json no reader could parse as nothing submitted, and ends the ask without a crash", async () => {
		const context = await setup({ type: "string" }, "[garbage]");

		const outcome = await roundtrip(context);

		assert.equal(outcome.ok, false, "a broken file is no answer");
		assert.equal(outcome.code, "Cancelled");
	});

	test("holds a printed reply against the schema too, when the child never called the tool", async () => {
		const context = await setup(
			{
				type: "object",
				properties: { verdict: { type: "string", enum: ["approve", "reject"] } },
				required: ["verdict"],
				additionalProperties: false,
			},
			'[reply]{"verdict":"maybe"}',
		);

		const outcome = rejected(await roundtrip(context));

		assert.equal(outcome.code, "ResultValidation");
		assert.match(outcome.message, /The answer did not match the schema/);
		assert.match(outcome.message, /expected one of approve, reject/);
	});

	test("settles the printed reply of a child that never called the tool when it matches the schema", async () => {
		const context = await setup(
			{
				type: "object",
				properties: { verdict: { type: "string", enum: ["approve", "reject"] } },
				required: ["verdict"],
				additionalProperties: false,
			},
			'[reply]{"verdict":"approve"}',
		);

		assert.deepEqual(succeeded(await roundtrip(context)).value, { verdict: "approve" });
	});
});
