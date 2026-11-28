import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";

import { compileHoleFill } from "../compiler/index.ts";
import type { HoleFill } from "../runtime/driver.ts";
import { agentKey } from "../runtime/keys.ts";
import type { RecordedCommand } from "../runtime/world.ts";
import type { Limits, RunRecord } from "../types.ts";
import {
	breathe,
	type FakeAsk,
	FakeClock,
	type Harness,
	START,
	startRun,
	stopEverything,
	until,
} from "./fixtures/driver-harness.ts";

after(stopEverything);

const run = promisify(execFile);

/** Three asks on three agents, started together. */
const together = [
	'phase("work");',
	'const a = agent("anna", "You are Anna.");',
	'const b = agent("bruno", "You are Bruno.");',
	'const c = agent("carla", "You are Carla.");',
	'const all = await Promise.all([a.ask("one"), b.ask("two"), c.ask("three")]);',
	"return all;",
].join("\n");

/** One ask, which a test holds. */
const single = ['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("hold me");'].join("\n");

const ANNA = agentKey({ name: "anna" });

/** The pid of a process that never was: what the record of a run says whose owner is long gone. */
const FOREIGN_PID = 2_000_000;

/** Whether a process is still there. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("pause, resume, and stop", () => {
	it("holds the whole run: the children are aborted, nothing is journaled, no queued ask is admitted, and each ask starts again on resume", async () => {
		const h = await startRun(together, { maxConcurrency: 2 });
		h.runner.onAsk = () => undefined;
		const running = await h.runner.started(2);
		const statuses: string[] = [];
		h.driver.onChange((record) => statuses.push(record.status));
		await until(() => h.journal.entries.some((entry) => entry.op === "phase"), "the phase marker to be journaled");
		await until(() => h.run.steps.length === 3, "the ask that waits for a slot to be recorded");
		await h.driver.pause();
		assert.deepEqual([h.run.status, h.run.pausedAt], ["paused", START]);
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["paused", "paused", "queued"],
		);
		assert.deepEqual(
			h.run.agents.map((agent) => agent.state),
			["paused", "paused", "idle"],
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase"],
			"the outcome of a paused ask is not journaled, exactly like a stop",
		);
		assert.deepEqual(h.settled, [], "a paused ask has not settled");
		await h.clock.advance(5_000);
		assert.equal(h.runner.requests.length, 2, "no queued ask is admitted while the run is paused");
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["paused", "paused", "queued"],
		);

		await h.driver.resume();
		assert.deepEqual(
			[h.run.status, h.run.pausedAt, h.run.pausedMs],
			["running", undefined, 5_000],
			"the time the run was paused is kept apart",
		);
		// With two slots, the ask that was queued and the two that were paused are not ordered: what
		// holds is that each paused ask starts again with its identity, told where it left off.
		const isRestart = (ask: FakeAsk): boolean => running.some((before) => before.request.askId === ask.request.askId);
		const again = (await h.runner.started(4)).slice(2);
		for (const ask of again) {
			if (!isRestart(ask)) {
				assert.equal(ask.request.instructions, "three", "the queued ask is admitted on resume");
				continue;
			}
			const before = running.find((paused) => paused.request.askId === ask.request.askId);
			assert.equal(ask.request.instructions.split("\n")[0], before?.request.instructions);
			assert.match(
				ask.request.instructions,
				/\n\nThe previous attempt at this task was paused\. Continue from where you left off\.$/,
			);
		}
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["running", "queued", "running"],
			"two asks are admitted with two slots, and the third waits for one again",
		);
		assert.deepEqual(
			h.run.agents.map((agent) => agent.state),
			["running", "idle", "running"],
		);
		// Every child counts: the two before the pause, the one that started again on the resume, and the one that waited.
		assert.equal(h.run.spawns, 4, "a start after a pause is a spawn, as a first start is");
		again[0]?.say("first");
		const thirdStarted = h.runner.next();
		again[1]?.say("second");
		const last = await thirdStarted;
		assert.equal([again[0], again[1], last].filter(isRestart).length, 2, "each paused ask started again");
		assert.equal(h.run.spawns, 5, "and the other ask that started again is one more");
		// A result is the script's once it is journaled: the two that finished are written before the stop.
		await until(
			() => h.journal.entries.filter((entry) => entry.op === "ask").length === 2,
			"the two finished asks to be journaled",
		);
		await h.driver.pause();
		assert.equal(h.run.status, "paused");
		await h.driver.stop("user");
		assert.deepEqual(await h.done, { status: "stopped", stopReason: "user" });
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			running.indexOf(last) === -1 && last.request.instructions.startsWith("three")
				? ["done", "done", "cancelled"]
				: h.run.steps.map((step) => (step.label === last.request.instructions.split("\n")[0] ? "cancelled" : "done")),
			"the ask that was going on when the run was stopped is cancelled, and the two that finished are done",
		);
		assert.ok(statuses.includes("paused"), "a listener sees the run pause");
		assert.equal(statuses.at(-1), "stopped");
	});

	it("holds one agent's running ask and leaves the others going", async () => {
		const h = await startRun(together);
		h.runner.onAsk = () => undefined;
		const asks = await h.runner.started(3);
		await h.driver.pause(ANNA);
		assert.deepEqual(
			h.run.steps.map((step) => [step.agent, step.state]),
			[
				["anna", "paused"],
				["bruno", "running"],
				["carla", "running"],
			],
		);
		assert.deepEqual(
			h.run.agents.map((agent) => agent.state),
			["paused", "running", "running"],
		);
		assert.equal(h.run.status, "running", "the rest of the run goes on");
		assert.equal(h.run.pausedAt, undefined);
		asks[1]?.say("two");
		asks[2]?.say("three");
		await h.driver.resume();
		const restarted = (await h.runner.started(4))[3];
		assert.equal(restarted.request.askId, asks[0]?.request.askId);
		assert.match(restarted.request.instructions, /was paused\. Continue from where you left off\.$/);
		restarted.say("one");
		assert.deepEqual(await h.done, { status: "completed", value: ["one", "two", "three"] });
		assert.equal(h.run.pausedMs, 0, "pausing one agent does not pause the run");
	});

	it("leaves the time a run is paused out of its timeout", async () => {
		const h = await startRun(single, { limits: { timeoutMs: 10_000 } });
		h.runner.onAsk = () => undefined;
		await h.runner.started(1);
		await h.driver.pause();
		await h.clock.advance(120_000);
		assert.equal(h.run.status, "paused", "two minutes paused do not use any of the ten seconds");
		const restarted = h.runner.next();
		await h.driver.resume();
		// A stop asked for at the resume would have settled by now.
		await breathe();
		assert.equal(h.run.status, "running", "a resume does not stop the run at once: the two minutes paused are not time it ran");
		const heldAgain = await restarted;
		await h.clock.advance(9_999);
		assert.equal(h.run.status, "running", "the timeout counts only the time the run was going on");
		await h.driver.pause();
		await h.driver.resume();
		await h.clock.advance(1);
		assert.deepEqual(await h.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The run ran for 10000 ms without the time it was paused, the most that timeout_ms allows. Raise the limit, or amend the run.",
			},
		});
		assert.equal(h.run.pausedMs, 120_000);
		assert.equal(heldAgain.isDone, true, "the child of the ask is aborted");

		const plain = await startRun(single, { limits: { timeoutMs: 10_000 } });
		plain.runner.onAsk = () => undefined;
		const held = (await plain.runner.started(1))[0];
		await plain.clock.advance(10_000);
		assert.deepEqual(await plain.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The run ran for 10000 ms without the time it was paused, the most that timeout_ms allows. Raise the limit, or amend the run.",
			},
		});
		assert.equal(held?.isDone, true, "the child of the ask is aborted");
	});

	it("leaves the record of a paused ask alone when a report of its ended child arrives late", async () => {
		const h = await startRun(single);
		h.runner.onAsk = () => undefined;
		const ask = await h.runner.next();
		await h.driver.pause();
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["paused"],
		);
		// The child wrote its blocking question just before the pause ended it: the runner raises
		// the question when its poll next looks at the files of the child, so the event reaches the
		// host after the ask is paused. The child is gone, so no question of it is pending and the
		// step stays paused; an answer then has nothing to reach.
		const question = ask?.question("Which file?");
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["paused"],
			"a question of a dead child does not un-pause the step",
		);
		assert.deepEqual(h.run.questions, [], "a child that no longer runs asks nobody anything");
		assert.equal(await h.driver.answer(question, "src/a.ts"), false, "there is no question left to answer");
		// The last report of the dying child may say it waits on the provider: the step stays paused.
		ask?.waitingProvider();
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["paused"],
		);
		// And the ask itself resumes as any paused ask does.
		const restarting = h.runner.next();
		await h.driver.resume();
		const again = await restarting;
		assert.match(again.request.instructions, /was paused\. Continue from where you left off\.$/);
		again.say("the answer");
		assert.deepEqual(await h.done, { status: "completed", value: "the answer" });
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["done"],
		);
	});

	it("closes a question that was pending when its ask was paused: nothing waits for it, and no answer reaches the ask that starts again", async () => {
		const h = await startRun(single);
		h.runner.onAsk = (ask) => {
			if (h.runner.asks.length === 1) ask.question("Which file?", "I cannot find the config.");
		};
		const first = await h.runner.next();
		await until(() => h.run.questions.length === 1, "the question to be asked");
		const question = h.run.questions[0];
		assert.ok(question);
		assert.equal(h.run.steps[0]?.state, "waiting-answer");

		// An answer that is on its way to the child when the pause ends it is not recorded.
		let release = (): void => undefined;
		const onItsWay = new Promise<void>((open) => {
			release = open;
		});
		h.runner.answer = async () => {
			await onItsWay;
			return true;
		};
		const answering = h.driver.answer(question.id, "src/config.ts");

		await h.driver.pause(first.request.agentKey);
		release();
		assert.equal(await answering, false, "the question was closed by the pause, so the answer is not the driver's to record");
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["paused"],
		);
		assert.deepEqual(
			h.run.questions.map((pending) => [pending.question, pending.answeredAt, pending.answer]),
			[["Which file?", START, "Cancelled: the attempt that asked ended."]],
			"a question of an attempt that ended is closed, and is pending no more",
		);

		const restarting = h.runner.next();
		await h.driver.resume();
		const again = await restarting;
		assert.equal(await h.driver.answer(question.id, "src/config.ts"), false, "the child that starts again never asked it");
		assert.equal(question.answer, "Cancelled: the attempt that asked ended.");
		again.say("found it");
		assert.deepEqual(await h.done, { status: "completed", value: "found it" });
	});

	it("closes a question that is still pending when the run is stopped, saying that the run ended first", async () => {
		const h = await startRun(single);
		h.runner.onAsk = (ask) => {
			ask.question("Which file?");
		};
		await until(() => h.run.questions.length === 1, "the question to be asked");
		await h.driver.stop("user");
		assert.deepEqual(
			h.run.questions.map((pending) => [pending.answeredAt, pending.answer]),
			[[START, "Cancelled: the run ended before the question was answered."]],
			"the run ending is what closed it, and the answer says so",
		);
		assert.equal(await h.driver.answer(h.run.questions[0]?.id ?? "", "src/config.ts"), false);
	});

	it("is a no-op on a run that is settled, and a stop on one that was never started", async () => {
		const h = await startRun(single);
		await h.done;
		await h.driver.pause();
		await h.driver.resume();
		await h.driver.stop("user");
		assert.equal(h.run.status, "completed");
		assert.deepEqual(await h.done, { status: "completed", value: "done: hold me" });
	});
});

describe("a stop", () => {
	it("ends a command of the run together with everything it started, through the signal the driver passes to runCommand", async () => {
		const h = await startRun(
			[
				'phase("build");',
				'const w = agent("worker", "You work.");',
				'await w.ask("prepare");',
				'const out = await world.run("node", [',
				'\t"-e",',
				"\t\"require('node:fs').writeFileSync('pid.txt', String(process.pid)); setInterval(() => {}, 1000);\",",
				"]);",
				"return out.exitCode;",
			].join("\n"),
		);
		const pidFile = join(h.cwd, "pid.txt");
		let pid = 0;
		for (let turn = 0; turn < 1_000 && pid === 0; turn++) {
			pid = Number.parseInt(await readFile(pidFile, "utf8").catch(() => ""), 10) || 0;
			if (pid === 0) await breathe(2);
		}
		assert.notEqual(pid, 0, "the command started and wrote its process id");
		assert.equal(alive(pid), true);
		await h.driver.stop("user");
		assert.equal(
			alive(pid),
			false,
			"the command is ended: on POSIX nothing else would reach it, as it sits in a session of its own",
		);
		assert.deepEqual(await h.done, { status: "stopped", stopReason: "user" });
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase", "ask"],
			"a command a stop ended leaves no result in the journal, so a resume runs it again",
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.kind, step.state]),
			[
				["ask", "done"],
				["run", "cancelled"],
			],
		);
	});

	it("does not record a fill whose writes a stop raced: the hole is not marked filled and asks again on a resume", async () => {
		const h = await startRun(
			[
				'phase("decide");',
				'const w = agent("worker", "You work.");',
				'const facts = await w.ask("facts");',
				'const plan = await hole<string>("how", "plan it");',
				"return plan;",
			].join("\n"),
		);
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions === "facts") ask.say("the facts");
		};
		await h.runner.started(1);
		await until(() => h.run.holes[0]?.status === "waiting", "the hole to park");
		const hole = h.run.holes[0];
		assert.ok(hole);
		const filling = h.driver.fillHole(hole.id, await fillOf(h, 'return "in fill";'));
		// One turn of the event loop: the fill passes its checks and starts writing its files, and the stop lands under them.
		await Promise.resolve();
		await h.driver.stop("user");
		assert.equal(await filling, false, "a fill the stop raced is not a fill");
		assert.equal(hole.status, "cancelled", "the hole waits again when the run is resumed");
		assert.equal(hole.filledAt, undefined);
		assert.ok(!h.journal.entries.some((entry) => entry.op === "hole"), "no answer of the hole is in the journal");
		assert.deepEqual(await h.done, { status: "stopped", stopReason: "user" });
	});

	it("says one instant for the end of a run: when it was stopped, whatever the clock did before the sandbox confirmed it and before the record was written last", async () => {
		const expected = [10_000, new Date(START + 10_000).toISOString()];

		// The clock goes on between the stop and the moment the driver starts to settle: the sandbox takes a turn to end.
		const stopped = await startRun(single);
		stopped.runner.onAsk = () => undefined;
		await stopped.runner.started(1);
		await stopped.clock.advance(10_000);
		const stopping = stopped.driver.stop("user");
		await stopped.clock.advance(5_000);
		await stopping;
		assert.deepEqual([stopped.run.activeMs, stopped.run.endedAt], expected, "the run ended when it was stopped");

		// The clock goes on while the run settles: the journal is closed before the record is written for the last time.
		const settled = await startRun(single);
		settled.runner.onAsk = () => undefined;
		await settled.runner.started(1);
		await settled.clock.advance(10_000);
		const close = settled.journal.close.bind(settled.journal);
		settled.journal.close = async () => {
			await close();
			await settled.clock.advance(5_000);
		};
		await settled.driver.stop("user");
		assert.deepEqual([settled.run.activeMs, settled.run.endedAt], expected, "the settle of the run is none of its time");
	});
});

describe("a command of a run on record", () => {
	/** What the command of the scripts below runs: it writes its process id and then waits for `go.txt`, for fifteen seconds at the most. */
	const WAITS =
		"const fs = require('node:fs'); fs.writeFileSync('pid.txt', String(process.pid)); const until = Date.now() + 15000; " +
		"(function wait() { if (fs.existsSync('go.txt') || Date.now() > until) process.exit(0); setTimeout(wait, 5); })();";

	/** A run that asks once and then starts the waiting process; it returns the exit code of the command. */
	const script = [
		'phase("build");',
		'const w = agent("worker", "You work.");',
		'await w.ask("prepare");',
		`const out = await world.run("node", ["-e", ${JSON.stringify(WAITS)}]);`,
		"return out.exitCode;",
	].join("\n");

	/** Whether `path` is there. */
	async function there(path: string): Promise<boolean> {
		return access(path).then(
			() => true,
			() => false,
		);
	}

	/** Starts the script and waits until its command runs and is on record: what the record holds, and the id of the process. */
	async function recorded(h: Harness): Promise<{ onRecord: RecordedCommand[]; pid: number }> {
		const file = join(h.dir, "commands.json");
		let onRecord: RecordedCommand[] = [];
		let pid = 0;
		for (let turn = 0; turn < 1_000 && (onRecord.length === 0 || pid === 0); turn++) {
			const text = await readFile(file, "utf8").catch(() => "");
			onRecord = text === "" ? [] : (JSON.parse(text) as RecordedCommand[]);
			pid = Number.parseInt(await readFile(join(h.cwd, "pid.txt"), "utf8").catch(() => ""), 10) || 0;
			if (onRecord.length === 0 || pid === 0) await breathe(2);
		}
		assert.deepEqual(
			onRecord.map((entry) => entry.pid),
			[pid],
			"the command is on record from its start, as the process it runs as, and nothing else is",
		);
		return { onRecord, pid };
	}

	/** Waits until the record of the run is gone, and says so. */
	async function offRecord(h: Harness): Promise<void> {
		const file = join(h.dir, "commands.json");
		for (let turn = 0; turn < 1_000 && (await there(file)); turn++) await breathe(2);
		assert.equal(await there(file), false, "the record of the run goes when nothing of its command is left to end");
	}

	it("is in commands.json of the run while the command runs, and gone once the command ended", async () => {
		const h = await startRun(script);
		const { onRecord, pid } = await recorded(h);
		assert.notEqual(pid, 0, "the command started and wrote its process id");
		assert.deepEqual(
			onRecord.map((entry) => [entry.command, Number.isFinite(Date.parse(entry.startedAt))]),
			[[["node", "-e", WAITS].join(" ").slice(0, 200), true]],
			"the record says what runs, on one line, and when it started",
		);
		await writeFile(join(h.cwd, "go.txt"), "go");
		assert.deepEqual(await h.done, { status: "completed", value: 0 });
		await offRecord(h);
	});

	it("is taken off the record when a stop ends the command, so that no later host goes for the id of a process that is gone", async () => {
		const h = await startRun(script);
		const { pid } = await recorded(h);
		await h.driver.stop("user");
		assert.deepEqual(await h.done, { status: "stopped", stopReason: "user" });
		assert.equal(alive(pid), false, "the stop ended the command through the signal of the run");
		await offRecord(h);
	});
});

describe("a command a pause interrupted", () => {
	it("marks the step for a re-run, ends the command, and runs it again to its result on resume", async () => {
		const h = await startRun(
			[
				'phase("build");',
				'const w = agent("worker", "You work.");',
				'await w.ask("prepare");',
				'const out = await world.run("node", [',
				'\t"-e",',
				"\t\"const fs = require('node:fs'); fs.appendFileSync('pids.txt', process.pid + ' '); const since = Date.now(); (function wait() { if (fs.existsSync('go.txt')) process.exit(0); if (Date.now() - since > 15000) process.exit(2); setTimeout(wait, 5); })();\",",
				"]);",
				"return out.exitCode;",
			].join("\n"),
		);
		const pidFile = join(h.cwd, "pids.txt");
		const pids = async (): Promise<string[]> =>
			(await readFile(pidFile, "utf8").catch(() => "")).trim().split(/\s+/).filter(Boolean);
		let first: string[] = [];
		for (let turn = 0; turn < 1_000 && first.length === 0; turn++) {
			first = await pids();
			if (first.length === 0) await breathe(2);
		}
		const pid = Number.parseInt(first[0] ?? "", 10);
		assert.notEqual(pid, 0, "the command started and wrote its process id");
		const step = h.run.steps[1];
		assert.ok(step);

		await h.driver.pause();
		assert.deepEqual([h.run.status, h.run.pausedAt], ["paused", START]);
		await until(() => !alive(pid), "the pause to end the command through the signal of the run");
		await until(() => step.endedAt !== undefined, "the step of the command to be marked for a re-run");
		assert.deepEqual([step.kind, step.state, step.startedAt, step.endedAt], ["run", "paused", START, START]);
		await h.clock.advance(2_000);
		assert.equal(step.endedAt, START, "the stretch paused adds nothing to the attempt it ended");

		await h.driver.resume();
		assert.deepEqual([h.run.status, h.run.pausedAt, h.run.pausedMs], ["running", undefined, 2_000]);
		let second: string[] = [];
		for (let turn = 0; turn < 1_000 && second.length < 2; turn++) {
			second = await pids();
			if (second.length < 2) await breathe(2);
		}
		assert.equal(second.length, 2, "the command runs again on the resume");
		assert.notEqual(second[0], second[1], "the re-run is another process: nothing of the first attempt is reused");
		assert.equal(step.startedAt, START + 2_000, "the re-run begins where the resume is, with its time of its own");
		await writeFile(join(h.cwd, "go.txt"), "go");
		assert.deepEqual(await h.done, { status: "completed", value: 0 });
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase", "ask", "run"],
			"the attempt the pause cancelled left no result in the journal, exactly like a stop",
		);
		assert.deepEqual(h.journal.entries[2]?.outcome, { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } });
		assert.deepEqual([step.state, step.startedAt, step.endedAt], ["done", START + 2_000, START + 2_000]);
	});
});

describe("the clock of a paused step", () => {
	it("stands still while the step is paused, and runs again from where the ask starts again", async () => {
		const h = await startRun(single);
		h.runner.onAsk = () => undefined;
		const first = (await h.runner.started(1))[0];
		const step = h.run.steps[0];
		assert.ok(first && step);
		await h.clock.advance(2_000);
		await h.driver.pause();
		assert.deepEqual([step.startedAt, step.endedAt, step.state], [START, START + 2_000, "paused"]);
		await h.clock.advance(60_000);
		assert.equal(step.endedAt, START + 2_000, "a minute paused does not add to the step");
		const restarted = h.runner.next();
		await h.driver.resume();
		const again = await restarted;
		assert.deepEqual(
			[step.startedAt, step.endedAt, step.state],
			[START + 62_000, undefined, "running"],
			"the ask that starts again gets a new start and no end",
		);
		await h.clock.advance(500);
		assert.equal(step.endedAt, undefined);
		again.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: "done" });
		assert.equal(step.endedAt, START + 62_500);
	});
});

describe("a run that a new driver starts again", () => {
	it("is owned by the process that drives it: the record names this process from the first start and from every resume", async () => {
		const first = await startRun(single, { record: { ownerPid: FOREIGN_PID } });
		first.runner.onAsk = () => undefined;
		await first.runner.started(1);
		assert.equal(first.run.ownerPid, process.pid, "a run is owned by the process that starts it, whatever the record said");
		assert.equal(first.run.status, "running");
		// What a stop and a crash of the owner leave behind: the pid of a process that is gone.
		await first.driver.stop("user");
		first.run.ownerPid = FOREIGN_PID;

		const again = await startRun(single, { run: first.run, replay: true });
		again.runner.onAsk = () => undefined;
		const held = await again.runner.started(1);
		assert.equal(again.run.ownerPid, process.pid, "the driver that resumes a run takes over its record");
		assert.equal(again.run.status, "running");
		await again.driver.pause();
		await again.driver.resume();
		const restarted = await again.runner.next();
		assert.equal(again.run.ownerPid, process.pid, "a pause and a resume of the same driver keep it");
		restarted.say("done");
		assert.deepEqual(await again.done, { status: "completed", value: "done" });
		assert.equal(held[0]?.isDone, true);
	});

	it("closes a question that a crash left pending before the resumed run asks anything", async () => {
		const script = [
			'phase("work");',
			'const w = agent("worker", "You work.");',
			'await w.ask("first");',
			'return await w.ask("second");',
		].join("\n");
		const first = await startRun(script);
		first.runner.onAsk = () => undefined;
		const crashed = await first.runner.next();
		crashed.question("Which file?");
		await until(() => first.run.questions.length === 1, "the question to be asked");
		await first.driver.stop("user");
		// What a crash leaves in the record instead: no end, and the question still pending.
		const question = first.run.questions[0];
		assert.ok(question);
		delete question.answeredAt;
		delete question.answer;
		first.run.status = "running";
		delete first.run.endedAt;
		delete first.run.stopReason;

		const again = await startRun(script, { run: first.run, replay: true });
		again.runner.onAsk = () => undefined;
		assert.deepEqual(
			[question.answeredAt, question.answer],
			[START, "Cancelled: the attempt that asked ended."],
			"the asks of the execution that crashed are gone, and their questions are pending no more",
		);
		assert.equal(
			again.run.questions.filter((pending) => pending.answeredAt === undefined).length,
			0,
			"so no wait stops for a question nobody asked",
		);
		const live = await again.runner.started(1);
		assert.equal(await again.driver.answer(question.id, "src/config.ts"), false, "no child of the resumed run asked it");
		assert.deepEqual(again.runner.answers, []);
		live[0]?.say("first done");
		const second = await again.runner.next();
		second.say("second done");
		assert.deepEqual(await again.done, { status: "completed", value: "second done" });
	});

	it("counts only the time the run was active against its timeout, over any number of stops and resumes: the time it lay stopped is not its time", async () => {
		// One clock for the whole life of the run: ten seconds of run before each stop, and ten seconds stopped in between.
		const clock = new FakeClock();
		const settings = { limits: { timeoutMs: 25_000 }, clock };
		const first = await startRun(single, settings);
		first.runner.onAsk = () => undefined;
		await first.runner.started(1);
		await first.clock.advance(10_000);
		await first.driver.stop("user");
		assert.equal(first.run.activeMs, 10_000, "the record says how long the run was active when it ended");
		await clock.advance(10_000);

		const second = await startRun(single, { ...settings, run: first.run, replay: true });
		second.runner.onAsk = () => undefined;
		await second.runner.started(1);
		await clock.advance(10_000);
		await second.driver.stop("user");
		assert.equal(second.run.activeMs, 20_000);
		await clock.advance(10_000);

		const third = await startRun(single, { ...settings, run: second.run, replay: true });
		third.runner.onAsk = () => undefined;
		// A stop asked for at the start would have settled by now.
		await breathe();
		assert.equal(third.run.status, "running", "twenty seconds of run so far leave the third attempt five, not none");
		const held = await third.runner.started(1);
		await clock.advance(4_999);
		assert.equal(third.run.status, "running");
		await clock.advance(1);
		assert.deepEqual(await third.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The run ran for 25000 ms without the time it was paused, the most that timeout_ms allows. Raise the limit, or amend the run.",
			},
		});
		assert.equal(third.run.activeMs, 25_000);
		assert.equal(held[0]?.isDone, true);
	});

	it("counts what a run ran before against a limit that a later attempt alone brings, and stops it at once when that time is past the limit", async () => {
		// The repro of the review: two attempts of ten minutes with half an hour stopped in between, and a limit of
		// twenty-five minutes that the third attempt alone is given.
		const clock = new FakeClock();
		const MINUTE = 60_000;
		const resume = async (run: RunRecord, limits?: Limits): Promise<Harness> => {
			const again = await startRun(single, { run, replay: true, clock, limits });
			again.runner.onAsk = () => undefined;
			return again;
		};
		let h = await startRun(single, { clock });
		h.runner.onAsk = () => undefined;
		await h.runner.started(1);
		await clock.advance(10 * MINUTE);
		await h.driver.stop("user");
		assert.equal(h.run.activeMs, 10 * MINUTE);
		await clock.advance(30 * MINUTE);
		h = await resume(h.run);
		await h.runner.started(1);
		await clock.advance(10 * MINUTE);
		await h.driver.stop("user");
		assert.equal(h.run.activeMs, 20 * MINUTE, "the half hour the run lay stopped is none of its time");
		await clock.advance(30 * MINUTE);
		h = await resume(h.run, { timeoutMs: 25 * MINUTE });
		const held = await h.runner.started(1);
		assert.equal(h.run.status, "running", "twenty minutes ran in two attempts: five are left");
		await clock.advance(4 * MINUTE);
		assert.equal(h.run.status, "running");
		await clock.advance(1 * MINUTE);
		const budget = (limit: number) => ({
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message: `The run ran for ${limit} ms without the time it was paused, the most that timeout_ms allows. Raise the limit, or amend the run.`,
			},
		});
		assert.deepEqual(await h.done, budget(25 * MINUTE));
		assert.deepEqual([h.run.activeMs, h.run.pausedMs], [25 * MINUTE, 0]);
		assert.equal(held[0]?.isDone, true);

		// The record says the run ran twenty-five minutes: resumed under a limit of five, it stops before any ask starts.
		const over = await resume(h.run, { timeoutMs: 5 * MINUTE });
		assert.deepEqual(await Promise.race([over.done, breathe().then(() => "still going")]), budget(5 * MINUTE));
		assert.deepEqual(over.runner.asked, [], "no child is started for a run that used up its limit before");
		assert.equal(over.run.activeMs, 25 * MINUTE);
	});

	it("keeps the time a run was active before its owner crashed, as of the last write of its record", async () => {
		const settings = { limits: { timeoutMs: 60 * 60_000 } };
		const first = await startRun(single, settings);
		first.runner.onAsk = () => undefined;
		const working = (await first.runner.started(1))[0];
		await first.clock.advance(30 * 60_000);
		// The subagent reports what it used, which writes the record; the owner crashes half an hour after that.
		working?.usage({ turns: 1 });
		await breathe();
		const onDisk: RunRecord = JSON.parse(JSON.stringify(first.run));
		assert.equal(onDisk.activeMs, 30 * 60_000, "the record was written with the time the run had been active");
		await first.driver.stop("user");

		// What the crash leaves: the record of the last write, still running and without an end.
		onDisk.status = "running";
		delete onDisk.endedAt;
		delete onDisk.stopReason;
		const second = await startRun(single, { ...settings, run: onDisk, replay: true });
		second.runner.onAsk = () => undefined;
		const resumed = await second.runner.started(1);
		await second.clock.advance(29 * 60_000);
		assert.equal(second.run.status, "running", "half an hour ran before the crash: half an hour is left, not the whole hour");
		await second.clock.advance(30 * 60_000);
		assert.deepEqual(await second.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The run ran for 3600000 ms without the time it was paused, the most that timeout_ms allows. Raise the limit, or amend the run.",
			},
		});
		assert.equal(second.run.activeMs, 60 * 60_000);
		// The clock went on for twenty-nine minutes while the run settled: the record says it ended when its hour was up.
		assert.equal(second.run.endedAt, new Date(second.clock.now() - 29 * 60_000).toISOString());
		assert.equal(resumed[0]?.isDone, true);
	});

	it("counts the active time the record kept when the owner died while the run was paused, and folds the pause in", async () => {
		const spent = await startRun(single);
		await spent.done;
		// Six seconds of work, then a pause of four seconds when the owner died; the record was last written in the pause.
		const record: RunRecord = {
			...spent.run,
			status: "paused",
			startedAt: new Date(START - 10_000).toISOString(),
			pausedAt: START - 4_000,
			pausedMs: 0,
			activeMs: 6_000,
			effectivePath: join(spent.dir, "paused", "effective.ts"),
		};
		const h = await startRun(single, { run: record, replay: true, limits: { timeoutMs: 10_000 } });
		h.runner.onAsk = () => undefined;
		// A stop asked for at the start would have settled by now.
		await breathe();
		assert.equal(h.run.status, "running", "six seconds ran before: four are left, not none");
		await h.runner.started(1);
		assert.deepEqual([h.run.pausedAt, h.run.pausedMs], [undefined, 4_000], "the pause of the record is folded in at once");
		await h.clock.advance(3_999);
		assert.equal(h.run.status, "running", "six seconds ran before: four are left");
		await h.clock.advance(1);
		assert.equal((await h.done).status, "stopped");
		assert.equal(h.run.stopReason, "budget");
		assert.equal(h.run.pausedMs, 4_000, "the folded pause stays on the record");
		assert.equal(h.run.activeMs, 10_000);
	});

	it("counts what it ran before against the timeout of the new attempt, and keeps what it lay paused apart", async () => {
		const first = await startRun(single, { limits: { timeoutMs: 10_000 } });
		first.runner.onAsk = () => undefined;
		await first.runner.started(1);
		await first.clock.advance(2_000);
		await first.driver.pause();
		await first.clock.advance(3_000);
		await first.driver.stop("user");
		assert.deepEqual(await first.done, { status: "stopped", stopReason: "user" });
		assert.equal(first.run.pausedAt, undefined, "the stop folds the pause the record held into the paused time");
		assert.equal(first.run.pausedMs, 3_000);
		assert.equal(first.run.endedAt, new Date(START + 5_000).toISOString());

		// A stopped run is resumed by a new driver, which replays its journal.
		const again = await startRun(single, { run: first.run, replay: true, limits: { timeoutMs: 10_000 } });
		again.runner.onAsk = () => undefined;
		const held = await again.runner.started(1);
		await again.clock.advance(7_999);
		assert.equal(
			again.run.status,
			"running",
			"two seconds ran before the pause and eight now: the three seconds paused are not counted",
		);
		await again.clock.advance(1);
		assert.deepEqual(await again.done, {
			status: "stopped",
			stopReason: "budget",
			error: {
				name: "BudgetExceeded",
				message:
					"The run ran for 10000 ms without the time it was paused, the most that timeout_ms allows. Raise the limit, or amend the run.",
			},
		});
		assert.equal(held[0]?.isDone, true, "the child of the ask is aborted");
		assert.equal(again.run.pausedMs, 3_000, "the record keeps the paused time of the first attempt");
	});

	it("folds a pause the record still holds into its paused time, when it starts again", async () => {
		// A run whose host went away while it was paused: the record holds the moment the pause began
		// and no end, and the driver that starts the run again folds the whole stretch in at once.
		// Its journal was lost with the host, so the attempt starts over a journal of its own.
		// The record is one written before the run kept its active time, so the time is taken from
		// when the run started and ended.
		const spent = await startRun(single);
		await spent.done;
		const record: RunRecord = {
			...spent.run,
			activeMs: undefined,
			status: "paused",
			startedAt: new Date(START - 10_000).toISOString(),
			endedAt: new Date(START - 6_000).toISOString(),
			pausedAt: START - 4_000,
			pausedMs: 0,
			effectivePath: join(spent.dir, "again", "effective.ts"),
		};
		const h = await startRun(single, { run: record, replay: true, limits: { timeoutMs: 10_000 } });
		h.runner.onAsk = () => undefined;
		await h.runner.started(1);
		assert.deepEqual([h.run.pausedAt, h.run.pausedMs], [undefined, 4_000], "the pause of the record is folded in at once");
		await h.clock.advance(5_999);
		assert.equal(h.run.status, "running", "four seconds ran before, four of them paused: the budget has a second left");
		await h.clock.advance(1);
		assert.equal((await h.done).status, "stopped");
		assert.equal(h.run.stopReason, "budget");
		assert.equal(h.run.pausedMs, 4_000, "the folded pause stays on the record");
	});
});

describe("a worktree", () => {
	/** The key of the agent the scripts below put in a worktree. */
	const BUILDER = agentKey({ name: "builder" });

	/** Makes a repository with a committed file in a directory of its own. */
	async function repository(): Promise<string> {
		const repo = await mkdtemp(join(tmpdir(), "subflow-driver-repo-"));
		const git = (...args: string[]) => run("git", args, { cwd: repo });
		await git("init", "-q");
		await git("config", "user.email", "test@example.com");
		await git("config", "user.name", "A Test");
		await mkdir(join(repo, "sub"));
		await writeFile(join(repo, "base.txt"), "base\n");
		await writeFile(join(repo, "sub", "inner.txt"), "inner\n");
		await git("add", "-A");
		await git("commit", "-qm", "base");
		return repo;
	}

	it("is allocated for an agent, patched after its ask, and removed when the run completes", async () => {
		const repo = await repository();
		const h = await startRun(
			[
				'phase("build");',
				'const w = agent("builder", { system: "You build.", worktree: true, cwd: "sub" });',
				'const made = await w.ask("make a file");',
				'await w.ask("hold");',
				'return [made, w.worktree === undefined ? "nowhere" : w.worktree.branch];',
			].join("\n"),
			{ cwd: repo },
		);
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions !== "make a file") return;
			void (async () => {
				await writeFile(join(ask.request.cwd, "made.txt"), "made\n");
				ask.touchedWith("write");
				ask.say("made a file");
			})();
		};
		const made = (await h.runner.started(1))[0];
		assert.ok(made);
		assert.equal(
			made.request.cwd,
			join(h.dir, "worktrees", BUILDER, "sub"),
			"the ask works inside the worktree, in the directory the persona named",
		);
		const hold = await h.runner.started(2);
		const baseCommit = (await run("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
		const branch = `wf/${h.run.id}/${BUILDER}`;
		assert.deepEqual(h.run.agents[0]?.worktree, {
			path: `worktrees/${BUILDER}`,
			branch,
			baseCommit,
			patchPath: `worktrees/${BUILDER}.patch`,
			files: ["sub/made.txt"],
		});
		assert.deepEqual(h.run.worktreeAgents, [BUILDER]);
		assert.match(await readFile(join(h.dir, "worktrees", `${BUILDER}.patch`), "utf8"), /\+made/);
		assert.deepEqual(
			h.journal.entries.find((entry) => entry.op === "ask")?.outcome,
			{
				ok: true,
				value: {
					value: "made a file",
					worktree: {
						path: join(h.dir, "worktrees", BUILDER),
						branch,
						patchPath: join(h.dir, "worktrees", `${BUILDER}.patch`),
					},
				},
			},
			"the agent's worktree, with absolute paths, comes back with the answer",
		);
		hold[1]?.say("released");
		assert.deepEqual(await h.done, { status: "completed", value: ["made a file", branch] });
		await assert.rejects(access(join(h.dir, "worktrees", BUILDER)), "the worktree is removed");
		assert.equal((await run("git", ["branch", "--list", branch], { cwd: repo })).stdout.trim(), "", "and so is its branch");
		await access(join(h.dir, "worktrees", `${BUILDER}.patch`));
		assert.equal(
			(await run("git", ["status", "--porcelain"], { cwd: repo })).stdout,
			"",
			"the workspace itself was never touched",
		);
	});

	it("keeps the file an agent was asked to write in the patch, under a directory git ignores and in the directory the ask ran in", async () => {
		const repo = await repository();
		await writeFile(join(repo, ".gitignore"), "out/\n");
		await run("git", ["add", "-A"], { cwd: repo });
		await run("git", ["commit", "-qm", "ignore out"], { cwd: repo });
		const h = await startRun(
			[
				'phase("build");',
				'const w = agent("builder", { system: "You build.", worktree: true, cwd: "sub", outputPath: "out/report.md" });',
				'return await w.ask("write the report");',
			].join("\n"),
			{ cwd: repo },
		);
		h.runner.onAsk = (ask) => {
			void (async () => {
				// The file the ask was asked for, where the persona names it: under the directory the ask ran in.
				await mkdir(join(ask.request.cwd, "out"));
				await writeFile(join(ask.request.cwd, "out", "report.md"), "the report\n");
				ask.touchedWith("write");
				ask.say("wrote the report");
			})();
		};
		const given = await h.runner.started(1);
		assert.equal(given[0]?.request.outputPath, "out/report.md", "the ask is told which file to write, as the persona names it");
		assert.deepEqual(await h.done, { status: "completed", value: "wrote the report" });
		assert.deepEqual(h.run.agents[0]?.worktree?.files, ["sub/out/report.md"]);
		// The worktree is gone with the completion of the run: the patch is all that carries the report.
		await assert.rejects(access(join(h.dir, "worktrees", BUILDER)), "the worktree is removed");
		assert.match(await readFile(join(h.dir, "worktrees", `${BUILDER}.patch`), "utf8"), /\+the report/);
	});

	it("fails the ask with WorktreeUnavailable when the workspace is not clean, and is kept when a run is stopped", async () => {
		const repo = await repository();
		await writeFile(join(repo, "untracked.txt"), "dirty\n");
		const dirty = await startRun(
			[
				'phase("build");',
				'const w = agent("builder", { system: "You build.", worktree: true });',
				'let code = "ran";',
				"try {",
				'\tawait w.ask("make a file");',
				"} catch (error) {",
				'\tcode = (error as { code?: string }).code ?? "none";',
				"}",
				"return code;",
			].join("\n"),
			{ cwd: repo },
		);
		assert.deepEqual(await dirty.done, { status: "completed", value: "WorktreeUnavailable" });
		assert.deepEqual(dirty.runner.asked, [], "no child is started for an agent that cannot get its worktree");
		assert.equal(dirty.run.agents[0]?.worktree, undefined);
		await run("rm", [join(repo, "untracked.txt")]);

		const stopped = await startRun(
			[
				'phase("build");',
				'const w = agent("builder", { system: "You build.", worktree: true });',
				'const made = await w.ask("make a file");',
				'await w.ask("hold");',
				"return made;",
			].join("\n"),
			{ cwd: repo },
		);
		stopped.runner.onAsk = () => undefined;
		const first = (await stopped.runner.started(1))[0];
		const secondStarted = stopped.runner.next();
		first?.say("made");
		await secondStarted;
		await until(() => stopped.run.agents[0]?.worktree !== undefined, "the worktree to be recorded");
		await stopped.driver.stop("user");
		assert.equal((await stopped.done).status, "stopped");
		await access(join(stopped.dir, "worktrees", BUILDER));
		assert.equal(
			(await run("git", ["worktree", "list", "--porcelain"], { cwd: repo })).stdout.includes(
				`branch refs/heads/wf/${stopped.run.id}/${BUILDER}`,
			),
			true,
			"a stopped run keeps its worktree for inspection",
		);
		assert.notEqual((await run("git", ["branch", "--list", `wf/${stopped.run.id}/${BUILDER}`], { cwd: repo })).stdout.trim(), "");
	});
});

/** Compiles the body of a fill for the first hole of the script of a run. */
async function fillOf(h: Harness, body: string): Promise<HoleFill> {
	const hole = h.script.holes[0];
	assert.ok(hole, "the script has a hole");
	const compiled = await compileHoleFill(
		{ source: h.source, script: h.script, fill: { text: body, path: join(h.dir, "fills", `${hole.id}.ts`) } },
		hole.id,
	);
	assert.ok(compiled.ok, `the fill of the test does not compile: ${JSON.stringify(compiled.ok ? [] : compiled.diagnostics)}`);
	return compiled;
}
