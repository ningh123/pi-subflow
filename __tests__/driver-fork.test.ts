/**
 * The tests of the fork context in the driver (`runtime/driver.ts`) and of the label of an ask:
 * a host session is fabricated in a temporary agent directory, and a run that asks in the fork
 * context starts its child in a copy of it, once, and fails the ask when it cannot.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { AgentDefinitionView } from "../runtime/driver.ts";
import { type Harness, startRun, stopEverything } from "./fixtures/driver-harness.ts";

/** The environment variable pi reads its agent directory from, which the fork looks in. */
const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

/** The session id the record of a test run names as its own, which is the host of a fork. */
const HOST_SESSION = "session-1";

const directories: string[] = [];
let agentDir = "";
const savedAgentDir = process.env[AGENT_DIR_VARIABLE];

before(async () => {
	agentDir = await mkdtemp(join(tmpdir(), "pi-subflow-fork-"));
	directories.push(agentDir);
	process.env[AGENT_DIR_VARIABLE] = agentDir;
});

after(async () => {
	if (savedAgentDir === undefined) delete process.env[AGENT_DIR_VARIABLE];
	else process.env[AGENT_DIR_VARIABLE] = savedAgentDir;
	await stopEverything();
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-"));
	directories.push(dir);
	return dir;
}

/** The directory pi keeps the sessions of a working directory in, encoded the way pi encodes it. */
function projectDir(root: string, cwd: string): string {
	return join(
		root,
		"sessions",
		`--${resolve(cwd)
			.replace(/^\//, "")
			.replace(/[/\\:]/g, "-")}--`,
	);
}

/**
 * Fabricates the host session the run of a test starts from: its file in the sessions directory
 * of `cwd` under the agent dir, with a header, a user message, and a card of this extension.
 */
async function hostSession(cwd: string): Promise<void> {
	const directory = projectDir(agentDir, cwd);
	await mkdir(directory, { recursive: true });
	const header = { type: "session", version: 3, id: HOST_SESSION, timestamp: "2026-11-26T10:00:00.000Z", cwd: resolve(cwd) };
	const user = {
		type: "message",
		id: "h1",
		parentId: null,
		timestamp: "2026-11-26T10:00:01.000Z",
		message: { role: "user", content: [{ type: "text", text: "Plan the work." }], timestamp: 1 },
	};
	const card = {
		type: "custom",
		customType: "pi-subflow-card",
		data: {},
		id: "h2",
		parentId: "h1",
		timestamp: "2026-11-26T10:00:02.000Z",
	};
	const assistant = {
		type: "message",
		id: "h3",
		parentId: "h2",
		timestamp: "2026-11-26T10:00:03.000Z",
		message: { role: "assistant", content: [{ type: "text", text: "Here is the plan." }], timestamp: 2 },
	};
	await writeFile(
		join(directory, `2026-11-26T10-00-00-000Z_${HOST_SESSION}.jsonl`),
		`${JSON.stringify(header)}\n${JSON.stringify(user)}\n${JSON.stringify(card)}\n${JSON.stringify(assistant)}\n`,
		"utf8",
	);
}

/** The lines of a session file, read back as values. */
async function linesOf(file: string): Promise<Record<string, unknown>[]> {
	const text = await readFile(file, "utf8");
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The fork file of a run: the one file of its sessions directory that a fork made. */
async function forkFile(h: Harness): Promise<string> {
	const sessions = join(h.dir, "sessions");
	const names = await readdir(sessions);
	const forks = names.filter((name) => name.endsWith(".fork.jsonl"));
	assert.equal(forks.length, 1, `the run made one fork, not ${forks.length}: ${names.join(", ")}`);
	return join(sessions, forks[0] as string);
}

/** A definition source that hands every name the one definition. */
function definitionsOf(definition: Partial<AgentDefinitionView> & { systemPrompt: string }) {
	return {
		resolve: (name: string): AgentDefinitionView => ({ path: `/defs/${name}.md`, ...definition }),
		notFound: (name: string): string => `No agent named ${JSON.stringify(name)} is defined.`,
	};
}

describe("an ask in the fork context", () => {
	it("starts its child in a copy of the host conversation: filtered, headed by the child, ending in the task", async () => {
		const workspace = await temporary();
		await hostSession(workspace);
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("writer", { system: "You write.", context: "fork" });',
				'return await w.ask("Do the work.");',
			].join("\n"),
			{ cwd: workspace },
		);
		const ask = (await h.runner.started(1))[0];
		assert.equal(ask.request.sessionId?.endsWith(".fork"), true, "the child is started in the session of the fork");
		assert.equal(ask.request.agentKey.endsWith(".fork"), false, "the agent key stays the identity of the agent");
		ask.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: "done: Do the work." });

		const file = await forkFile(h);
		const entries = await linesOf(file);
		assert.equal(entries[0]?.id, ask.request.sessionId, "the copy is a session of its own");
		assert.equal(entries[0]?.cwd, resolve(h.cwd), "the header names the working directory of the child");
		assert.equal(
			typeof entries[0]?.parentSession === "string" && entries[0].parentSession.includes(HOST_SESSION),
			true,
			"the copy names the session it was forked from",
		);
		const customTypes = entries.map((entry) => entry.customType).filter((type) => typeof type === "string" && type !== "");
		assert.deepEqual(customTypes, [], "the copy carries nothing this extension wrote into the host session");
		// The copy is a pure context inherit: it ends where the host does, and the task travels in
		// the prompt the runner gives the child, which the ask request carries.
		const last = entries[entries.length - 1] as Record<string, unknown>;
		const message = last.message as Record<string, unknown>;
		assert.equal(message.role, "assistant", "the copy ends where the host does, with no message of its own");
		const text = (message.content as Array<{ text: string }>)[0]?.text;
		assert.equal(text, "Here is the plan.", "the copy inherits the host conversation as it stands");
		assert.equal(
			ask.request.instructions,
			"Do the work.",
			"the task of the child is the prompt of its ask, not an entry of the copy",
		);
		assert.equal(h.run.agents[0]?.context, "fork", "the run record keeps where the conversation of the agent started");
	});

	it("forks once: the next ask of the agent continues the copy instead of copying again", async () => {
		const workspace = await temporary();
		await hostSession(workspace);
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("writer", { system: "You write.", context: "fork" });',
				'await w.ask("first");',
				'await w.ask("second");',
				"return 1;",
			].join("\n"),
			{ cwd: workspace },
		);
		h.runner.onAsk = (ask) => {
			ask.say(`done: ${ask.request.instructions}`);
		};
		assert.deepEqual(await h.done, { status: "completed", value: 1 });
		const [first, second] = h.runner.requests;
		assert.equal(first?.sessionId, second?.sessionId, "both asks of the agent run in the same fork");
		await forkFile(h);
		assert.equal(
			h.runner.requests.every((request) => request.sessionId?.endsWith(".fork")),
			true,
		);
	});

	it("fails the ask when the host session cannot be forked, and never starts fresh instead", async () => {
		const workspace = await temporary();
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("writer", { system: "You write.", context: "fork" });',
				'return await w.ask("Do the work.");',
			].join("\n"),
			{ cwd: workspace },
		);
		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.match(outcome.error?.message ?? "", /could not be forked/);
		assert.deepEqual(h.runner.asks, [], "the ask never reached a child: it did not quietly start fresh");
	});

	it("forks when the definition of the agent says so, and the task overrides it", async () => {
		const workspace = await temporary();
		await hostSession(workspace);
		const definitions = definitionsOf({ systemPrompt: "You review diffs.", label: "Diff reader", context: "fork" });
		const h = await startRun(
			['phase("work");', 'const r = agent("reviewer");', 'return await r.ask("Review the diff.");'].join("\n"),
			{ cwd: workspace, definitions },
		);
		const ask = (await h.runner.started(1))[0];
		assert.equal(ask.request.sessionId?.endsWith(".fork"), true, "the definition says fork, the task says nothing, so it forks");
		assert.equal(h.run.steps[0]?.label, "Diff reader", "the ask is listed by the label of its definition");
		assert.equal(h.run.agents[0]?.label, "Diff reader");
		assert.equal(h.run.agents[0]?.context, "fork");
		ask.say("done");
		await h.done;

		const override = await startRun(
			[
				'phase("work");',
				'const r = agent("reviewer", { system: "You review diffs.", context: "fresh", label: "First reader" });',
				'return await r.ask("Review the diff.");',
			].join("\n"),
			{ cwd: workspace, definitions },
		);
		const fresh = (await override.runner.started(1))[0];
		assert.equal(fresh?.request.sessionId, undefined, "the task says fresh, and the task wins over its definition");
		assert.equal(override.run.steps[0]?.label, "First reader", "the label of the task wins over the one of its definition");
		fresh?.say("done");
		await override.done;
	});

	it("forks when the setting says fork, and a task that says fresh stays fresh", async () => {
		const workspace = await temporary();
		await hostSession(workspace);
		const h = await startRun(
			['phase("work");', 'const w = agent("writer", "You write.");', 'return await w.ask("Do the work.");'].join("\n"),
			{ cwd: workspace, settings: { defaultContext: "fork" } },
		);
		const ask = (await h.runner.started(1))[0];
		assert.equal(ask.request.sessionId?.endsWith(".fork"), true, "the setting of the session decides when nothing else does");
		ask.say("done");
		await h.done;

		const fresh = await startRun(
			[
				'phase("work");',
				'const w = agent("writer", { system: "You write.", context: "fresh" });',
				'return await w.ask("Do the work.");',
			].join("\n"),
			{ cwd: workspace, settings: { defaultContext: "fork" } },
		);
		const kept = (await fresh.runner.started(1))[0];
		assert.equal(kept?.request.sessionId, undefined, "a task that says fresh is not forked by the setting");
		kept?.say("done");
		await fresh.done;
	});

	it("lists an ask that carries a label by it, and keeps the label in the record", async () => {
		const workspace = await temporary();
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("writer", { system: "You write.", label: "Changelog writer" });',
				'return await w.ask("Update the changelog.");',
			].join("\n"),
			{ cwd: workspace },
		);
		const ask = (await h.runner.started(1))[0];
		assert.equal(ask.request.sessionId, undefined, "a label forks nothing by itself");
		assert.equal(h.run.steps[0]?.label, "Changelog writer", "the step is listed by the label, not by the instructions");
		assert.equal(h.run.steps[0]?.agent, "writer");
		ask.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: "done: Update the changelog." });
		assert.equal(h.run.agents[0]?.label, "Changelog writer", "the record keeps the name the ask gave");
		assert.equal(h.run.agents[0]?.context, "fresh", "the record keeps where the conversation started");
	});
});
