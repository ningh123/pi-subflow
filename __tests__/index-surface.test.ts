/**
 * What pi loads (`index.ts`): what the default export
 * registers, the RPC surface, what a session start does with interrupted runs, the child guard, and the
 * rest of the engine's contract, with the real store and a fake runner.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { type KeyId, stripTerminalSequences } from "@earendil-works/pi-tui";
import registerWorkflowExtension, { createEngine, type EngineUi, registerWorkflowExtensionWith, type Surface } from "../index.ts";
import { CAPABILITIES, EVENT_CHANNELS, type StatusSnapshot } from "../integration/events.ts";
import { RPC_CHANNELS, type RpcReply } from "../integration/rpc.ts";
import { CARD_ENTRY_TYPE, NOTICE_CUSTOM_TYPE, OUTPUT_ENTRY_TYPE } from "../notify.ts";
import { setProcessStartTimes } from "../runtime/world.ts";
import { projectDir, projectKey, runsDir } from "../store/paths.ts";
import { readRun, writeRun } from "../store/runs.ts";
import { isInvalidAgentDefinition } from "../subagent/agents.ts";
import type { KeySource } from "../tui/confirm.ts";
import type { RunRecord } from "../types.ts";
import {
	dataOf,
	endGroup,
	engineContextOf,
	engineOf,
	extensionOptions,
	type FakeBus,
	FakePi,
	FakeUi,
	isAlive,
	makeRepository,
	makeWorld,
	ONE_ASK,
	POSIX_ONLY,
	sessionContextOf,
	strayCommand,
	untilThat,
	type World,
} from "./index-fixture.ts";

const worlds: World[] = [];
const sessions: FakePi[] = [];

async function world(settings: Record<string, unknown> = {}): Promise<World> {
	const made = await makeWorld(settings);
	worlds.push(made);
	return made;
}

afterEach(async () => {
	for (const pi of sessions.splice(0)) {
		await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, {});
	}
	for (const made of worlds.splice(0)) await made.cleanup();
});

/** What one turn of the main agent consumed, as pi reports it. */
const PARENT = { input: 12, output: 3, cacheRead: 4, cacheWrite: 0, totalTokens: 19, cost: { total: 0.5 } };

/** A workflow of two asks that run together, so that the panel has two live steps to lay out. */
const TWO_ASKS = [
	'phase("Review")',
	'const finder = agent("finder", "You find code.");',
	'const reader = agent("reader", "You read code.");',
	'const [found, read] = await Promise.all([finder.ask("Find the retry path."), reader.ask("Read the retry path.")]);',
	"return [found, read];",
].join("\n");
const PARENT_TOTAL = { input: 12, output: 3, cacheRead: 4, cacheWrite: 0, cost: 0.5 };

/** The directory the runs of a session are recorded in. */
function runsDirectoryOf(made: World): string {
	return runsDir(projectDir(made.storageDir, projectKey(made.cwd)));
}

/** Loads the extension as pi does, into a session of its own, and fires `session_start`. */
async function boot(
	made: World,
	options: {
		settings?: Record<string, unknown>;
		reason?: "startup" | "reload";
		mode?: "tui" | "rpc" | "print";
		sessionId?: string;
		ui?: FakeUi;
	} = {},
): Promise<{ pi: FakePi; ui: FakeUi }> {
	const ui = options.ui ?? new FakeUi();
	const pi = new FakePi();
	pi.agentDir = made.agentDir;
	pi.settings = { subflow: options.settings ?? made.pi.settings.subflow };
	sessions.push(pi);
	const facts = { sessionId: options.sessionId ?? made.facts.sessionId, cwd: made.cwd, mode: options.mode ?? "tui" };
	registerWorkflowExtensionWith(
		pi.api(),
		extensionOptions(made, { context: engineContextOf(ui, facts), rawSettings: pi.settings.subflow }),
	);
	await pi.fire("session_start", { type: "session_start", reason: options.reason ?? "startup" }, sessionContextOf(ui, facts));
	return { pi, ui };
}

/** What a tool answered, as far as these tests read it: everything the model reads, and `isError` when it is an error. */
interface ToolAnswer {
	content: { text: string }[];
	isError?: boolean;
}

/** What a call of a tool comes back as. */
interface ToolText {
	text: string;
	isError?: boolean;
}

/** Calls a registered tool as pi does once its validation passed. Nothing is thrown to the caller. */
async function callTool(pi: FakePi, name: string, args: Record<string, unknown>): Promise<ToolText> {
	const tool = pi.tools.get(name) as { execute: (...args: unknown[]) => Promise<ToolAnswer> } | undefined;
	assert.ok(tool !== undefined, `no tool ${name} was registered`);
	const answer = await tool.execute("call-1", args, undefined, undefined, undefined);
	return {
		text: answer.content.map((item) => item.text).join("\n"),
		...(answer.isError === undefined ? {} : { isError: answer.isError }),
	};
}

/** Sends one RPC request and returns its reply. */
async function request(bus: FakeBus, requestId: string, method: string, params?: unknown): Promise<RpcReply> {
	bus.emit(RPC_CHANNELS.request, { version: 1, requestId, method, ...(params === undefined ? {} : { params }) });
	await untilThat(() => bus.onChannel(RPC_CHANNELS.replyFor(requestId)).length === 1, `the reply to ${requestId}`);
	return bus.onChannel(RPC_CHANNELS.replyFor(requestId))[0] as RpcReply;
}

const errorOf = (reply: RpcReply): string => (reply.success ? "" : reply.error.code);

/** The bindings the monitor matches, as pi binds them by default. */
const MONITOR_BINDINGS: Record<string, KeyId[]> = {
	"tui.select.up": ["up"],
	"tui.select.down": ["down"],
	"tui.select.pageUp": ["pageUp"],
	"tui.select.pageDown": ["pageDown"],
	"tui.select.confirm": ["enter"],
	"tui.select.cancel": ["escape", "ctrl+c"],
};

/** The keys pi binds for the monitor, as a terminal sends them; the fake UI hands a component none. */
function monitorKeys(): KeySource {
	const sent: Partial<Record<KeyId, string>> = { up: "\x1b[A", down: "\x1b[B", enter: "\r", escape: "\x1b" };
	return {
		getKeys: (keybinding) => MONITOR_BINDINGS[keybinding] ?? [],
		matches: (data, keybinding) => (MONITOR_BINDINGS[keybinding] ?? []).some((key) => sent[key] === data),
	};
}

/** The data of a reply that succeeded, or the failure of the test with what the surface answered. */
function dataOfReply(reply: RpcReply): unknown {
	if (!reply.success) throw new Error(`the request failed: ${reply.error.code}: ${reply.error.message}`);
	return reply.data;
}

/** Leaves a run on the disk as a restart leaves one: stopped as interrupted, a moment ago. */
async function interruptedRun(made: World): Promise<string> {
	made.runner.onAsk = (ask) => ask.say("kept");
	const first = await boot(made, { settings: { autoApprove: true } });
	const reply = await request(first.pi.bus, "start", "spawn", { kind: "script", name: "Interrupted", script: ONE_ASK });
	assert.equal(reply.success, true, JSON.stringify(reply));
	const runId = (dataOfReply(reply) as { runId: string }).runId;
	await untilThat(() => engineDone(made, runId), "the first run to settle");
	await first.pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, {});
	const record = await readRun(runsDirectoryOf(made), runId);
	assert.ok(record);
	record.status = "stopped";
	record.stopReason = "interrupted";
	record.endedAt = new Date().toISOString();
	await writeRun(runsDirectoryOf(made), record);
	return runId;
}

/** The record of a run as it is on the disk. */
function stored(made: World, runId: string): RunRecord | undefined {
	const path = join(runsDirectoryOf(made), runId, "run.json");
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RunRecord) : undefined;
}

/** Whether the record on the disk says the run completed. */
function engineDone(made: World, runId: string): boolean {
	return stored(made, runId)?.status === "completed";
}

describe("what the default export registers", () => {
	it("the six tools, the four commands, the cards, the RPC server, and the event surface", async () => {
		const made = await world({ maxConcurrentSubagentsPerRun: 0, nope: 1 });
		const { pi } = await boot(made);
		assert.deepEqual([...pi.tools.keys()].sort(), [
			"workflow",
			"workflow_agent",
			"workflow_delegate",
			"workflow_reply",
			"workflow_run",
			"workflow_steer",
		]);
		assert.deepEqual([...pi.commands.keys()].sort(), ["agent", "goal", "subflow", "workflow"]);
		assert.deepEqual([...pi.shortcuts.keys()], [], "the panel takes no key of its own: it follows `ctrl+o`, which pi keeps");
		assert.ok(pi.renderers.has("pi-subflow-card"), "the card has its renderer");
		assert.ok(pi.renderers.has("pi-subflow-output"), "the output of a command has its renderer");
		assert.ok(pi.bus.listeners.has(RPC_CHANNELS.request), "the RPC server listens on the bus");
		assert.equal(pi.kept.length, 1, "the server is kept with the subscription of the runtime");
		assert.ok(pi.bus.onChannel(RPC_CHANNELS.ready).length >= 1, "the RPC surface announces itself");
		assert.equal(pi.bus.onChannel(EVENT_CHANNELS.ready).length, 1, "ready is published at session_start");
		assert.deepEqual(
			pi.bus.onChannel(EVENT_CHANNELS.ready)[0] && Object.keys(pi.bus.onChannel(EVENT_CHANNELS.ready)[0] as object).sort(),
			["capabilities", "sessionId", "version"],
		);
	});

	it("announces the RPC server once the session is known, with the session that session_start hands over", async () => {
		const made = await world();
		// As the host makes the engine: with no session of its own until `session_start` hands one over.
		const pi = new FakePi();
		sessions.push(pi);
		pi.agentDir = made.agentDir;
		pi.settings = { subflow: made.pi.settings.subflow };
		const facts = { sessionId: "session-adopted", cwd: made.cwd, mode: "tui" as const };
		const ui = new FakeUi();
		registerWorkflowExtensionWith(pi.api(), extensionOptions(made, { context: undefined, sessionId: undefined }));
		await pi.fire("session_start", { type: "session_start", reason: "startup" }, sessionContextOf(ui, facts));
		assert.deepEqual(pi.bus.onChannel(RPC_CHANNELS.ready), [
			{ version: 1, sessionId: "session-adopted", capabilities: CAPABILITIES },
		]);
		assert.equal(pi.bus.onChannel(EVENT_CHANNELS.ready).length, 1);
	});

	it("does nothing but register while it is loaded, as the loader of pi allows nothing else", async () => {
		const pi = new FakePi();
		sessions.push(pi);
		registerWorkflowExtension(pi.api());
		assert.deepEqual(
			[...new Set(pi.calls)].sort(),
			["on", "registerCommand", "registerEntryRenderer", "registerTool"],
			"every call of the load is a registration",
		);
		// Before the session starts there is no engine: a tool says so instead of throwing to pi.
		const answer = await callTool(pi, "workflow_run", { action: "list" });
		assert.equal(answer.isError, true);
		assert.match(answer.text, /the session has not started yet/);
		assert.equal(
			[...new Set(pi.calls)].some((name) => !name.startsWith("register") && name !== "on"),
			false,
			"the call of the tool reached no action method",
		);
		// The fake refuses what pi refuses, so the two checks above would have failed.
		assert.throws(() => pi.getSettings(), /Extension runtime not initialized/);
	});

	it("has its engine once the session has started, and the first call of a tool works", async () => {
		const made = await world();
		const { pi } = await boot(made);
		assert.equal(pi.bus.onChannel(EVENT_CHANNELS.ready).length, 1, "the engine adopted the session");
		const answer = await callTool(pi, "workflow_run", { action: "list" });
		assert.equal(answer.isError, undefined);
		assert.equal(answer.text, "No run of this workspace is known.");
	});

	it("is registered when it is disabled, and answers that instead of running anything", async () => {
		const made = await world({ enabled: false });
		const { pi } = await boot(made);
		assert.equal(pi.tools.size, 6, "the load could not read the settings");
		assert.equal(pi.bus.onChannel(EVENT_CHANNELS.ready).length, 0, "no engine was made");
		const answer = await callTool(pi, "workflow_run", { action: "list" });
		assert.equal(answer.isError, true);
		assert.match(answer.text, /pi-subflow is disabled/);
		const command = pi.commands.get("workflow") as { handler: (args: string, ctx: unknown) => Promise<void> };
		await command.handler("list", {});
		assert.deepEqual(pi.entriesOf(OUTPUT_ENTRY_TYPE), [
			{ lines: ["✗ /workflow failed: pi-subflow is disabled: `enabled` is false in the `subflow` settings."] },
		]);
	});

	it("tells the user each problem of the settings at session_start", async () => {
		const made = await world({ maxConcurrentSubagentsPerRun: 0, nope: 1 });
		const ui = new FakeUi();
		const { pi } = await boot(made, { settings: { maxConcurrentSubagentsPerRun: 0, nope: 1 }, ui });
		assert.equal(pi.messages.length, 0);
		assert.equal(ui.notes.length, 2);
		assert.ok(ui.notes.every((note) => note.type === "warning"));
		assert.match(ui.notes.map((note) => note.message).join("\n"), /maxConcurrentSubagentsPerRun/);
		assert.match(ui.notes.map((note) => note.message).join("\n"), /"subflow.nope" is not a known setting/);
	});

	it("appends a `started` card for a run started over RPC, and none for a run a tool call starts", async () => {
		const made = await world({ autoApprove: true });
		// Both runs stay in their ask, so that no `settled` card comes between the two starts.
		made.runner.onAsk = () => undefined;
		const { pi } = await boot(made);
		const kinds = () => pi.entriesOf(CARD_ENTRY_TYPE).map((card) => card.kind);
		const reply = await request(pi.bus, "start", "spawn", { kind: "script", name: "Over RPC", script: ONE_ASK });
		assert.equal(reply.success, true, JSON.stringify(reply));
		assert.deepEqual(kinds(), ["started"]);
		const byTool = await callTool(pi, "workflow", { action: "create", name: "By tool", script: ONE_ASK });
		assert.equal(byTool.isError, undefined, byTool.text);
		assert.deepEqual(kinds(), ["started"], "the tool row of the call is the record of the start");

		// An amend starts a new run too: asked for over RPC it has no tool row and gets its card, and the amend of the model has its row.
		const startedIds = () =>
			pi
				.entriesOf(CARD_ENTRY_TYPE)
				.filter((card) => card.kind === "started")
				.map((card) => card.runId);
		const overRpc = dataOfReply(reply) as { runId: string };
		const changed = `${ONE_ASK}\nlog("again");`;
		const amended = await request(pi.bus, "u1", "update", { runId: overRpc.runId, script: changed });
		assert.equal(amended.success, true, JSON.stringify(amended));
		assert.equal(startedIds().length, 2, "the successor asked for over RPC has no tool row");
		const byToolRun = /wf-[0-9a-f]{12}/.exec(byTool.text)?.[0];
		assert.ok(byToolRun, byTool.text);
		const byModel = await callTool(pi, "workflow", { action: "amend", run_id: byToolRun, script: changed });
		assert.equal(byModel.isError, undefined, byModel.text);
		assert.equal(startedIds().length, 2, "the amend of the model has its tool row");
	});

	it("registers nothing in the child of a subagent", async () => {
		const made = await world();
		const pi = new FakePi();
		const earlier = process.env.PI_SUBFLOW_CHILD;
		process.env.PI_SUBFLOW_CHILD = "1";
		try {
			registerWorkflowExtension(pi.api());
			registerWorkflowExtensionWith(pi.api(), extensionOptions(made));
		} finally {
			if (earlier === undefined) delete process.env.PI_SUBFLOW_CHILD;
			else process.env.PI_SUBFLOW_CHILD = earlier;
		}
		assert.equal(pi.tools.size, 0);
		assert.equal(pi.commands.size, 0);
		assert.equal(pi.renderers.size, 0);
		assert.equal(pi.handlers.size, 0);
		assert.equal(pi.bus.listeners.size, 0);
		assert.equal(pi.kept.length, 0);
	});
});

describe("the RPC surface", () => {
	it("answers ping and status with the limits in force", async () => {
		const made = await world({ maxSpawnsPerSession: 5, maxConcurrentSubagentsPerSession: 4 });
		const { pi } = await boot(made);
		const ping = await request(pi.bus, "p1", "ping");
		assert.deepEqual(ping, {
			version: 1,
			requestId: "p1",
			success: true,
			data: { version: 1, sessionId: "session-1", capabilities: (dataOfReply(ping) as { capabilities: unknown }).capabilities },
		});
		const status = await request(pi.bus, "s1", "status");
		const snapshot = dataOfReply(status) as StatusSnapshot;
		assert.equal(snapshot.version, 1);
		assert.equal(snapshot.sessionId, "session-1");
		assert.deepEqual(snapshot.limits, {
			maxConcurrentAsks: 4,
			activeAsks: 0,
			maxActiveRuns: 8,
			activeRuns: 0,
			maxSpawnsPerRun: 128,
			maxSpawnsPerSession: 5,
			usedSpawns: 0,
			remainingSpawns: 5,
		});
		assert.deepEqual(snapshot.runs, []);
		assert.deepEqual(snapshot.fleet, { version: 1, entries: [], totalActive: 0, omitted: 0 });
		assert.deepEqual(snapshot.asyncSnapshot, { version: 1, runs: [] });
		// What the main agent itself spent is the parent of the report.
		await pi.fire("message_end", { type: "message_end", message: { role: "assistant", usage: PARENT } }, {});
		const cost = await request(pi.bus, "c1", "cost");
		assert.deepEqual(Object.keys(dataOfReply(cost) as object).sort(), [
			"childTotal",
			"children",
			"parent",
			"sessionId",
			"total",
			"unresolvedAsyncChildren",
			"version",
		]);
		assert.deepEqual((dataOfReply(cost) as { parent: unknown }).parent, { ...PARENT_TOTAL, turns: 1 });
	});

	it("asks the user before a spawn, starts the run once approved, and follows it", async () => {
		const made = await world();
		const { pi, ui } = await boot(made);
		made.runner.onAsk = (ask) => ask.question("Which?");
		ui.exits.push({ value: "rejected" });
		const refused = await request(pi.bus, "sp1", "spawn", { kind: "script", name: "Rpc", script: ONE_ASK });
		assert.equal(errorOf(refused), "DECLINED");
		assert.equal(ui.customs, 1, "the dialog of the terminal asked");

		const started = await request(pi.bus, "sp2", "spawn", { kind: "script", name: "Rpc", script: ONE_ASK });
		assert.equal(started.success, true, JSON.stringify(started));
		const runId = (dataOfReply(started) as { runId: string; status: string }).runId;
		assert.equal((dataOfReply(started) as { status: string }).status, "running");
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const status = dataOfReply(await request(pi.bus, "s2", "status")) as StatusSnapshot;
		assert.equal(status.limits.activeRuns, 1);
		assert.equal(status.limits.usedSpawns, 1);
		assert.equal(status.limits.remainingSpawns, 511);
		assert.equal(status.runs.length, 1);
		assert.equal(status.runs[0]?.waiting.questions.length, 1);
		assert.deepEqual(status.asyncSnapshot.runs, [{ id: runId, kind: "workflow", state: "running" }]);
		// The ask holds its slot while it waits for the main agent, so it is in flight.
		assert.equal(status.limits.activeAsks, 1);
		assert.equal(status.fleet.totalActive, 1);
		assert.equal(status.fleet.omitted, 0);
		assert.deepEqual(Object.keys(status.fleet.entries[0] as object).sort(), ["agent", "goal", "key", "startedAt", "tokens"]);
		assert.equal((status.fleet.entries[0] as { goal: string }).goal, "Review the change.");

		const steered = await request(pi.bus, "st1", "steer", { runId, agent: "reviewer", message: "go on" });
		assert.deepEqual(dataOfReply(steered), { state: "queued" });
		assert.equal(errorOf(await request(pi.bus, "st2", "steer", { runId: "wf-unknown00000", message: "x" })), "UNKNOWN_RUN");
		assert.equal(errorOf(await request(pi.bus, "st3", "steer", { runId, message: "x", colour: "red" })), "INVALID_PARAMS");
		const stopped = await request(pi.bus, "x1", "stop", { runId });
		assert.deepEqual(dataOfReply(stopped), { runId, status: "stopped" });
		assert.equal(errorOf(await request(pi.bus, "x2", "stop", { askId: "ask-x-0" })), "INVALID_PARAMS");
		const cost = dataOfReply(await request(pi.bus, "c2", "cost")) as { unresolvedAsyncChildren: number };
		assert.equal(cost.unresolvedAsyncChildren, 1, "the ask that was cancelled is a row nobody reported usage for");
	});

	it("asks nothing when autoApprove applies", async () => {
		const made = await world({ autoApprove: true });
		const { pi, ui } = await boot(made);
		made.runner.onAsk = (ask) => ask.say("ok", { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 });
		const started = await request(pi.bus, "sp3", "spawn", { kind: "script", name: "Auto", script: ONE_ASK });
		assert.equal(started.success, true, JSON.stringify(started));
		assert.equal(ui.customs, 0);
		assert.equal(ui.confirmations.length, 0);
		const runId = (dataOfReply(started) as { runId: string }).runId;
		await untilThat(() => engineDone(made, runId), "the run to settle");
	});

	it("asks the user before an amend over RPC, and commits the successor that imports the finished work once approved", async () => {
		const made = await world();
		const { pi, ui } = await boot(made);
		made.runner.onAsk = (ask) => ask.say("kept", { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 });
		const started = await request(pi.bus, "ua1", "spawn", { kind: "script", name: "Amendable", script: ONE_ASK });
		const runId = (dataOfReply(started) as { runId: string }).runId;
		await untilThat(() => engineDone(made, runId), "the first run to settle");
		const dialogs = ui.customs;

		const amended = await request(pi.bus, "ua2", "update", {
			runId,
			script: `${ONE_ASK}\nlog("again");`,
			settings: { max_concurrency: 3 },
		});
		assert.equal(amended.success, true, JSON.stringify(amended));
		assert.equal(ui.customs, dialogs + 1, "the amend asked the user once");
		const successor = dataOfReply(amended) as { runId: string; status: string };
		assert.notEqual(successor.runId, runId);
		assert.equal(successor.status, "running");
		// The supersession of the predecessor goes out as a run event, and its record keeps the status on the disk.
		await untilThat(
			() =>
				pi.bus.onChannel(EVENT_CHANNELS.run).some((event) => {
					const run = event as { runId: string; status: string };
					return run.runId === runId && run.status === "superseded";
				}),
			"the run event that names the predecessor superseded",
		);
		assert.equal((await readRun(runsDirectoryOf(made), runId))?.status, "superseded");

		const record = await readRun(runsDirectoryOf(made), successor.runId);
		assert.equal(record?.importedFrom, runId);
		assert.equal(record?.options.maxConcurrency, 3);
		await untilThat(() => engineDone(made, successor.runId), "the successor to settle");
		const settled = await readRun(runsDirectoryOf(made), successor.runId);
		assert.equal(settled?.status, "completed");
		assert.equal(settled?.steps[0]?.state, "cached", "the finished ask of the predecessor is imported by key");
		assert.equal(made.runner.asks.length, 1, "nothing runs again");
	});

	it("answers DECLINED when the user declines an amend over RPC, and leaves the run as it is", async () => {
		const made = await world();
		const { pi, ui } = await boot(made);
		made.runner.onAsk = (ask) => ask.say("kept", { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 });
		const started = await request(pi.bus, "ud1", "spawn", { kind: "script", name: "Kept", script: ONE_ASK });
		const runId = (dataOfReply(started) as { runId: string }).runId;
		await untilThat(() => engineDone(made, runId), "the first run to settle");
		ui.exits.push({ value: "rejected" });

		const amended = await request(pi.bus, "ud2", "update", { runId, script: `${ONE_ASK}\nlog("again");` });
		assert.equal(errorOf(amended), "DECLINED");
		assert.match((amended as { error: { message: string } }).error.message, /The user did not approve the update/);
		assert.equal(ui.customs, 2, "the amend asked, and the refusal is the user's");
		assert.equal((await readRun(runsDirectoryOf(made), runId))?.status, "completed", "the run was not touched");
		assert.equal(made.runner.asks.length, 1, "nothing ran again");
		const status = dataOfReply(await request(pi.bus, "ud3", "status")) as StatusSnapshot;
		assert.deepEqual(
			status.runs.map((run) => run.runId),
			[runId],
			"no successor was started",
		);

		// The same flow on an engine a test holds, to see the map the confirmation keeps: an approval
		// holds its prepared amend for the update that follows it, and a refusal drops the preparation.
		const engine = engineOf(made);
		const amend = { runId, script: `${ONE_ASK}\nlog("again");` };
		const kept = engine as unknown as { approved: Map<string, { kind?: string }> };
		assert.equal(await engine.confirm({ method: "update", params: amend }), true, "the same amend, approved");
		assert.equal(kept.approved.get(JSON.stringify(amend))?.kind, "update", "an approval holds its prepared amend");
		made.ui.exits.push({ value: "rejected" });
		assert.equal(await engine.confirm({ method: "update", params: amend }), false, "the same amend, refused");
		assert.equal(kept.approved.has(JSON.stringify(amend)), false, "a refused amend keeps no prepared entry");
		made.ui.exits.push({ value: "rejected" });
		assert.equal(await engine.confirm({ method: "update", params: amend }), false, "the same amend, refused again");
		assert.equal(kept.approved.has(JSON.stringify(amend)), false, "a second refusal leaves nothing prepared either");
	});

	it("refuses an amend whose script does not typecheck before it asks anything, and leaves the run as it is", async () => {
		const made = await world();
		const { pi, ui } = await boot(made);
		made.runner.onAsk = (ask) => ask.say("kept", { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 });
		const started = await request(pi.bus, "ub1", "spawn", { kind: "script", name: "Typed", script: ONE_ASK });
		const runId = (dataOfReply(started) as { runId: string }).runId;
		await untilThat(() => engineDone(made, runId), "the first run to settle");

		// The changed script does not compile, so the amend dies in its preparation: there is no plan to approve yet.
		const broken = `${ONE_ASK}\nconst count: number = "x";`;
		const amended = await request(pi.bus, "ub2", "update", { runId, script: broken });
		assert.equal(errorOf(amended), "diagnostics");
		assert.equal(ui.customs, 1, "nothing was asked: there was nothing to show");
		assert.equal((await readRun(runsDirectoryOf(made), runId))?.status, "completed", "the run was not touched");
		assert.equal(made.runner.asks.length, 1, "nothing ran again");
	});

	it("discards a run that nothing drives, as the tool does, answers a retry as before, and refuses a run the engine drives", async () => {
		const made = await world({ autoApprove: true });
		const owner = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await owner.createWorkflow({ name: "Zombie", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		await owner.stop({ runId });
		await untilThat(() => stored(made, runId)?.status === "stopped", "the stop to reach the disk");
		// The record says a live process drives the run, as a crash of its owner leaves one, and nothing does.
		const record = (await readRun(runsDirectoryOf(made), runId)) as RunRecord;
		Object.assign(record, { status: "running", ownerPid: process.ppid });
		delete record.endedAt;
		delete record.stopReason;
		await writeRun(runsDirectoryOf(made), record);

		const { pi } = await boot(made);
		const reply = await request(pi.bus, "discard-1", "discard", { runId });
		assert.deepEqual(reply, {
			version: 1,
			requestId: "discard-1",
			success: true,
			data: { runId, status: "stopped", stopReason: "discard" },
		});
		assert.equal(stored(made, runId)?.stopReason, "discard");
		// A retry under the same requestId is answered as before, though a second discard would be refused now.
		pi.bus.emit(RPC_CHANNELS.request, { version: 1, requestId: "discard-1", method: "discard", params: { runId } });
		await untilThat(() => pi.bus.onChannel(RPC_CHANNELS.replyFor("discard-1")).length === 2, "the reply to the retry");
		assert.deepEqual(pi.bus.onChannel(RPC_CHANNELS.replyFor("discard-1"))[1], reply);
		const again = await request(pi.bus, "discard-2", "discard", { runId });
		assert.equal(errorOf(again), "INVALID_PARAMS");

		// A run the engine drives is stopped, not discarded.
		made.runner.onAsk = () => undefined;
		const started = await request(pi.bus, "start", "spawn", { kind: "script", name: "Driven", script: ONE_ASK });
		const driven = (dataOfReply(started) as { runId: string }).runId;
		await untilThat(() => made.runner.asks.length === 2, "the ask of the run over RPC to start");
		const refused = await request(pi.bus, "discard-3", "discard", { runId: driven });
		assert.equal(errorOf(refused), "INVALID_PARAMS");
		assert.match(refused.success ? "" : refused.error.message, /goes on in this session; stop it/);
		assert.equal(stored(made, driven)?.status, "running");
		await request(pi.bus, "stop-1", "stop", { runId: driven });
	});

	it("refuses a control request that names a run of another session", async () => {
		const made = await world({ autoApprove: true });
		const first = await boot(made);
		made.runner.onAsk = () => undefined;
		const started = await request(first.pi.bus, "o1", "spawn", { kind: "script", name: "Owned", script: ONE_ASK });
		const runId = (dataOfReply(started) as { runId: string }).runId;
		const other = await boot(made, { sessionId: "session-2", settings: { autoApprove: true } });
		assert.equal(errorOf(await request(other.pi.bus, "o2", "steer", { runId, agent: "reviewer", message: "x" })), "NOT_OWNED");
		assert.equal(errorOf(await request(other.pi.bus, "o3", "stop", { runId })), "NOT_OWNED");
		assert.equal((dataOfReply(await request(other.pi.bus, "o4", "status")) as StatusSnapshot).runs.length, 0);
		assert.equal((await readRun(runsDirectoryOf(made), runId))?.status, "running", "the other session stopped nothing");
		await request(first.pi.bus, "o5", "stop", { runId });
	});
});

describe("a session start", () => {
	it("resumes every interrupted run at once under resumePolicy auto, and says so", async () => {
		const made = await world();
		const runId = await interruptedRun(made);
		made.runner.onAsk = () => undefined;
		const { ui } = await boot(made, { settings: { resumePolicy: "auto" } });
		await untilThat(() => engineDone(made, runId), "the replayed run to settle");
		assert.equal(made.runner.asks.length, 1, "a replayed ask starts no child");
		assert.equal(ui.customs, 0, "nothing is asked");
		assert.equal(ui.notes.length, 1);
		assert.match(ui.notes[0]?.message ?? "", /Resumed 1 interrupted run\(s\): Interrupted\./);
	});

	it("marks the interrupted runs stopped as discarded under discard, and names them", async () => {
		const made = await world();
		const runId = await interruptedRun(made);
		const { ui } = await boot(made, { settings: { resumePolicy: "discard" } });
		const record = await readRun(runsDirectoryOf(made), runId);
		assert.equal(record?.status, "stopped");
		assert.equal(record?.stopReason, "discard");
		assert.equal(made.runner.asks.length, 1, "nothing runs again");
		assert.equal(ui.selections.length, 0, "nothing is asked");
		assert.equal(ui.notes.length, 1);
		assert.match(ui.notes[0]?.message ?? "", new RegExp(`Discarded 1 interrupted run\\(s\\): Interrupted \\(${runId}\\)\\.`));
	});

	it("asks under ask with one dialog that lists each run, and resumes nothing while nobody chose", async () => {
		const made = await world();
		const runId = await interruptedRun(made);
		const { ui } = await boot(made, { settings: { resumePolicy: "ask" } });
		assert.equal(ui.selections.length, 1);
		assert.deepEqual(ui.selections[0]?.options, ["Resume all", "Select", "Discard all"]);
		const title = ui.selections[0]?.title ?? "";
		assert.match(title, /An interrupted run:/);
		assert.match(
			title,
			new RegExp(`Interrupted \\(${runId}\\): last phase Review, interrupted \\d+ minute\\(s\\) ago, 0\\.0000 USD spent`),
		);
		assert.equal((await readRun(runsDirectoryOf(made), runId))?.stopReason, "interrupted", "nothing was done with the run");
		assert.equal(made.runner.asks.length, 1);
	});

	it("discards every interrupted run when the user chose Discard all, and names them", async () => {
		const made = await world();
		const runId = await interruptedRun(made);
		const ui = new FakeUi();
		ui.choices.push("Discard all");
		await boot(made, { settings: { resumePolicy: "ask" }, ui });
		assert.deepEqual(ui.selections[0]?.options, ["Resume all", "Select", "Discard all"]);
		const record = await readRun(runsDirectoryOf(made), runId);
		assert.equal(record?.status, "stopped");
		assert.equal(record?.stopReason, "discard");
		assert.equal(made.runner.asks.length, 1, "nothing runs again");
		assert.equal(ui.notes.length, 1);
		assert.match(ui.notes[0]?.message ?? "", new RegExp(`Discarded 1 interrupted run\\(s\\): Interrupted \\(${runId}\\)`));
	});

	it("starts the session anyway when the dialog for the interrupted runs throws, and leaves the runs alone", async () => {
		const made = await world();
		const runId = await interruptedRun(made);
		const ui = new FakeUi();
		ui.select = () => Promise.reject(new Error("the dialog is broken"));
		const { pi } = await boot(made, { settings: { resumePolicy: "ask" }, ui });
		const record = await readRun(runsDirectoryOf(made), runId);
		assert.equal(record?.stopReason, "interrupted", "a dialog that threw changed nothing");
		assert.equal(made.runner.asks.length, 1, "nothing resumed");
		assert.equal(ui.notes.length, 0);
		const answer = await callTool(pi, "workflow_run", { action: "list" });
		assert.equal(answer.isError, undefined, answer.text);
		assert.match(answer.text, new RegExp(runId), "the session is up and answers with the run it found");
	});

	it("resumes what the user chose under ask", async () => {
		const made = await world();
		const runId = await interruptedRun(made);
		made.runner.onAsk = () => undefined;
		const ui = new FakeUi();
		ui.choices.push("Select");
		ui.answers.push(true);
		await boot(made, { settings: { resumePolicy: "ask" }, ui });
		assert.equal(ui.confirmations.length, 1, "Select asks about each run");
		await untilThat(() => engineDone(made, runId), "the resumed run to settle");
		assert.equal(made.runner.asks.length, 1, "a replayed ask starts no child");

		const other = await interruptedRun(made);
		const again = new FakeUi();
		again.choices.push("Resume all");
		await boot(made, { settings: { resumePolicy: "ask" }, ui: again });
		await untilThat(() => engineDone(made, other), "the second resumed run to settle");
	});

	it("resumes nothing where no user can be asked, and names the calls to make", async () => {
		const made = await world();
		const runId = await interruptedRun(made);
		const { ui } = await boot(made, { settings: { resumePolicy: "ask" }, mode: "print" });
		assert.equal(ui.customs, 0);
		assert.equal(ui.selections.length, 0);
		assert.equal(ui.notes.length, 1);
		assert.match(ui.notes[0]?.message ?? "", /workflow_run \(action "resume"\)/);
		assert.match(ui.notes[0]?.message ?? "", new RegExp(runId));
		assert.equal((await readRun(runsDirectoryOf(made), runId))?.stopReason, "interrupted");
	});

	it("reads resumeOnReload after a reload, whatever resumePolicy says", async () => {
		const made = await world();
		const runId = await interruptedRun(made);
		made.runner.onAsk = () => undefined;
		await boot(made, { settings: { resumePolicy: "discard", resumeOnReload: "auto" }, reason: "reload" });
		await untilThat(() => engineDone(made, runId), "the reloaded session to resume the run");
		assert.equal(made.runner.asks.length, 1);

		const other = await interruptedRun(made);
		await boot(made, { settings: { resumePolicy: "auto", resumeOnReload: "discard" }, reason: "reload", sessionId: "session-1" });
		assert.equal((await readRun(runsDirectoryOf(made), other))?.stopReason, "discard");
	});

	it("ends the commands a lost owner left running at a session start, but not those of a run another process drives", {
		skip: POSIX_ONLY,
	}, async () => {
		const made = await world();
		const lost = await interruptedRun(made);
		const driven = await interruptedRun(made);
		// The second run reads as driven by a live process: its record says running and names a pid that is alive.
		const record = (await readRun(runsDirectoryOf(made), driven)) as RunRecord;
		Object.assign(record, { status: "running", ownerPid: process.ppid });
		delete record.endedAt;
		delete record.stopReason;
		await writeRun(runsDirectoryOf(made), record);
		const stray = strayCommand();
		const kept = strayCommand();
		try {
			await writeFile(join(runsDirectoryOf(made), lost, "commands.json"), JSON.stringify([stray.entry]));
			await writeFile(join(runsDirectoryOf(made), driven, "commands.json"), JSON.stringify([kept.entry]));
			// The command of the run nothing drives was started here, so its start time is known here.
			setProcessStartTimes(new Map([[stray.pid, Date.parse(stray.entry.startedAt)]]));
			const { ui } = await boot(made, { settings: { resumePolicy: "discard" } });
			await untilThat(() => !isAlive(stray.pid), "the command of the run nothing drives to end");
			await assert.rejects(stat(join(runsDirectoryOf(made), lost, "commands.json")), "nothing is on record for it any more");
			// The other run is left alone, command and record alike.
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.ok(isAlive(kept.pid), "the command of a run another process drives goes on");
			assert.equal(
				readFileSync(join(runsDirectoryOf(made), driven, "commands.json"), "utf8"),
				JSON.stringify([kept.entry]),
				"its record of commands is as it was",
			);
			assert.equal(stored(made, driven)?.status, "running");
			const told = ui.notes.filter((note) => /command\(s\).*lost|lost .*command/i.test(note.message));
			assert.equal(told.length, 1, `the user is told of what was ended: ${JSON.stringify(ui.notes)}`);
			assert.match(told[0]?.message ?? "", new RegExp(lost));
		} finally {
			setProcessStartTimes(undefined);
			endGroup(stray.pid);
			endGroup(kept.pid);
		}
	});

	it("deletes the finished runs past their retention, and keeps the ones inside it", async () => {
		const made = await world();
		const aged = await interruptedRun(made);
		const kept = await interruptedRun(made);
		const directory = runsDirectoryOf(made);
		const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
		const record = (await readRun(directory, aged)) as RunRecord;
		Object.assign(record, { status: "completed", createdAt: old, startedAt: old, endedAt: old, ownerPid: 999_999 });
		delete record.stopReason;
		await writeRun(directory, record);
		await boot(made, { settings: { retentionDays: 14, resumePolicy: "discard" } });
		assert.equal(existsSync(join(directory, aged)), false, "a run of twenty days goes");
		assert.equal(existsSync(join(directory, kept)), true, "a run of today stays");
	});
});

describe("a session shutdown", () => {
	it("marks the runs that go on interrupted, stops their children, and sends nothing to the model", async () => {
		const made = await world({ autoApprove: true });
		const { pi, ui } = await boot(made);
		made.runner.onAsk = () => undefined;
		const started = await request(pi.bus, "k1", "spawn", { kind: "script", name: "Going", script: ONE_ASK });
		const runId = (dataOfReply(started) as { runId: string }).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		assert.equal(ui.shown("pi-subflow"), true);
		await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, {});
		const record = await readRun(runsDirectoryOf(made), runId);
		assert.equal(record?.status, "stopped");
		assert.equal(record?.stopReason, "interrupted");
		assert.equal(made.runner.inFlight, 0);
		assert.equal(pi.messages.length, 0, "no notice starts a turn while the process leaves");
		assert.equal(ui.shown("pi-subflow"), false);
	});

	it("wakes the model for the completion of a run and for a question of a subagent after the user aborted the main agent", async () => {
		const made = await world({ autoApprove: true });
		const { pi } = await boot(made);
		made.runner.onAsk = () => undefined;
		const started = await request(pi.bus, "k2", "spawn", { kind: "script", name: "Background", script: ONE_ASK });
		const runId = (dataOfReply(started) as { runId: string }).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const notices = () => pi.messages.filter((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.deepEqual(notices(), []);

		// The user presses Esc on the main agent: pi settles its run as aborted, and no turn runs from then on.
		await pi.fire("agent_start", { type: "agent_start" }, {});
		await pi.fire("agent_settled", { type: "agent_settled", aborted: true }, {});
		assert.equal(notices().length, 0, "the abort itself is nothing the model is told of");

		// A subagent asks: the model is woken to answer.
		made.runner.asks[0]?.question("Which file do you mean?");
		await untilThat(() => notices().length === 1, "the notice of the question");
		assert.equal(notices()[0]?.details?.kind, "question");
		assert.equal(notices()[0]?.triggerTurn, true, "no turn runs, so the notice starts one");
		assert.equal(notices()[0]?.deliverAs, "followUp");

		// The run goes on in the background after the abort, and settles: the model is woken for that too.
		made.runner.asks[0]?.say("done");
		await untilThat(() => engineDone(made, runId), "the run to settle");
		await untilThat(() => notices().length === 2, "the notice of the completion");
		assert.equal(notices()[1]?.details?.kind, "completed");
		assert.equal(notices()[1]?.triggerTurn, true, "the completion of a run the abort left in the background is news");
		assert.equal(notices()[1]?.deliverAs, "followUp");
	});
});

describe("a compaction of the session", () => {
	/** The notices pi was handed, in order. */
	const noticesOf = (pi: FakePi) => pi.messages.filter((message) => message.customType === NOTICE_CUSTOM_TYPE);

	/** The cards of one kind in the transcript, in order. */
	const cardsOf = (pi: FakePi, kind: string) => pi.entriesOf(CARD_ENTRY_TYPE).filter((card) => card.kind === kind);

	it("holds a notice while the session compacts, so no turn starts in the middle of it", async () => {
		const made = await world({ autoApprove: true });
		const { pi } = await boot(made);
		made.runner.onAsk = () => undefined;
		const started = await request(pi.bus, "co1", "spawn", { kind: "script", name: "Compacting", script: ONE_ASK });
		assert.equal(started.success, true, JSON.stringify(started));
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");

		await pi.fire("session_before_compact", { type: "session_before_compact", reason: "manual", willRetry: false }, {});
		made.runner.asks[0]?.question("Which file do you mean?");
		await untilThat(() => cardsOf(pi, "question").length === 1, "the card of the question");
		assert.deepEqual(noticesOf(pi), [], "nothing starts a turn while pi summarizes");

		await pi.fire("session_compact", { type: "session_compact", reason: "manual" }, {});
		await untilThat(() => noticesOf(pi).length === 1, "the question after the compaction");
		assert.equal(noticesOf(pi)[0]?.details?.kind, "question");
		assert.equal(noticesOf(pi)[0]?.triggerTurn, true, "the compaction is over, so the notice starts the turn");
		assert.equal(noticesOf(pi)[0]?.deliverAs, "followUp");
	});

	it("says a question held through two overlapping compactions once, as the held notice and not as a reminder too", async () => {
		const made = await world({ autoApprove: true });
		const { pi } = await boot(made);
		made.runner.onAsk = () => undefined;
		await request(pi.bus, "co6", "spawn", { kind: "script", name: "Overlapping", script: ONE_ASK });
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");

		await pi.fire("session_before_compact", { type: "session_before_compact", reason: "manual", willRetry: false }, {});
		made.runner.asks[0]?.question("Which file do you mean?");
		await untilThat(() => cardsOf(pi, "question").length === 1, "the card of the question");
		// A second compaction begins while the notice of the question waits: its key is in the record, so
		// the second begin remembers it, and the notice goes out once when the last compaction ends.
		await pi.fire("session_before_compact", { type: "session_before_compact", reason: "manual", willRetry: false }, {});
		await pi.fire("session_compact", { type: "session_compact", reason: "manual" }, {});
		assert.deepEqual(noticesOf(pi), [], "the second compaction still runs");

		await pi.fire("session_compact_failed", { type: "session_compact_failed", reason: "manual", aborted: true }, {});
		await untilThat(() => noticesOf(pi).length === 1, "the question after both compactions");
		assert.match(noticesOf(pi)[0]?.content ?? "", /asks a question and waits/, "the announcement, and not a reminder");
	});

	it("says a question again after a manual compaction, since the turn that would have answered it was aborted", async () => {
		const made = await world({ autoApprove: true });
		const { pi } = await boot(made);
		made.runner.onAsk = () => undefined;
		const started = await request(pi.bus, "co2", "spawn", { kind: "script", name: "Stranded", script: ONE_ASK });
		assert.equal(started.success, true, JSON.stringify(started));
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		made.runner.asks[0]?.question("Which file do you mean?");
		await untilThat(() => noticesOf(pi).length === 1, "the question notice");

		await pi.fire("session_before_compact", { type: "session_before_compact", reason: "manual", willRetry: false }, {});
		assert.equal(noticesOf(pi).length, 1, "the compaction itself says nothing");
		await pi.fire("session_compact", { type: "session_compact", reason: "manual" }, {});
		await untilThat(() => noticesOf(pi).length === 2, "the reminder");

		const [announcement, reminder] = noticesOf(pi);
		assert.equal(reminder?.details?.kind, "question");
		assert.equal(reminder?.details?.questionId, announcement?.details?.questionId, "the reminder names the same question");
		assert.match(reminder?.content ?? "", /^Reminder: /);
		assert.ok((reminder?.content ?? "").endsWith(announcement?.content ?? ""), "the reminder says what the announcement said");
		assert.equal(reminder?.triggerTurn, true, "the model is woken to answer it");
	});

	it("says nothing again after an automatic compaction, which aborts no turn", async () => {
		const made = await world({ autoApprove: true });
		const { pi } = await boot(made);
		made.runner.onAsk = () => undefined;
		await request(pi.bus, "co3", "spawn", { kind: "script", name: "Threshold", script: ONE_ASK });
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		made.runner.asks[0]?.question("Which file do you mean?");
		await untilThat(() => noticesOf(pi).length === 1, "the question notice");

		await pi.fire("session_before_compact", { type: "session_before_compact", reason: "threshold", willRetry: false }, {});
		await pi.fire("session_compact", { type: "session_compact", reason: "threshold" }, {});
		assert.equal(noticesOf(pi).length, 1, "an automatic compaction strands no announcement");
	});

	it("drops a held notice that is news no more when the compaction ends", async () => {
		const made = await world({ autoApprove: true });
		const { pi } = await boot(made);
		made.runner.onAsk = () => undefined;
		const started = await request(pi.bus, "co4", "spawn", { kind: "script", name: "Outdated", script: ONE_ASK });
		const runId = (dataOfReply(started) as { runId: string }).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");

		await pi.fire("session_before_compact", { type: "session_before_compact", reason: "manual", willRetry: false }, {});
		made.runner.asks[0]?.question("Which file do you mean?");
		await untilThat(() => cardsOf(pi, "question").length === 1, "the card of the question");
		assert.deepEqual(noticesOf(pi), [], "the question waits for the compaction to end");

		await request(pi.bus, "co5", "stop", { runId });
		await pi.fire("session_compact", { type: "session_compact", reason: "manual" }, {});
		await untilThat(() => noticesOf(pi).some((message) => message.details?.kind === "stopped"), "the notice of the stopped run");
		assert.equal(
			noticesOf(pi).some((message) => message.details?.kind === "question"),
			false,
			"nobody waits for the question any more",
		);
	});
});

describe("a change of the model or of the thinking level of the session", () => {
	it("reaches the runs that start from then on, since `/model` fires no session_start", async () => {
		const made = await world();
		const ui = new FakeUi();
		const pi = new FakePi();
		pi.agentDir = made.agentDir;
		pi.settings = { subflow: { autoApprove: true } };
		sessions.push(pi);
		const facts = { ...made.facts, model: "prov/old-model", thinking: "low" };
		registerWorkflowExtensionWith(
			pi.api(),
			extensionOptions(made, { context: engineContextOf(ui, facts), rawSettings: pi.settings.subflow }),
		);
		await pi.fire("session_start", { type: "session_start", reason: "startup" }, sessionContextOf(ui, facts));
		made.runner.onAsk = (ask) => ask.say("ok");
		const spawn = async (id: string, name: string): Promise<string> => {
			const reply = await request(pi.bus, id, "spawn", { kind: "delegate", name, tasks: [{ task: name }] });
			assert.equal(reply.success, true, JSON.stringify(reply));
			const runId = (dataOfReply(reply) as { runId: string }).runId;
			await untilThat(() => engineDone(made, runId), `the run ${name} to settle`);
			return runId;
		};

		const first = await spawn("m1", "first");
		assert.equal(stored(made, first)?.options.subagentModel, "prov/old-model");
		assert.equal(made.runner.requests[0]?.defaultModel, "prov/old-model");
		assert.equal(made.runner.requests[0]?.defaultThinking, "low");

		// The user runs /model, or cycles with Ctrl+P: pi fires model_select, and thinking_level_select
		// when the thinking level changes with it. No session starts again.
		await pi.fire(
			"model_select",
			{
				type: "model_select",
				model: { provider: "prov", id: "new-model" },
				previousModel: { provider: "prov", id: "old-model" },
				source: "set",
			},
			sessionContextOf(ui, { ...facts, model: "prov/new-model" }),
		);
		await pi.fire(
			"thinking_level_select",
			{ type: "thinking_level_select", level: "high", previousLevel: "low" },
			sessionContextOf(ui, { ...facts, model: "prov/new-model", thinking: "high" }),
		);
		const second = await spawn("m2", "second");
		assert.equal(stored(made, second)?.options.subagentModel, "prov/new-model", "a run that starts from now names the new model");
		assert.equal(made.runner.requests[1]?.defaultModel, "prov/new-model");
		assert.equal(made.runner.requests[1]?.defaultThinking, "high", "and its subagents get the new thinking level");
		assert.equal(
			stored(made, first)?.options.subagentModel,
			"prov/old-model",
			"a run that started before keeps the model it was given",
		);
	});
});

describe("a snippet", () => {
	it("runs synchronously and answers its value", async () => {
		const made = await world();
		const engine = engineOf(made);
		const result = await engine.evalSnippet(
			{ text: 'const parts = ["a", "b"];\nreturn parts.join("-");', path: "snippet.ts" },
			5000,
		);
		assert.deepEqual(result, { ok: true, data: { value: "a-b" } });
		assert.equal(engine.runs().length, 0, "a snippet makes no run");
	});

	it("fails with its diagnostics, with the error it threw, or with its timeout", async () => {
		const made = await world();
		const engine = engineOf(made);
		const broken = await engine.evalSnippet({ text: 'const count: number = "x";\nreturn count;', path: "s.ts" }, 5000);
		assert.equal((broken as { code: string }).code, "diagnostics");
		const thrown = await engine.evalSnippet({ text: 'throw new Error("boom");', path: "s.ts" }, 5000);
		assert.equal((thrown as { code: string }).code, "eval_failed");
		const failure = (thrown as { data: { name: string; message: string } }).data;
		assert.equal(failure.name, "Error");
		assert.equal(failure.message, "boom");
		// A command that takes two seconds is cut off with the snippet.
		const slow = await engine.evalSnippet(
			{ text: 'const out = await world.run("sleep", ["2"]);\nreturn out.exitCode;', path: "s.ts" },
			150,
		);
		assert.equal((slow as { code: string }).code, "timeout");
		assert.equal(
			(await engine.evalSnippet({ text: "return 1;", path: "s.ts" }, 0)).ok,
			false,
			"a timeout is a number above zero",
		);
	});

	it("asks the user before it runs a command", async () => {
		const made = await world();
		const engine = engineOf(made);
		const run = 'const out = await world.run("echo", ["hi"]);\nreturn out.stdout.trim();';
		assert.deepEqual(await engine.evalSnippet({ text: run, path: "s.ts" }, 5000), { ok: true, data: { value: "hi" } });
		assert.match(made.ui.confirmations[0]?.message ?? "", /echo hi/);
		made.ui.answers.push(false);
		const refused = await engine.evalSnippet({ text: run, path: "s.ts" }, 5000);
		assert.equal(refused.ok, false, "a command the user did not approve does not run");
		assert.match(refused.ok ? "" : refused.message, /The user did not approve the command/);
	});

	it("says where no user can be asked that the command did not run because nobody was asked, and how to run it without asking", async () => {
		const made = await world();
		const print = { ...engineContextOf(made.ui, made.facts), mode: "print" as const };
		const run = 'const out = await world.run("echo", ["hi"]);\nreturn out.stdout.trim();';
		const unasked = engineOf(made, { context: print });
		const refused = await unasked.evalSnippet({ text: run, path: "s.ts" }, 5000);
		assert.equal(refused.ok, false);
		const message = refused.ok ? "" : refused.message;
		assert.match(message, /Nobody can be asked to approve the command in print mode, so it did not run/);
		assert.match(message, /PI_SUBFLOW_AUTO_APPROVE=1/);
		assert.equal(made.ui.confirmations.length, 0, "nobody was asked");

		const automatic = engineOf(made, { context: print, rawSettings: { autoApprove: true } });
		assert.deepEqual(await automatic.evalSnippet({ text: run, path: "s.ts" }, 5000), { ok: true, data: { value: "hi" } });
	});

	it("starts nothing for a signal that is aborted already, and ends the snippet and its command when the signal fires", async () => {
		const made = await world();
		const engine = engineOf(made);
		const gone = new AbortController();
		gone.abort();
		const never = await engine.evalSnippet({ text: "return 1;", path: "s.ts" }, 5000, { signal: gone.signal });
		assert.equal(never.ok, false, "a call that was aborted runs no snippet");
		assert.equal((never as { code: string }).code, "aborted");
		assert.match((never as { message: string }).message, /user cancelled/);

		// A command that writes its pid and then sleeps: the call is aborted while the command runs.
		const pidFile = join(made.cwd, "pid.txt");
		const controller = new AbortController();
		let guard: NodeJS.Timeout | undefined;
		const running = engine.evalSnippet(
			{ text: 'const out = await world.run("sh", ["-c", "echo $$ > pid.txt; sleep 8"]);\nreturn out.exitCode;', path: "s.ts" },
			60_000,
			{ signal: controller.signal },
		);
		const tooLate = new Promise<"still running">((resolve) => {
			guard = setTimeout(() => resolve("still running"), 4000);
		});
		await untilThat(() => existsSync(pidFile), "the command to start");
		const pid = Number((await readFile(pidFile, "utf8")).trim());
		assert.ok(Number.isInteger(pid) && pid > 0 && isAlive(pid), `the command of the snippet runs as ${pid}`);

		controller.abort();
		const answer = (await Promise.race([running, tooLate])) as Exclude<Awaited<typeof running>, "still running">;
		clearTimeout(guard);
		assert.notEqual(answer, "still running", "the call ends when its signal fires, and not when the command would have ended");
		assert.equal(answer.ok, false);
		assert.equal((answer as { code: string }).code, "aborted");
		assert.match((answer as { message: string }).message, /user cancelled/);
		await untilThat(() => !isAlive(pid), "the command the snippet started to end", 5000);
	});

	it("ends the command a snippet started when its time runs out, the same way", async () => {
		const made = await world();
		const engine = engineOf(made);
		const pidFile = join(made.cwd, "pid.txt");
		const answer = await engine.evalSnippet(
			{ text: 'const out = await world.run("sh", ["-c", "echo $$ > pid.txt; sleep 8"]);\nreturn out.exitCode;', path: "s.ts" },
			1500,
		);
		assert.equal((answer as { code: string }).code, "timeout");
		const pid = Number((await readFile(pidFile, "utf8")).trim());
		await untilThat(() => !isAlive(pid), "the command of the snippet that ran out of its time to end", 5000);
	});

	it("reads the workspace through the ops a snippet has: glob, read, and grep", async () => {
		const made = await world();
		const engine = engineOf(made);
		await writeFile(join(made.cwd, "base.txt"), "base\n");
		const result = await engine.evalSnippet(
			{
				text: [
					'const found = await files.glob("*.txt");',
					'const text = await files.read("base.txt");',
					'const hits = await files.grep("base", "*.txt");',
					'log("looked around");',
					"return { found, text, hits };",
				].join("\n"),
				path: "s.ts",
			},
			5000,
		);
		assert.deepEqual(result, {
			ok: true,
			data: { value: { found: ["base.txt"], text: "base\n", hits: [{ path: "base.txt", line: 1, text: "base" }] } },
		});
	});

	it("answers the git questions of a snippet from the repository of the workspace", async () => {
		const made = await world();
		makeRepository(made);
		await writeFile(join(made.cwd, "base.txt"), "base\nchanged\n");
		const engine = engineOf(made);
		const result = await engine.evalSnippet(
			{
				text: [
					"const status = await git.status();",
					"const changed = await git.changedFiles();",
					'const patch = await git.diff("HEAD", "base.txt");',
					"const history = await git.log(10);",
					"return {",
					"	clean: status.clean,",
					"	staged: status.staged,",
					"	unstaged: status.unstaged,",
					"	changed,",
					'	patchHasChange: patch.includes("+changed"),',
					"	subjects: history.map((commit) => commit.subject),",
					"	authors: history.map((commit) => commit.author),",
					"};",
				].join("\n"),
				path: "s.ts",
			},
			5000,
		);
		assert.deepEqual(result, {
			ok: true,
			data: {
				value: {
					clean: false,
					staged: [],
					unstaged: ["base.txt"],
					changed: ["base.txt"],
					patchHasChange: true,
					subjects: ["base"],
					authors: ["A Test"],
				},
			},
		});
	});

	it("refuses an op a snippet has none of, and answers log with nothing", async () => {
		const made = await world();
		const engine = engineOf(made);
		const result = await engine.evalSnippet(
			{
				text: [
					// The host global every request of the facade goes through; the sandbox has it, no facade declares it.
					"// @ts-ignore the facade declares no host.",
					"const host = __wf as (request: Record<string, unknown>) => Promise<unknown>;",
					'const logged = (await host({ op: "log", message: "a note" })) === undefined;',
					"const unnamed = await host({}).catch((error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }));",
					'const named = await host({ op: "transmogrify" }).catch((error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }));',
					"return { logged, unnamed, named };",
				].join("\n"),
				path: "s.ts",
			},
			5000,
		);
		assert.deepEqual(result, {
			ok: true,
			data: {
				value: {
					logged: true,
					unnamed: {
						code: "Unsupported",
						message: "An eval snippet has args, run, log, files, git, and world.run; it cannot call that.",
					},
					named: {
						code: "Unsupported",
						message: "An eval snippet has args, run, log, files, git, and world.run; it cannot call transmogrify.",
					},
				},
			},
		});
	});
});

describe("the doctor, the panel, and the monitor", () => {
	it("checks that the pi child, the sandbox, the compiler, git, and the storage directory work", async () => {
		const made = await world({ nope: 1 });
		const engine = createEngine(made.pi, { ...extensionOptions(made), piCommand: ["node", "--version"] });
		made.engines.push(engine);
		const lines = await engine.doctor();
		const levelOf = (name: string): string | undefined => lines.find((line) => line.name === name)?.level;
		assert.deepEqual(
			lines.slice(0, 4).map((line) => line.name),
			["pi child", "sandbox", "compiler", "git"],
			JSON.stringify(lines),
		);
		// A workspace that is no repository is a warning of its own, between git and storage.
		assert.equal(lines.filter((line) => line.name === "git").length, 2);
		assert.equal(lines.find((line) => line.name === "storage")?.level, "ok");
		for (const name of ["pi child", "sandbox", "compiler", "storage"])
			assert.equal(levelOf(name), "ok", `${name}: ${JSON.stringify(lines)}`);
		assert.ok(
			lines.some((line) => line.level === "warning" && /subflow\.nope/.test(line.message)),
			JSON.stringify(lines),
		);
	});

	it("names every agent definition file that cannot be used, with its reason and its path, and no other", async () => {
		const made = await world();
		const engine = createEngine(made.pi, {
			...extensionOptions(made),
			piCommand: ["node", "--version"],
			trusted: true,
		});
		made.engines.push(engine);
		const project = join(made.cwd, ".pi", "agents");
		const user = join(made.agentDir, "agents");
		await Promise.all([mkdir(project, { recursive: true }), mkdir(user, { recursive: true })]);
		await Promise.all([
			writeFile(
				join(project, "reviewer.md"),
				"---\nversion: 1\nname: reviewer\ndescription: Reviews a diff for defects.\n---\nYou review code.\n",
			),
			// A description that says nothing, and a name that is not the file name.
			writeFile(join(project, "mute.md"), '---\nversion: 1\nname: mute\ndescription: ""\n---\nYou say nothing.\n'),
			writeFile(join(user, "other.md"), "---\nversion: 1\nname: another\ndescription: Does something.\n---\nBody.\n"),
		]);
		// The doctor reads the directory of the user the way the package does: the session was given the same one.
		const earlier = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = made.agentDir;
		const lines = await engine.doctor().finally(() => {
			if (earlier === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = earlier;
		});

		const invalid = engine.agentDefinitions().filter(isInvalidAgentDefinition);
		assert.deepEqual(invalid.map((entry) => entry.path).sort(), [join(project, "mute.md"), join(user, "other.md")].sort());
		const warnings = lines.filter((line) => line.name === "agent definitions");
		assert.equal(warnings.length, 2, JSON.stringify(lines));
		assert.ok(
			warnings.every(
				(line) =>
					line.level === "warning" &&
					line.fix === "Fix the file by hand: a definition has a version of 1, a name equal to its file name, and a description.",
			),
			JSON.stringify(warnings),
		);
		assert.deepEqual(
			warnings.map((line) => line.message).sort(),
			invalid.map((entry) => `${entry.path} cannot be used: ${entry.reason}`).sort(),
		);
	});

	it("shows the live panel while a run goes on and the widget is wanted, and asks for a frame when a run or the second changed", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Panel", origin: { kind: "script", text: ONE_ASK } })).runId;
		assert.equal(made.ui.shown("pi-subflow"), true);
		engine.setPanel(false);
		assert.equal(made.ui.shown("pi-subflow"), false);
		engine.setPanel(true);
		assert.equal(made.ui.shown("pi-subflow"), true);
		// A paused run changes no more by itself: only the clock of the engine asks for the next frame, once a second.
		await engine.pause({ runId });
		await new Promise((resolve) => setTimeout(resolve, 300));
		const frames = made.ui.tui.renders;
		await new Promise((resolve) => setTimeout(resolve, 2200));
		const asked = made.ui.tui.renders - frames;
		assert.ok(asked >= 1 && asked <= 4, `about one frame a second while nothing changes: ${asked}`);
		await engine.stop({ runId });
		assert.equal(made.ui.shown("pi-subflow"), false);

		// Where the clock stands still, no frame is asked for: neither a run nor the second changed.
		const frozen = await world();
		const clocked = engineOf(frozen, { now: () => 1_700_000_000_500 });
		frozen.runner.onAsk = () => undefined;
		const still = dataOf(await clocked.createWorkflow({ name: "Still", origin: { kind: "script", text: ONE_ASK } })).runId;
		await clocked.pause({ runId: still });
		await new Promise((resolve) => setTimeout(resolve, 300));
		const before = frozen.ui.tui.renders;
		await new Promise((resolve) => setTimeout(resolve, 1300));
		assert.equal(frozen.ui.tui.renders, before, "no frame while neither a run nor the second changed");
		await clocked.stop({ runId: still });

		const quiet = await world({ widget: false });
		const without = engineOf(quiet);
		quiet.runner.onAsk = () => undefined;
		const hidden = dataOf(await without.createWorkflow({ name: "Hidden", origin: { kind: "script", text: ONE_ASK } })).runId;
		assert.equal(quiet.ui.widgets.length, 0, "the setting `widget: false` leaves no panel at all");
		await without.stop({ runId: hidden });
	});

	it("folds and expands the live panel with ctrl+o, the key pi expands its tool output with", async () => {
		const made = await world();
		made.runner.onAsk = () => undefined;
		const { pi, ui } = await boot(made);
		const started = await callTool(pi, "workflow", {
			action: "create",
			name: "Panel",
			script: TWO_ASKS,
		});
		assert.equal(started.isError, undefined, started.text);
		assert.equal(pi.shortcuts.size, 0, "the panel takes no key of its own: `ctrl+o` is pi's");
		const painted = (): string[] => ui.renderWidget("pi-subflow", 120).map((line) => stripTerminalSequences(line));
		await untilThat(() => painted().join("\n").includes("reader"), "the two steps of the asks");
		// One run shows every live step on a line of its own from the start: `ctrl+o` folds it back to the glance.
		const expanded = painted();
		assert.match(expanded.join("\n"), /ctrl\+o fold/);
		assert.equal(expanded.length, 5, JSON.stringify(expanded));
		const finderLine = expanded.find((line) => line.includes("finder"));
		const readerLine = expanded.find((line) => line.includes("reader"));
		assert.ok(finderLine !== undefined && readerLine !== undefined, JSON.stringify(expanded));
		assert.notEqual(finderLine, readerLine, "the expanded form gives each step a line of its own");
		assert.ok(
			expanded.some((line) => line.includes("finder · Find the retry path.")),
			JSON.stringify(expanded),
		);
		assert.ok(
			expanded.some((line) => line.includes("reader · Read the retry path.")),
			JSON.stringify(expanded),
		);
		// The user presses `ctrl+o`: pi expands the tool output of its transcript, and the panel folds with it.
		ui.toolsExpanded = true;
		const folded = painted();
		assert.match(folded.join("\n"), /ctrl\+o expand/);
		// The glance packs both steps into the one now-line that ends in `/workflow`.
		assert.equal(folded.length, 4, JSON.stringify(folded));
		assert.equal(
			folded.find((line) => line.includes("finder")),
			folded.find((line) => line.includes("reader")),
		);
		ui.toolsExpanded = false;
		const again = painted();
		assert.match(again.join("\n"), /ctrl\+o fold/);
		assert.notEqual(
			again.find((line) => line.includes("finder")),
			again.find((line) => line.includes("reader")),
		);
	});

	it("asks for a frame of the pulse about every 150 ms while a step works", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Pulse", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.ui.renderWidget("pi-subflow", 120).length > 0, "the panel");
		// The step works and never settles: its glyph moves, and the panel asks for the next frame of the pulse.
		await new Promise((resolve) => setTimeout(resolve, 300));
		const frames = made.ui.tui.renders;
		await new Promise((resolve) => setTimeout(resolve, 2000));
		const asked = made.ui.tui.renders - frames;
		assert.ok(asked >= 8 && asked <= 22, `about a frame every 150 ms while a step works, not one a second: ${asked}`);
		await engine.stop({ runId });
	});

	it("keeps the form a command set when the key changes while the panel is hidden", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Hidden", origin: { kind: "script", text: TWO_ASKS } })).runId;
		const painted = (): string => made.ui.renderWidget("pi-subflow", 120).join("\n");
		await untilThat(() => painted().includes("finder"), "the steps of the asks");
		assert.match(painted(), /ctrl\+o fold/, "the panel opens expanded");
		// The user folds the panel, removes it, and presses the key while nothing shows: presses made while
		// the panel is hidden fold pi's tool output, and are not replayed at the next run.
		engine.setPanelExpanded(false);
		assert.match(painted(), /ctrl\+o expand/);
		engine.setPanel(false);
		made.ui.toolsExpanded = true;
		engine.setPanel(true);
		assert.match(painted(), /ctrl\+o expand/, "the press made while the panel was hidden says nothing of its form");
		// A press the panel can see still turns it.
		made.ui.toolsExpanded = false;
		assert.match(painted(), /ctrl\+o fold/);
		// So does a press that came before a command set the form: it is behind that choice, not after it.
		made.ui.toolsExpanded = true;
		engine.setPanelExpanded(false);
		assert.match(painted(), /ctrl\+o expand/, "the key behind the command does not undo it");
		await engine.stop({ runId });
	});

	it("asks for no frame of the pulse while the only run waits for an answer", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => ask.question("Which file?");
		const runId = dataOf(await engine.createWorkflow({ name: "Held", origin: { kind: "script", text: ONE_ASK } })).runId;
		const shown = (): string => made.ui.renderWidget("pi-subflow", 120).join("\n");
		await untilThat(() => shown().includes("waiting for your answer"), "the panel to say what the run waits for");
		// The run waits for the user: no glyph of the panel moves, so only the clock of the engine asks for a frame.
		await new Promise((resolve) => setTimeout(resolve, 300));
		const frames = made.ui.tui.renders;
		await new Promise((resolve) => setTimeout(resolve, 2200));
		const asked = made.ui.tui.renders - frames;
		assert.ok(asked >= 1 && asked <= 4, `about one frame a second while the run waits, not one every 150 ms: ${asked}`);
		await engine.stop({ runId });
	});

	it("asks for no frame of the pulse while the monitor covers the panel", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Covered", origin: { kind: "script", text: ONE_ASK } })).runId;
		made.ui.hold = true;
		const opened = engine.openMonitor();
		try {
			await untilThat(() => made.ui.open.length === 1, "the monitor");
			// The panel is covered: a frame of its pulse would paint nothing, and the monitor keeps its own 250 ms timer.
			await new Promise((resolve) => setTimeout(resolve, 300));
			const frames = made.ui.tui.renders;
			await new Promise((resolve) => setTimeout(resolve, 2200));
			const asked = made.ui.tui.renders - frames;
			assert.ok(asked >= 2, `the monitor paints on its own timer: ${asked}`);
			assert.ok(asked <= 18, `the monitor paints on its own timer, not one frame every 150 ms of the covered panel: ${asked}`);
		} finally {
			made.ui.close(undefined);
			await opened;
		}
		await engine.stop({ runId });
	});

	it("opens the monitor in the terminal UI, and puts what it closes with in the editor", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Monitor", origin: { kind: "script", text: ONE_ASK } })).runId;
		made.ui.hold = true;
		const opened = engine.openMonitor();
		await untilThat(() => made.ui.open.length === 1, "the monitor");
		assert.match(made.ui.renderTop(120).join("\n"), /Monitor/);
		made.ui.close({ kind: "steer", runId, runName: "Monitor", agent: "reviewer", text: "hurry" });
		await opened;
		assert.equal(made.ui.editor.length, 1);
		assert.match(made.ui.editor[0] ?? "", /workflow_steer/);
		assert.match(made.ui.editor[0] ?? "", /hurry/);
		await engine.stop({ runId });
	});

	it("tells the user what the engine answered to a stop or a pause the monitor asked for", async () => {
		const made = await world({ autoApprove: true });
		const owner = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await owner.createWorkflow({ name: "Zombie", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		await owner.stop({ runId });
		await untilThat(() => stored(made, runId)?.status === "stopped", "the stop to reach the disk");
		// The record says a live process drives the run, as a crash of its owner leaves one, and nothing does.
		const record = (await readRun(runsDirectoryOf(made), runId)) as RunRecord;
		Object.assign(record, { status: "running", ownerPid: process.ppid });
		delete record.endedAt;
		delete record.stopReason;
		await writeRun(runsDirectoryOf(made), record);

		// The fixture hands a component no keys of its own, so the factory of the monitor is handed keys of this test.
		let component: (Surface & { handleInput(data: string): void }) | undefined;
		const ui: EngineUi = {
			...engineContextOf(made.ui, made.facts).ui,
			custom: (factory) =>
				made.ui.custom((tui, theme, _keys, done) => {
					const monitor = factory(tui, theme, monitorKeys(), done);
					component = monitor as Surface & { handleInput(data: string): void };
					return monitor;
				}),
		};
		const engine = engineOf(made, { context: { ...engineContextOf(made.ui, made.facts), ui } });
		// The engine reads the runs of the project again, as a listing does.
		engine.runs();
		made.ui.hold = true;
		const opening = engine.openMonitor();
		await untilThat(() => made.ui.open.length === 1, "the monitor");
		try {
			const view = component;
			assert.ok(view, "the monitor was handed no component");
			const shown = (): string =>
				view
					.render(120)
					.map((line) => stripTerminalSequences(line))
					.join("\n");
			assert.match(shown(), /Zombie/);

			// A pause reaches no driver: what the engine answered is told to the user instead of being dropped.
			view.handleInput("p");
			await untilThat(() => made.ui.notes.length === 1, "the answer of the engine");
			assert.equal(made.ui.notes[0]?.type, "warning");
			assert.match(made.ui.notes[0]?.message ?? "", /nothing drives it/);

			// Nothing drives the run, so a stop discards it, and the user is told.
			view.handleInput("s");
			view.handleInput("y");
			await untilThat(() => stored(made, runId)?.stopReason === "discard", "the run to be discarded");
			await untilThat(() => made.ui.notes.length === 2, "the user to be told of the discard");
			assert.match(made.ui.notes[1]?.message ?? "", /discard/);
			assert.match(shown(), /stopped/);
		} finally {
			made.ui.close(undefined);
			await opening;
		}
	});

	it("shows the presets a run declared in the detail of the monitor, fed by the items its script reported", async () => {
		const made = await world({ autoApprove: true });
		made.runner.onAsk = (ask) => ask.say("counted", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 });
		// The fixture hands a component no keys of its own, so the factory of the monitor is handed keys of this test.
		let component: (Surface & { handleInput(data: string): void }) | undefined;
		const ui: EngineUi = {
			...engineContextOf(made.ui, made.facts).ui,
			custom: (factory) =>
				made.ui.custom((tui, theme, _keys, done) => {
					const monitor = factory(tui, theme, monitorKeys(), done);
					component = monitor as Surface & { handleInput(data: string): void };
					return monitor;
				}),
		};
		const engine = engineOf(made, { context: { ...engineContextOf(made.ui, made.facts), ui } });
		const script = [
			'phase("Count")',
			'const counter = agent("counter", "You count.");',
			'await counter.ask("count the things");',
			'artifact.metrics("tally", { title: "Tally", metrics: [{ field: "done", label: "Done" }] });',
			'report({ done: 3 }, "tally");',
			"return 1;",
		].join("\n");
		const started = await engine.createWorkflow({ name: "Presets", origin: { kind: "script", text: script } });
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		assert.equal(dataOf(await engine.waitFor(started.data.runId, 10_000)).run.status, "completed");
		// The record carries the preset and the item that feeds it: what the snapshot of the monitor reads.
		const record = engine.run(started.data.runId) as RunRecord;
		assert.deepEqual(
			record.artifacts.map((artifact) => [artifact.id, artifact.kind, artifact.items]),
			[["tally", "metrics", [{ done: 3 }]]],
		);
		assert.deepEqual(
			record.reports.map((report) => [report.tag, report.item]),
			[["tally", { done: 3 }]],
		);

		made.ui.hold = true;
		const opening = engine.openMonitor();
		await untilThat(() => made.ui.open.length === 1, "the monitor");
		try {
			const view = component;
			assert.ok(view, "the monitor was handed no component");
			// The lines a frame paints, with the escape codes of the theme taken off.
			const shown = (): string[] => view.render(120).map((line) => stripTerminalSequences(line));
			assert.match(shown().join("\n"), /Presets/, "the list names the run");
			view.handleInput("\r");
			assert.match(shown().join("\n"), /3 items \(1\)/, "enter opens the detail of the marked run");
			view.handleInput("3");
			const lines = shown().map((line) => line.trim());
			assert.ok(
				lines.includes("Tally") && lines.includes("Done") && lines.includes("3"),
				`the items section draws the tile of the metrics preset: ${lines.join(" | ")}`,
			);
		} finally {
			made.ui.close(undefined);
			await opening;
		}
	});
});
