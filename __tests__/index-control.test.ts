/**
 * The engine of a session: what changes a run, what waits for it, and what it tells, with the real driver and a fake runner.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { EVENT_CHANNELS } from "../integration/events.ts";
import { parseUsageLedger } from "../integration/ledger.ts";
import { CARD_ENTRY_TYPE, NOTICE_CUSTOM_TYPE } from "../notify.ts";
import { agentKey } from "../runtime/keys.ts";
import { setProcessStartTimes } from "../runtime/world.ts";
import { effectivePath, originalPath, projectDir, projectKey, runsDir, usageLedgerPath } from "../store/paths.ts";
import { readRun, writeRun } from "../store/runs.ts";
import type { RunRecord } from "../types.ts";
import {
	buildInWorktree,
	dataOf,
	endGroup,
	engineContextOf,
	engineOf,
	gitIn,
	IN_A_WORKTREE,
	isAlive,
	makeRepository,
	makeWorld,
	ONE_ASK,
	POSIX_ONLY,
	strayCommand,
	untilThat,
	type World,
} from "./index-fixture.ts";

const worlds: World[] = [];

async function world(settings: Record<string, unknown> = {}): Promise<World> {
	const made = await makeWorld(settings);
	worlds.push(made);
	return made;
}

afterEach(async () => {
	for (const made of worlds.splice(0)) await made.cleanup();
});

const USED = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 };

/** The directory the runs of a session of the tests are recorded in. */
const runsDirectoryOf = (made: World): string => runsDir(projectDir(made.storageDir, projectKey(made.cwd)));

/** A script of two subagents that ask at the same time. */
const TWO_ASKS = [
	'phase("Both")',
	'const first = agent("first", "You answer.");',
	'const second = agent("second", "You answer.");',
	'const [one, two] = await Promise.all([first.ask("one"), second.ask("two")]);',
	"return [one, two];",
].join("\n");

/** A script with a hole the main agent fills. */
const WITH_HOLE = [
	'phase("Plan")',
	'const worker = agent("worker", "You do the work.");',
	'const plan = await hole<string>("how", "how the work is done");',
	"const done = await worker.ask(plan);",
	"return done;",
].join("\n");

/** A script whose two holes wait at the same time. */
const TWO_HOLES = [
	'phase("Plan")',
	'const worker = agent("worker", "You do the work.");',
	'async function one() { return await hole<string>("one", "Pick one"); }',
	'async function two() { return await hole<string>("two", "Pick two"); }',
	"const [x, y] = await Promise.all([one(), two()]);",
	`return await worker.ask(\`got \${x} \${y}\`);`,
].join("\n");

/** A script with two holes and a question that wait at the same time, while another subagent reports. */
const WAITING = [
	'phase("Both")',
	'const asker = agent("asker", "You ask.");',
	'const talker = agent("talker", "You talk.");',
	'const worker = agent("worker", "You work.");',
	'async function one() { return await hole<string>("one", "Pick one"); }',
	'async function two() { return await hole<string>("two", "Pick two"); }',
	'const [x, y, talked] = await Promise.all([one(), two(), talker.ask("talk"), asker.ask("ask me")]);',
	`return await worker.ask(\`got \${x} \${y} \${talked}\`);`,
].join("\n");

/** Starts a run that stays in its ask until the test answers it. */
async function hangingRun(made: World, engine: ReturnType<typeof engineOf>, text = ONE_ASK): Promise<string> {
	made.runner.onAsk = () => undefined;
	const started = await engine.createWorkflow({ name: "Hanging", origin: { kind: "script", text } });
	const runId = dataOf(started).runId;
	await untilThat(() => made.runner.asks.length > 0, "the ask to start");
	return runId;
}

const codeOf = (result: unknown): string => (result as { code: string }).code;

const messageOfResult = (result: unknown): string => (result as { message: string }).message;

/** The record of a run as it is on the disk. */
function stored(made: World, runId: string): RunRecord | undefined {
	const path = join(made.storageDir, "projects", projectKey(made.cwd), "runs", runId, "run.json");
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RunRecord) : undefined;
}

/**
 * Leaves a run on the disk the way a crash of its owner does, as another session of the same id
 * finds it: its record says running, names `ownerPid` as the owner, and nothing drives it. Returns
 * the id of the run.
 */
async function undrivenRun(made: World, engine: ReturnType<typeof engineOf>, ownerPid: number): Promise<string> {
	made.runner.onAsk = () => undefined;
	const before = made.runner.asks.length;
	const runId = dataOf(await engine.createWorkflow({ name: "Zombie", origin: { kind: "script", text: ONE_ASK } })).runId;
	await untilThat(() => made.runner.asks.length > before, "the ask to start");
	await engine.stop({ runId });
	await untilThat(() => stored(made, runId)?.status === "stopped", "the stop to reach the disk");
	const record = (await readRun(runsDirectoryOf(made), runId)) as RunRecord;
	Object.assign(record, { status: "running", ownerPid });
	delete record.endedAt;
	delete record.stopReason;
	await writeRun(runsDirectoryOf(made), record);
	return runId;
}

/** The pid of a process that is over: a child of this one that exited. */
async function deadPid(): Promise<number> {
	const child = execFile(process.execPath, ["-e", ""]);
	const pid = child.pid ?? 1;
	await new Promise((resolve) => child.on("close", resolve));
	return pid;
}

/** The rows of the usage ledger as they are on the disk. */
function ledgerOf(made: World): ReturnType<typeof parseUsageLedger> {
	return parseUsageLedger(readFileSync(usageLedgerPath(made.storageDir), "utf8"));
}

describe("steering a run", () => {
	it("sends the message to the running ask of the agent, by its name", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		// A message reaches a child that is on its turn, which it is once it reported something.
		made.runner.asks[0].activity("bash ls");
		const steered = await engine.steer({ runId, agent: "reviewer", message: "hurry up" });
		assert.deepEqual(steered, { ok: true, data: { state: "delivered" } });
		const askId = `ask-${agentKey({ name: "reviewer" })}-0`;
		assert.deepEqual(made.runner.steers, [{ askId, message: "hurry up", mode: "steer" }]);
		// The same subagent, named by the ask it is part of.
		assert.deepEqual(await engine.steer({ runId, askId, message: "by the ask" }), { ok: true, data: { state: "delivered" } });
		assert.deepEqual(await engine.steer({ runId, agent: "nobody", message: "hi" }), { ok: true, data: { state: "missed" } });
		assert.equal(codeOf(await engine.steer({ runId: "wf-unknown0000", agent: "reviewer", message: "hi" })), "UNKNOWN_RUN");
		assert.equal(
			codeOf(await engine.steer({ runId, message: "hi", ...({ colour: "red" } as Record<string, unknown>) })),
			"INVALID_PARAMS",
		);
		await engine.stop({ runId });
	});

	it("reads the last messages of the session of a subagent, oldest first", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		const key = agentKey({ name: "reviewer" });
		const record = engine.run(runId) as RunRecord;
		await mkdir(join(dirname(record.originalPath), "sessions"), { recursive: true });
		await writeFile(
			join(dirname(record.originalPath), "sessions", `2026-11-24T10-00-00_0_${key}.jsonl`),
			[
				JSON.stringify({ type: "session", id: "s" }),
				JSON.stringify({ type: "message", message: { role: "user", content: "Review the change." } }),
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Looking." }],
						toolCalls: [{ name: "read", arguments: { path: "a.ts" } }],
					},
				}),
				JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "read", content: "export {}" } }),
			].join("\n"),
		);
		assert.deepEqual(engine.transcript?.(runId, undefined, 20), [
			{ role: "user", text: "Review the change." },
			{ role: "assistant", text: "Looking." },
			{ role: "toolCall", text: 'read {"path":"a.ts"}' },
			{ role: "toolResult", text: "read: export {}" },
		]);
		assert.deepEqual(engine.transcript?.(runId, "reviewer", 2), [
			{ role: "toolCall", text: 'read {"path":"a.ts"}' },
			{ role: "toolResult", text: "read: export {}" },
		]);
		assert.equal(engine.transcript?.(runId, key, 20).length, 4, "a subagent is named by its key too");
		assert.deepEqual(engine.transcript?.(runId, "nobody", 20), []);
		await engine.stop({ runId });
	});
});

describe("stopping, pausing, and resuming a run", () => {
	it("stops the run as the user asked, and says so without starting a turn", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		assert.deepEqual(await engine.stop({ runId }), { ok: true, data: { runId, status: "stopped" } });
		const record = engine.run(runId) as RunRecord;
		assert.equal(record.stopReason, "user");
		assert.equal(record.steps[0].state, "cancelled");
		const notice = made.pi.messages.find((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.equal(notice?.details?.kind, "stopped");
		assert.equal(notice?.triggerTurn, false);
		assert.equal(notice?.deliverAs, "nextTurn");
		assert.equal(codeOf(await engine.stop({ runId })), "INVALID_PARAMS", "nothing drives a stopped run");
		assert.equal(codeOf(await engine.steer({ runId, agent: "reviewer", message: "late" })), "INVALID_PARAMS");
	});

	it("pauses the whole run and resumes it on the same subagent session", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		assert.deepEqual(await engine.pause({ runId }), { ok: true, data: { runId, status: "paused" } });
		assert.equal(dataOf(engine.snapshot(runId)).run.status, "paused");
		await untilThat(() => stored(made, runId)?.status === "paused", "the pause to reach the record on the disk");

		assert.deepEqual(await engine.resume({ runId }), { ok: true, data: { runId, status: "running" } });
		await untilThat(() => made.runner.asks.length === 2, "the ask to start again");
		assert.equal(made.runner.requests[1].agentKey, made.runner.requests[0].agentKey);
		made.runner.asks[1].say("after the pause");
		const settled = dataOf(await engine.waitFor(runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.returnValue, "after the pause");
	});

	it("pauses one agent's ask and resumes it", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		assert.deepEqual(await engine.pause({ runId, agent: "reviewer" }), { ok: true, data: { runId, status: "running" } });
		assert.equal(dataOf(engine.snapshot(runId)).steps[0].state, "paused");
		assert.deepEqual(await engine.resume({ runId, agent: "reviewer" }), { ok: true, data: { runId, status: "running" } });
		await untilThat(() => made.runner.asks.length === 2, "the ask to start again");
		await engine.stop({ runId });
	});

	it("resumes a stopped run by replaying its journal, and refuses one that errored", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("kept");
		const first = dataOf(await engine.createWorkflow({ name: "Replay", origin: { kind: "script", text: ONE_ASK } }));
		const settled = dataOf(await engine.waitFor(first.runId, 10_000));
		assert.equal(settled.run.status, "completed");
		const record = engine.run(first.runId) as RunRecord;
		record.status = "stopped";
		record.stopReason = "user";
		const { writeRun } = await import("../store/runs.ts");
		await writeRun(join(made.storageDir, "projects", projectKey(made.cwd), "runs"), record);

		assert.deepEqual(await engine.resume({ runId: first.runId }), { ok: true, data: { runId: first.runId, status: "running" } });
		const replayed = dataOf(await engine.waitFor(first.runId, 10_000));
		assert.equal(replayed.run.status, "completed");
		assert.equal(replayed.steps[0].state, "replayed");
		assert.equal(made.runner.asks.length, 1, "a replayed ask starts no child");
		record.status = "errored";
		await writeRun(join(made.storageDir, "projects", projectKey(made.cwd), "runs"), record);
		assert.equal(codeOf(await engine.resume({ runId: first.runId })), "INVALID_PARAMS");
	});

	it("works in the worktree a stopped run kept once the run is resumed: nothing is made again, and nothing is left over", async () => {
		const made = await world();
		makeRepository(made);
		buildInWorktree(made);
		const engine = engineOf(made);
		const runId = dataOf(
			await engine.createWorkflow({ name: "In a worktree", origin: { kind: "script", text: IN_A_WORKTREE } }),
		).runId;
		await untilThat(() => made.runner.asks.length === 2, "the second ask, which stays in the ask");
		const record = engine.run(runId) as RunRecord;
		const key = agentKey({ name: "builder" });
		const worktree = record.agents[0]?.worktree;
		assert.ok(worktree !== undefined, "the subagent has its worktree");
		const path = join(dirname(record.originalPath), worktree.path);

		await engine.stop({ runId });
		assert.equal(await readFile(join(path, "made.txt"), "utf8"), "made\n", "a stopped run keeps its worktree");

		assert.deepEqual(await engine.resume({ runId }), { ok: true, data: { runId, status: "running" } });
		await untilThat(() => made.runner.asks.length === 3, "the ask that stayed, asked again");
		assert.equal(made.runner.asks[2]?.request.cwd, path, "the subagent works where it worked, with what it made there");
		assert.equal(await readFile(join(path, "made.txt"), "utf8"), "made\n");
		assert.deepEqual((engine.run(runId) as RunRecord).agents[0]?.worktree, worktree, "no record changed");
		const registered = gitIn(made.cwd, "worktree", "list", "--porcelain");
		assert.equal(
			registered.split("\n\n").filter((block) => block.includes(key)).length,
			1,
			"one worktree of the subagent is registered",
		);
		await engine.stop({ runId });
	});

	it("refuses a run that another live process drives, so that it is never driven twice", async () => {
		const made = await world({ autoApprove: true });
		const owner = engineOf(made);
		// The parent of this process stands in for the other process: it is alive, and it is not this one.
		const runId = await undrivenRun(made, owner, process.ppid);
		const other = engineOf(made);
		// The engine reads the runs of the project again, as a listing does.
		other.runs();
		assert.equal(other.run(runId)?.status, "running", "the run reads as going on");
		const refused = await other.resume({ runId }, { card: false });
		assert.equal(codeOf(refused), "INVALID_PARAMS");
		assert.match(messageOfResult(refused), /another process/);
		assert.equal(made.runner.asks.length, 1, "nothing started the run again");

		// The owner is gone: the run is resumed, as any interrupted run is.
		const record = (await readRun(runsDirectoryOf(made), runId)) as RunRecord;
		record.ownerPid = await deadPid();
		await writeRun(runsDirectoryOf(made), record);
		made.runner.onAsk = (ask) => ask.say("back");
		const third = engineOf(made);
		assert.deepEqual(await third.resume({ runId }, { card: false }), { ok: true, data: { runId, status: "running" } });
		const done = dataOf(await third.waitFor(runId, 10_000));
		assert.equal(done.run.status, "completed");
		assert.equal(done.returnValue, "back");
	});

	it("stops a run that nothing drives by discarding it, whatever its record says of its owner", async () => {
		const made = await world({ autoApprove: true });
		const owner = engineOf(made);
		const runId = await undrivenRun(made, owner, process.ppid);
		const other = engineOf(made);
		// No ask of the run can be reached, and nothing can go on in it.
		assert.equal(codeOf(await other.steer({ runId, agent: "reviewer", message: "hi" })), "INVALID_PARAMS");
		assert.match(messageOfResult(await other.pause({ runId })), /nothing drives it/);

		assert.deepEqual(await other.stop({ runId }), { ok: true, data: { runId, status: "stopped", stopReason: "discard" } });
		assert.equal(stored(made, runId)?.stopReason, "discard");
		assert.ok(stored(made, runId)?.endedAt !== undefined, "the run has an end");
		assert.equal(other.run(runId)?.status, "stopped", "what the engine holds follows the disk");
		assert.equal(made.runner.asks.length, 1, "no child was started or touched");
		// A run that is over is not discarded again, and one of another session is not this session's.
		assert.equal(codeOf(await other.stop({ runId })), "INVALID_PARAMS");
		assert.equal(codeOf(await other.discard({ runId })), "INVALID_PARAMS");
		assert.equal(codeOf(await other.discard({ runId: "wf-unknown0000" })), "UNKNOWN_RUN");
	});

	it("discards a run that nothing drives, and leaves one it drives to a stop", async () => {
		const made = await world({ autoApprove: true });
		const owner = engineOf(made);
		const zombie = await undrivenRun(made, owner, process.ppid);
		const other = engineOf(made);
		assert.deepEqual(await other.discard({ runId: zombie }), {
			ok: true,
			data: { runId: zombie, status: "stopped", stopReason: "discard" },
		});
		assert.equal(stored(made, zombie)?.stopReason, "discard");

		const live = await hangingRun(made, other);
		const refused = await other.discard({ runId: live });
		assert.equal(codeOf(refused), "INVALID_PARAMS");
		assert.equal(other.run(live)?.status, "running", "a run that goes on here is not touched");
		assert.deepEqual(
			await other.stop({ runId: live }),
			{ ok: true, data: { runId: live, status: "stopped" } },
			"a stop of a driven run is a stop",
		);
		assert.equal(other.run(live)?.stopReason, "user");
	});

	it("discards a run that was stopped as interrupted, and refuses one that is over any other way", async () => {
		const made = await world({ autoApprove: true });
		const owner = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("kept");
		const done = dataOf(await owner.createWorkflow({ name: "Done", origin: { kind: "script", text: ONE_ASK } })).runId;
		await owner.waitFor(done, 10_000);
		assert.equal(codeOf(await owner.discard({ runId: done })), "INVALID_PARAMS", "a completed run is over");
		assert.equal(codeOf(await owner.stop({ runId: done })), "INVALID_PARAMS");

		// A run a restart interrupted, outside the resume window, so that no session start offers it again.
		const record = (await readRun(runsDirectoryOf(made), done)) as RunRecord;
		Object.assign(record, { status: "stopped", stopReason: "interrupted" });
		await writeRun(runsDirectoryOf(made), record);
		const late = engineOf(made);
		assert.deepEqual(await late.discard({ runId: done }), {
			ok: true,
			data: { runId: done, status: "stopped", stopReason: "discard" },
		});
		assert.equal(stored(made, done)?.stopReason, "discard");
	});

	it("answers a wait for a run that nothing drives at once, with why nothing will settle it", async () => {
		const made = await world({ autoApprove: true });
		const owner = engineOf(made);
		const runId = await undrivenRun(made, owner, process.ppid);
		const other = engineOf(made);
		// The engine reads the runs of the project again, as a listing does.
		other.runs();
		const at = Date.now();
		const answer = await other.waitFor(runId, 10_000);
		assert.ok(Date.now() - at < 2_000, "the wait does not sit out its time");
		assert.equal(codeOf(answer), "invalid_params");
		assert.match(messageOfResult(answer), /nothing drives it/);
		assert.equal(stored(made, runId)?.status, "running", "a wait stops nothing");

		// A run that is over answers with what it came to, whoever drove it.
		made.runner.onAsk = (ask) => ask.say("kept");
		const done = dataOf(await owner.createWorkflow({ name: "Done", origin: { kind: "script", text: ONE_ASK } })).runId;
		await owner.waitFor(done, 10_000);
		const late = engineOf(made);
		await (late as unknown as { start(reason: string, context: unknown): Promise<void> }).start(
			"startup",
			engineContextOf(made.ui, made.facts),
		);
		const settled = dataOf(await late.waitFor(done, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.returnValue, "kept");
	});

	it("ends a command the owner of the run lost before the run is resumed", { skip: POSIX_ONLY }, async () => {
		const made = await world({ autoApprove: true });
		const engine = engineOf(made);
		const runId = await undrivenRun(made, engine, await deadPid());
		const directory = join(runsDirectoryOf(made), runId);
		// The owner was lost while a command of the run went on: the command is on record, and still runs.
		const stray = strayCommand();
		try {
			await writeFile(join(directory, "commands.json"), JSON.stringify([stray.entry]));
			// The engine got this command from this test, so its start time is known without asking the host.
			setProcessStartTimes(new Map([[stray.pid, Date.parse(stray.entry.startedAt)]]));
			made.runner.onAsk = (ask) => ask.say("back");
			assert.ok((await engine.resume({ runId }, { card: false })).ok);
			await untilThat(() => !isAlive(stray.pid), "the command of the lost owner to end");
			await assert.rejects(stat(join(directory, "commands.json")), "nothing is on record any more");
			const done = dataOf(await engine.waitFor(runId, 10_000));
			assert.equal(done.run.status, "completed", "the run goes on once nothing of the lost owner is left");
		} finally {
			setProcessStartTimes(undefined);
			endGroup(stray.pid);
			await engine.stop({ runId });
		}
	});
});

describe("a question and a hole", () => {
	it("tells the model of a question, waits, and passes its answer to the subagent", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => {
			ask.question("Which file do you mean?", "I see two candidates.");
		};
		const started = dataOf(await engine.createWorkflow({ name: "Question", origin: { kind: "script", text: ONE_ASK } }));
		const waiting = dataOf(await engine.waitFor(started.runId, 10_000));
		assert.equal(waiting.run.waiting, "answer");
		assert.equal(waiting.questions.length, 1);
		assert.equal(waiting.run.status, "running");
		const notice = made.pi.messages.find((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.equal(notice?.details?.kind, "question");
		assert.equal(notice?.details?.questionId, waiting.questions[0].id);
		assert.match(notice?.content ?? "", /Which file do you mean\?/);
		assert.equal(made.pi.entriesOf(CARD_ENTRY_TYPE).at(-1)?.kind, "question");
		// The question is told once, whatever else changes while it waits.
		const frames = made.ui.tui.renders;
		made.runner.asks[0].activity("bash ls");
		await untilThat(() => made.ui.tui.renders > frames, "the change batch of the activity");
		assert.equal(made.pi.messages.filter((message) => message.details?.kind === "question").length, 1);

		const answered = await engine.answer(started.runId, waiting.questions[0].id, "Use a.ts.");
		assert.deepEqual(answered, { ok: true, data: true });
		assert.deepEqual(made.runner.answers, [
			{ askId: made.runner.requests[0].askId, questionId: waiting.questions[0].id, message: "Use a.ts." },
		]);
		assert.deepEqual(await engine.answer(started.runId, waiting.questions[0].id, "again"), { ok: true, data: false });
		assert.equal(dataOf(engine.snapshot(started.runId)).questions.length, 0, "an answered question waits no more");

		made.runner.asks[0].say("done with a.ts");
		assert.equal(dataOf(await engine.waitFor(started.runId, 10_000)).returnValue, "done with a.ts");
		assert.equal(made.pi.messages.filter((message) => message.details?.kind === "question").length, 1, "one notice per question");
	});

	it("tells the model of a hole, splices the fill into the script, and names every file it wrote", async () => {
		const made = await world();
		const engine = engineOf(made);
		const started = dataOf(await engine.createWorkflow({ name: "Hole", origin: { kind: "script", text: WITH_HOLE } }));
		const waiting = dataOf(await engine.waitFor(started.runId, 10_000));
		assert.equal(waiting.run.waiting, "hole");
		assert.equal(waiting.holes.length, 1);
		const holeId = waiting.holes[0].id;
		assert.equal(made.pi.entriesOf(CARD_ENTRY_TYPE).at(-1)?.kind, "hole", "the hole has its card where it happened");
		const notice = made.pi.messages.find((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.equal(notice?.details?.kind, "hole");
		assert.equal(notice?.details?.holeId, holeId);
		const record = engine.run(started.runId) as RunRecord;
		assert.match(notice?.content ?? "", new RegExp(record.scriptPath));

		assert.equal(
			codeOf(await engine.fillHole(started.runId, "hole#ffffffff", { text: "return 1;", path: "x.ts" })),
			"invalid_params",
		);
		const broken = await engine.fillHole(started.runId, holeId, { text: 'return ["not", "a string"];', path: "fill.ts" });
		assert.equal(codeOf(broken), "diagnostics");
		const filled = await engine.fillHole(started.runId, holeId, { text: 'return "step by step";', path: "fill.ts" });
		assert.deepEqual(filled, {
			ok: true,
			data: { effectivePath: record.effectivePath, scriptPath: record.scriptPath },
		});
		const directory = dirname(record.effectivePath);
		assert.match(await readFile(effectivePath(directory), "utf8"), /return "step by step";/);
		assert.equal(await readFile(record.scriptPath, "utf8"), await readFile(effectivePath(directory), "utf8"));
		assert.doesNotMatch(await readFile(originalPath(directory), "utf8"), /step by step/);
		assert.equal((engine.run(started.runId) as RunRecord).holes[0].status, "filled");
		await untilThat(() => made.runner.asks.length === 1, "the ask after the fill");
		assert.equal(made.runner.requests[0].instructions, "step by step");
		made.runner.asks[0].say("done");
		assert.equal(dataOf(await engine.waitFor(started.runId, 10_000)).returnValue, "done: step by step");
	});

	it("appends one card per question and per hole, however many change batches pass while they wait", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => {
			if (ask.request.name === "asker") ask.question("Which file?");
		};
		const started = dataOf(await engine.createWorkflow({ name: "Waiting", origin: { kind: "script", text: WAITING } }));
		const waiting = (): RunRecord => engine.run(started.runId) as RunRecord;
		await untilThat(
			() => waiting().holes.filter((hole) => hole.status === "waiting").length === 2 && waiting().questions.length === 1,
			"both holes and the question to wait",
		);
		const cards = (kind: string): string[] =>
			made.pi
				.entriesOf(CARD_ENTRY_TYPE)
				.filter((card) => card.kind === kind)
				.map((card) => String(card.id));
		const notices = (kind: string): number => made.pi.messages.filter((message) => message.details?.kind === kind).length;
		await untilThat(() => cards("question").length === 1 && cards("hole").length === 2, "the card of each");
		assert.deepEqual(cards("question"), [waiting().questions[0]?.id]);
		assert.deepEqual(
			[...cards("hole")].sort(),
			waiting()
				.holes.map((hole) => hole.id)
				.sort(),
		);
		assert.equal(notices("question"), 1);
		assert.equal(notices("hole"), 2);

		// The other subagent reports step after step: each report is a change batch of the run.
		const talker = made.runner.asks.find((ask) => ask.request.name === "talker");
		assert.ok(talker !== undefined, "the talker asks");
		let batches = 0;
		const off = engine.onChange(() => {
			batches++;
		});
		for (let step = 0; step < 8; step++) {
			talker.activity(`bash step-${step}`);
			await new Promise((resolve) => setTimeout(resolve, 130));
		}
		off();
		assert.ok(batches >= 8, `the run went through many change batches: ${batches}`);
		assert.deepEqual(cards("question"), [waiting().questions[0]?.id], "one card per question");
		assert.deepEqual(
			[...cards("hole")].sort(),
			waiting()
				.holes.map((hole) => hole.id)
				.sort(),
			"one card per hole",
		);
		assert.equal(notices("question"), 1);
		assert.equal(notices("hole"), 2);
		await engine.stop({ runId: started.runId });
	});

	it("takes turns when two holes are filled at once, so the script on the disk keeps both fills", async () => {
		const made = await world();
		const engine = engineOf(made);
		const started = dataOf(await engine.createWorkflow({ name: "Two", origin: { kind: "script", text: TWO_HOLES } }));
		await untilThat(
			() => (engine.run(started.runId)?.holes ?? []).filter((hole) => hole.status === "waiting").length === 2,
			"both holes to wait",
		);
		const holes = (engine.run(started.runId) as RunRecord).holes;
		// The engine told the model of both: the change batch that carries the holes went out.
		await untilThat(
			() => made.pi.messages.filter((message) => message.details?.kind === "hole").length === 2,
			"the notice of each hole",
		);

		// The two calls of one turn of the model, which pi runs together.
		const both = await Promise.all([
			engine.fillHole(started.runId, holes[0]?.id as string, { text: 'return "FILL-ONE";', path: "one.ts" }),
			engine.fillHole(started.runId, holes[1]?.id as string, { text: 'return "FILL-TWO";', path: "two.ts" }),
		]);
		assert.deepEqual(
			both.map((answer) => (answer.ok ? "ok" : answer.message)),
			["ok", "ok"],
		);
		const record = engine.run(started.runId) as RunRecord;
		// The second fill is compiled from the script the first left: nothing of the first is written over.
		const effective = await readFile(effectivePath(dirname(record.effectivePath)), "utf8");
		assert.match(effective, /FILL-ONE/);
		assert.match(effective, /FILL-TWO/);
		const draft = await readFile(record.scriptPath, "utf8");
		assert.match(draft, /FILL-ONE/);
		assert.match(draft, /FILL-TWO/);
		assert.equal(
			await readFile(originalPath(dirname(record.effectivePath)), "utf8"),
			TWO_HOLES,
			"the original is never rewritten",
		);

		const done = dataOf(await engine.waitFor(started.runId, 10_000));
		assert.equal(done.run.status, "completed");
		assert.equal(done.returnValue, "done: got FILL-ONE FILL-TWO");
		assert.deepEqual(
			record.holes.map((hole) => hole.status),
			["filled", "filled"],
		);
	});

	it("fills a hole of a run that was resumed with a fill in its script, under the id the run goes by", async () => {
		const made = await world();
		const engine = engineOf(made);
		const started = dataOf(await engine.createWorkflow({ name: "Resumed", origin: { kind: "script", text: TWO_HOLES } }));
		await untilThat(
			() => (engine.run(started.runId)?.holes ?? []).filter((hole) => hole.status === "waiting").length === 2,
			"both holes to wait",
		);
		const [first, second] = (engine.run(started.runId) as RunRecord).holes;
		assert.ok(first !== undefined && second !== undefined, "two holes");
		assert.ok((await engine.fillHole(started.runId, first.id, { text: 'return "FILL-ONE";', path: "one.ts" })).ok);

		// The run is stopped while the second hole waits, and resumed: the first replays from the journal.
		const settled = engine.waitFor(started.runId, 10_000);
		await engine.stop({ runId: started.runId });
		await settled;
		await engine.resume({ runId: started.runId }, { card: false });
		await untilThat(
			() => (engine.run(started.runId)?.holes ?? []).some((hole) => hole.id === second.id && hole.status === "waiting"),
			"the second hole to wait again",
		);
		assert.equal((engine.run(started.runId) as RunRecord).holes[0]?.status, "filled", "the first replays as filled");

		// The hole is asked for by the id of the text the run started with, and stands further down the script now.
		const filled = await engine.fillHole(started.runId, second.id, { text: 'return "FILL-TWO";', path: "two.ts" });
		assert.ok(filled.ok, `the second fill goes through: ${JSON.stringify(filled)}`);
		const record = engine.run(started.runId) as RunRecord;
		const effective = await readFile(record.effectivePath, "utf8");
		assert.match(effective, /FILL-ONE/);
		assert.match(effective, /FILL-TWO/);
		const done = dataOf(await engine.waitFor(started.runId, 10_000));
		assert.equal(done.run.status, "completed");
		assert.equal(done.returnValue, "done: got FILL-ONE FILL-TWO");
		assert.deepEqual(
			record.holes.map((hole) => hole.status),
			["filled", "filled"],
		);
	});

	it("fills a hole inside a fill, and a hole that stands after both", async () => {
		/** A script whose first hole is filled with a body that has a hole of its own, before another hole. */
		const NESTED = [
			'phase("Plan")',
			'const worker = agent("worker", "You do the work.");',
			'const first = await hole<string>("outer", "how to begin");',
			'const last = await hole<string>("later", "how to go on");',
			`return await worker.ask(\`got \${first} \${last}\`);`,
		].join("\n");
		const made = await world({ autoApprove: true });
		const engine = engineOf(made);
		const started = dataOf(await engine.createWorkflow({ name: "Nested", origin: { kind: "script", text: NESTED } }));
		const waitingFor = (name: string): string | undefined =>
			(engine.run(started.runId)?.holes ?? []).find((hole) => hole.name === name && hole.status === "waiting")?.id;
		const fill = async (name: string, text: string, file: string): Promise<void> => {
			await untilThat(() => waitingFor(name) !== undefined, `the hole "${name}" to wait`);
			const answer = await engine.fillHole(started.runId, waitingFor(name) as string, { text, path: file });
			assert.ok(answer.ok, `the fill of "${name}" goes through: ${JSON.stringify(answer)}`);
		};

		// The hole inside the fill gets its id from the text the first fill made, and the last hole moved.
		await fill("outer", 'const inner = await hole<string>("inner", "what within");\nreturn "A" + inner;', "outer.ts");
		await fill("inner", 'return "I";', "inner.ts");
		await fill("later", 'return "B";', "later.ts");
		const done = dataOf(await engine.waitFor(started.runId, 10_000));
		assert.equal(done.run.status, "completed");
		assert.equal(done.returnValue, "done: got AI B");
		assert.deepEqual(
			(engine.run(started.runId) as RunRecord).holes.map((hole) => [hole.name, hole.status]),
			[
				["outer", "filled"],
				["inner", "filled"],
				["later", "filled"],
			],
		);
		const record = engine.run(started.runId) as RunRecord;
		const effective = await readFile(record.effectivePath, "utf8");
		assert.match(effective, /return "A" \+ inner;/);
		assert.match(effective, /return "I";/);
		assert.match(effective, /return "B";/);
	});
});

describe("waiting for a run", () => {
	it("resolves when the run settles", async () => {
		const made = await world();
		const engine = engineOf(made);
		const started = dataOf(await engine.createWorkflow({ name: "Quick", origin: { kind: "script", text: ONE_ASK } }));
		const settled = dataOf(await engine.waitFor(started.runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(dataOf(await engine.waitFor(started.runId, 10)).run.status, "completed", "a settled run answers at once");
	});

	it("resolves at once when the run waits on the main agent", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => {
			ask.question("Which one?");
		};
		const started = dataOf(await engine.createWorkflow({ name: "Waiting", origin: { kind: "script", text: ONE_ASK } }));
		const waiting = dataOf(await engine.waitFor(started.runId, 10_000));
		assert.equal(waiting.run.status, "running");
		assert.equal(waiting.run.waiting, "answer");
		assert.equal(waiting.questions[0].question, "Which one?");
		await engine.stop({ runId: started.runId });
	});

	it("resolves with the snapshot as it is when the time is out, and the run goes on", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		const at = Date.now();
		const timedOut = dataOf(await engine.waitFor(runId, 150));
		assert.ok(Date.now() - at >= 140, "the wait lasted its time");
		assert.equal(timedOut.run.status, "running");
		assert.equal(timedOut.run.waiting, "none");
		assert.equal((engine.run(runId) as RunRecord).status, "running", "a wait that times out stops nothing");
		await engine.stop({ runId });
	});

	it("resolves with the snapshot as it is when the signal aborts, and the run goes on", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const aborted = dataOf(await engine.waitFor(runId, 10_000, controller.signal));
		assert.equal(controller.signal.aborted, true);
		assert.equal(aborted.run.status, "running");
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal((engine.run(runId) as RunRecord).status, "running", "an abort ends the waiting, not the run");
		const settled = dataOf(await engine.waitFor(runId, 10));
		assert.equal(settled.run.status, "running");
		await engine.stop({ runId });
	});
});

describe("the usage ledger and the cost", () => {
	it("writes one row per settled ask, with its usage, and answers the cost from them", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("ok", USED);
		const started = dataOf(await engine.createWorkflow({ name: "Both", origin: { kind: "script", text: TWO_ASKS } }));
		await engine.waitFor(started.runId, 10_000);
		await untilThat(() => made.runner.asks.length === 2, "both asks");

		const ledger = ledgerOf(made);
		assert.deepEqual(ledger.corrupt, []);
		assert.equal(ledger.rows.length, 2);
		const sorted = [...ledger.rows].sort((left, right) => (left.agent < right.agent ? -1 : 1));
		assert.deepEqual(
			sorted.map((row) => [row.sessionId, row.runId, row.agent, row.askId, row.label, row.state, row.billed, row.usage.input]),
			[
				["session-1", started.runId, "first", `ask-${agentKey({ name: "first" })}-0`, "one", "done", true, USED.input],
				["session-1", started.runId, "second", `ask-${agentKey({ name: "second" })}-0`, "two", "done", true, USED.input],
			],
		);
		const cost = engine.cost();
		assert.equal(cost.children.length, 2);
		assert.equal(cost.childTotal.input, 2 * USED.input);
		assert.equal(cost.total.cost, 2 * USED.cost);
		assert.equal(cost.unresolvedAsyncChildren, 0);

		// An ask that is cancelled before it reported anything is a row too, and counts as unresolved.
		made.runner.onAsk = () => undefined;
		const hanging = dataOf(await engine.createWorkflow({ name: "Cancelled", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 3, "the ask that will be cancelled");
		await engine.stop({ runId: hanging });
		await untilThat(() => ledgerOf(made).rows.length === 3, "the row of the cancelled ask");
		const after = ledgerOf(made);
		assert.equal(after.rows.length, 3);
		assert.equal(after.rows.at(-1)?.state, "cancelled");
		assert.equal(engine.cost().unresolvedAsyncChildren, 1);
	});

	it("answers the same after a session read the ledger again", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("ok", USED);
		const started = dataOf(await engine.createWorkflow({ name: "One", origin: { kind: "script", text: ONE_ASK } }));
		await engine.waitFor(started.runId, 10_000);
		const second = engineOf(made);
		await (second as unknown as { start(reason: string, context: unknown): Promise<void> }).start("startup", {
			mode: "tui",
			ui: { confirm: async () => true, notify: () => undefined },
			sessionId: "session-1",
			cwd: made.cwd,
		});
		assert.equal(second.cost().children.length, 1);
		assert.equal(second.cost().childTotal.output, USED.output);
	});

	/** Starts the session of an engine of the test, as the handler of `session_start` does. */
	async function startOf(engine: ReturnType<typeof engineOf>, made: World): Promise<void> {
		await (engine as unknown as { start(reason: string, context: unknown): Promise<void> }).start("startup", {
			mode: "tui",
			ui: {
				confirm: async () => true,
				notify: (message: string, type: "info" | "warning" | "error") => made.ui.notify(message, type),
			},
			sessionId: "session-1",
			cwd: made.cwd,
		});
	}

	/** What the rows of a ledger say of their asks, by ask id, whoever wrote them. */
	function saidOf(rows: ReturnType<typeof ledgerOf>["rows"]): unknown[] {
		return [...rows]
			.sort((left, right) => (left.askId < right.askId ? -1 : 1))
			.map((row) => [
				row.askId,
				row.agent,
				row.phase,
				row.label,
				row.state,
				row.billed,
				row.usage.input,
				row.usage.output,
				row.usage.cost,
				row.sessionFile,
				row.sessionId,
				row.runId,
			]);
	}

	/** Two runs of one ask each, settled, whose rows are in the ledger. */
	async function settledRuns(made: World, engine: ReturnType<typeof engineOf>): Promise<{ aged: string; kept: string }> {
		made.runner.onAsk = (ask) => ask.say("ok", USED);
		const aged = dataOf(await engine.createWorkflow({ name: "Aged", origin: { kind: "script", text: ONE_ASK } })).runId;
		await engine.waitFor(aged, 10_000);
		const kept = dataOf(await engine.createWorkflow({ name: "Kept", origin: { kind: "script", text: ONE_ASK } })).runId;
		await engine.waitFor(kept, 10_000);
		await untilThat(() => ledgerOf(made).rows.length === 2, "both rows");
		return { aged, kept };
	}

	it("at a session start, repairs the ledger from the records of the runs, and reads the file again only once it changed", {
		skip: POSIX_ONLY,
	}, async () => {
		const made = await world();
		const first = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("ok", USED);
		const runId = dataOf(await first.createWorkflow({ name: "Both", origin: { kind: "script", text: TWO_ASKS } })).runId;
		await first.waitFor(runId, 10_000);
		await untilThat(() => ledgerOf(made).rows.length === 2, "both rows");
		const path = usageLedgerPath(made.storageDir);
		const written = ledgerOf(made).rows;

		// A crash cut the last row short: what is left is a partial line, which reads as no row.
		await writeFile(path, `${JSON.stringify(written[0])}\n${JSON.stringify(written[1]).slice(0, 24)}`);
		const second = engineOf(made);
		await startOf(second, made);
		const repaired = ledgerOf(made);
		assert.equal(repaired.partial, false, "the partial line is gone");
		assert.equal(repaired.rows.length, 2, "the row the record of the run holds is written again");
		assert.deepEqual(saidOf(repaired.rows), saidOf(written), "as the ledger wrote it, from what the record of the run says");
		assert.equal(second.cost().childTotal.input, 2 * USED.input);

		// A file that stood still since the engine read it is not read again: one that cannot be read
		// is not missed by a session that starts again on the same engine, and is missed by a new one.
		await chmod(path, 0o000);
		try {
			if (process.getuid?.() !== 0) {
				made.ui.notes.length = 0;
				await startOf(second, made);
				assert.equal(made.ui.notes.length, 0, `nothing is told: ${JSON.stringify(made.ui.notes)}`);
				assert.equal(second.cost().children.length, 2, "the rows the engine kept answer as the file would");
				const fresh = engineOf(made);
				await startOf(fresh, made);
				assert.ok(
					made.ui.notes.some((note) => note.message.includes("could not read its storage")),
					"a new engine reads the file",
				);
			}
		} finally {
			await chmod(path, 0o600);
		}
		// A file that changed is read again.
		await appendFile(path, `${JSON.stringify({ ...written[0], askId: "ask-late-0", at: written[0].at + 5 })}\n`);
		await startOf(second, made);
		assert.equal(ledgerOf(made).rows.length, 3, "a row that is whole stays");
		assert.equal(second.cost().children.length, 3);
	});

	it("at a session start, the ledger follows the retention: the rows of a run the retention deleted go, and the rows of another project stay", async () => {
		const made = await world();
		const engine = engineOf(made);
		const { aged, kept } = await settledRuns(made, engine);
		const [agedRow, keptRow] = ledgerOf(made).rows;
		assert.equal(agedRow?.runId, aged);
		assert.equal(keptRow?.runId, kept);
		// A row of another project: its runs are not here to be looked at, so the row is nobody's here to prune.
		const elsewhere = { ...agedRow, runId: "wf-cccccccccccc", sessionId: "session-elsewhere", cwd: join(made.root, "elsewhere") };
		await appendFile(usageLedgerPath(made.storageDir), `${JSON.stringify(elsewhere)}\n`);
		// The first run ended twenty days ago.
		const record = (await readRun(runsDirectoryOf(made), aged)) as RunRecord;
		const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
		Object.assign(record, { createdAt: old, startedAt: old, endedAt: old, ownerPid: 999_999 });
		await writeRun(runsDirectoryOf(made), record);

		const next = engineOf(made);
		await startOf(next, made);
		assert.equal(existsSync(join(runsDirectoryOf(made), aged)), false, "the retention deleted the run");
		assert.deepEqual(
			ledgerOf(made).rows.map((row) => [row.runId, row.cwd]),
			[
				[kept, made.cwd],
				[elsewhere.runId, elsewhere.cwd],
			],
			"the rows of the deleted run went with it, and nothing else did",
		);
		assert.deepEqual(
			next.cost().children.map((child) => child.runId),
			[kept],
		);
	});

	it("prunes nothing, and adds nothing, at a session start that could not list the runs of the project", {
		skip: POSIX_ONLY,
	}, async () => {
		const made = await world();
		const engine = engineOf(made);
		if (process.getuid?.() === 0) return;
		await settledRuns(made, engine);
		// The first run ended long ago, and would go if the retention could read the directory.
		const [agedRow] = ledgerOf(made).rows;
		const directory = runsDirectoryOf(made);
		const record = (await readRun(directory, agedRow.runId)) as RunRecord;
		const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
		Object.assign(record, { createdAt: old, startedAt: old, endedAt: old });
		await writeRun(directory, record);
		await chmod(directory, 0o000);
		try {
			const next = engineOf(made);
			await startOf(next, made);
			assert.ok(
				made.ui.notes.some((note) => note.message.includes("could not read its storage")),
				"the user is told",
			);
			assert.equal(ledgerOf(made).rows.length, 2, "nothing is pruned of runs that could not be looked at");
		} finally {
			await chmod(directory, 0o700);
		}
	});
});

describe("the events of one run's life", () => {
	it("go out on the bus, and to the listeners of the core", async () => {
		const made = await world();
		const engine = engineOf(made);
		const seen: Array<[string, string]> = [];
		const offRun = engine.onChange((run) => seen.push(["run", run.status]));
		const offChild = engine.onChild((child) => seen.push(["child", child.state]));
		const offUsage = engine.onUsage((usage) => seen.push(["usage", usage.state]));
		made.runner.onAsk = (ask) => ask.say("ok", USED);
		const started = dataOf(await engine.createWorkflow({ name: "Life", origin: { kind: "script", text: ONE_ASK } }));
		await engine.waitFor(started.runId, 10_000);
		await new Promise((resolve) => setTimeout(resolve, 150));

		const bus = made.bus;
		const runs = bus.onChannel(EVENT_CHANNELS.run) as Array<{ runId: string; status: string; phase: string }>;
		assert.equal(runs[0]?.status, "running", "a run event for its start");
		assert.ok(runs.every((event) => event.runId === started.runId));
		assert.deepEqual(runs.filter((event) => event.status === "completed").length, 1, "and one for its settle");
		assert.equal(runs.at(-1)?.status, "completed");
		const children = bus.onChannel(EVENT_CHANNELS.child) as Array<{
			askId: string;
			agentKey: string;
			agent: string;
			state: string;
		}>;
		assert.ok(children.length >= 1);
		assert.deepEqual([children[0]?.agent, children[0]?.askId], ["reviewer", `ask-${agentKey({ name: "reviewer" })}-0`]);
		assert.equal(children[0]?.agentKey, agentKey({ name: "reviewer" }));
		assert.ok(
			children.some((event) => event.state === "done"),
			"the settle of the ask is told on the child channel too",
		);
		const usages = bus.onChannel(EVENT_CHANNELS.usage) as Array<{ state: string; billed: boolean; usage: { input: number } }>;
		assert.deepEqual(
			usages.map((event) => [event.state, event.billed, event.usage.input]),
			[["done", true, USED.input]],
		);
		assert.ok(bus.onChannel(EVENT_CHANNELS.jobsChanged).length >= 1);
		assert.equal(bus.onChannel(EVENT_CHANNELS.waiting).length, 0);
		assert.deepEqual(
			seen.filter(([kind]) => kind === "usage").map(([, state]) => state),
			["done"],
		);
		assert.ok(seen.some(([kind, state]) => kind === "run" && state === "completed"));
		assert.ok(seen.some(([kind]) => kind === "child"));
		offRun();
		offChild();
		offUsage();
		const told = seen.length;

		made.runner.onAsk = (ask) => ask.question("Which?");
		const asking = dataOf(await engine.createWorkflow({ name: "Ask", origin: { kind: "script", text: ONE_ASK } }));
		await engine.waitFor(asking.runId, 10_000);
		const waiting = bus.onChannel(EVENT_CHANNELS.waiting) as Array<{ runId: string; questions: unknown[] }>;
		assert.equal(waiting.length, 1);
		assert.equal(waiting[0]?.questions.length, 1);
		assert.equal(seen.length, told, "nothing is told to a listener that stopped listening");
		await engine.stop({ runId: asking.runId });
	});
});
