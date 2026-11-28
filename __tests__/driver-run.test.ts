import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";

import { compileHoleFill } from "../compiler/index.ts";
import type { CompiledScript } from "../compiler/types.ts";
import type { HoleFill } from "../runtime/driver.ts";
import { holeIdOf } from "../runtime/keys.ts";
import { type FakeAsk, type Harness, NO_USAGE, START, startRun, stopEverything, until } from "./fixtures/driver-harness.ts";

after(stopEverything);

/** A text the fake runner answers with, by the instructions it was given. */
const answerTo = (instructions: string): string => `done: ${instructions}`;

describe("a run while it goes", () => {
	it("records its phases, its steps, and its logs, and journals every result in delivery order", async () => {
		const h = await startRun(
			[
				'const w = agent("worker", "You work.");',
				'phase("plan");',
				'const plan = await w.ask("plan it");',
				'phase("build");',
				'const built = await world.run("echo", ["built"]);',
				'log("built: " + built.stdout.trim());',
				"return plan;",
			].join("\n"),
		);
		assert.deepEqual(await h.done, { status: "completed", value: answerTo("plan it") });
		const run = h.run;
		assert.equal(run.status, "completed");
		assert.equal(run.startedAt, new Date(START).toISOString());
		assert.equal(run.endedAt, new Date(START).toISOString());
		assert.deepEqual(run.result, { value: answerTo("plan it") });
		assert.equal(run.error, undefined);
		assert.deepEqual(
			run.phaseStates.map((state) => [state.index, state.state, state.entered]),
			[
				[0, "done", 1],
				[1, "done", 1],
			],
		);
		assert.deepEqual(
			run.steps.map((step) => [step.id, step.kind, step.phase, step.site, step.label, step.state]),
			[
				[2, "ask", "plan", "L3C20", "plan it", "done"],
				[4, "run", "build", "L5C21", "echo built", "done"],
			],
		);
		assert.deepEqual(run.logs, [{ at: START, phase: "build", message: "built: built" }]);
		assert.deepEqual(
			run.agents.map((agent) => [agent.key, agent.name, agent.asks, agent.state, agent.persona, agent.sessionFile]),
			[["n-worker-87eba76e", "worker", 1, "idle", "You work.", "sessions/n-worker-87eba76e.jsonl"]],
		);
		assert.equal(run.usage.turns, 0, "an ask that reported no usage costs nothing");
		assert.deepEqual(
			h.journal.entries.map((entry) => [entry.seq, entry.op]),
			[
				[1, "phase"],
				[2, "ask"],
				[3, "phase"],
				[4, "run"],
				[5, "log"],
			],
			"one journal line per result, numbered in the order the sandbox applied them",
		);
		assert.deepEqual(
			h.journal.entries[1]?.outcome,
			{ ok: true, value: { value: answerTo("plan it") } },
			"an ask hands back { value }",
		);
		assert.deepEqual(h.journal.entries[3]?.outcome, { ok: true, value: { exitCode: 0, stdout: "built\n", stderr: "" } });
		assert.deepEqual(h.journal.entries[3]?.meta, { cmd: "echo" });
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.key),
			[
				"phase\u001fL2C1\u001f1",
				h.journal.entries[1]?.key,
				"phase\u001fL4C1\u001f1",
				h.journal.entries[3]?.key,
				"log\u001fL6C1\u001f1",
			],
			"the key of a site is its operation, its site, and how often the site was reached",
		);
		assert.ok((h.persisted ?? 0) >= 2, "the record is persisted on change batches and once at the end");
		assert.equal(h.clock.pending, 0, "nothing is left waiting when the run has settled");
	});

	it("runs a fan-out of asks side by side, and never more at once than the concurrency of the run", async () => {
		const script = [
			'phase("fan");',
			'const a = agent("anna", "You are Anna.");',
			'const b = agent("bruno", "You are Bruno.");',
			'const c = agent("carla", "You are Carla.");',
			'const answers = await Promise.all([a.ask("one"), b.ask("two"), c.ask("three")]);',
			"return answers;",
		].join("\n");
		const wide = await startRun(script);
		wide.runner.onAsk = () => undefined;
		const all = await wide.runner.started(3);
		assert.equal(wide.runner.mostInFlight, 3, "with room for eight, all three go on at once");
		for (const ask of all) ask.say(answerTo(ask.request.instructions));
		assert.deepEqual(await wide.done, { status: "completed", value: [answerTo("one"), answerTo("two"), answerTo("three")] });
		assert.deepEqual(
			wide.run.steps.map((step) => [step.agent, step.label, step.state]),
			[
				["anna", "one", "done"],
				["bruno", "two", "done"],
				["carla", "three", "done"],
			],
		);

		const narrow = await startRun(script, { maxConcurrency: 2 });
		narrow.runner.onAsk = () => undefined;
		const first = await narrow.runner.started(2);
		await until(() => narrow.run.steps.length === 3, "the third ask to be recorded");
		assert.equal(narrow.runner.requests.length, 2, "the third ask waits for a slot");
		assert.deepEqual(
			narrow.run.steps.map((step) => step.state),
			["running", "running", "queued"],
		);
		first[0]?.say("first");
		const third = await narrow.runner.next();
		assert.equal(third.request.instructions, "three");
		assert.equal(narrow.runner.mostInFlight, 2, "the third starts only when a slot is given back");
		third.say("third");
		first[1]?.say("second");
		await narrow.done;
		assert.deepEqual(
			narrow.run.steps.map((step) => step.state),
			["done", "done", "done"],
		);
	});

	it("gives a typed ask its schema, hands the validated value to the script, and reports a ResultValidation the script can catch", async () => {
		const caught = await startRun(
			[
				"interface Review { ok: boolean; note: string }",
				'phase("review");',
				'const r = agent("reviewer", "You review.");',
				'let caught = "nothing";',
				"try {",
				'\tawait r.ask<Review>("review it");',
				"} catch (error) {",
				"\tconst failure = error as { name: string; code?: string };",
				'\tcaught = failure.name + ": " + failure.code;',
				"}",
				'const next = await r.ask<Review>("try again");',
				"return [caught, next.ok, next.note];",
			].join("\n"),
		);
		caught.runner.onAsk = (ask) => {
			if (ask.request.ordinal === 0) ask.fail("ResultValidation", "The reply is not a Review.");
			else ask.json({ ok: false, note: "still broken" });
		};
		assert.deepEqual(await caught.done, {
			status: "completed",
			value: ["ResultValidation: ResultValidation", false, "still broken"],
		});
		const [first, second] = caught.runner.requests;
		assert.deepEqual(
			first?.result,
			{ kind: "json", schema: caught.script.schemas["0"] },
			"the runner validates with the schema the compiler derived",
		);
		assert.deepEqual(second?.result, { kind: "json", schema: caught.script.schemas["0"] });
		assert.equal(
			Object.hasOwn(first ?? {}, "schemaRef"),
			false,
			"the schema travels as a schema, not as the reference of the script",
		);
		assert.deepEqual(
			caught.run.steps.map((step) => [step.state, step.error]),
			[
				["failed", "The reply is not a Review."],
				["done", undefined],
			],
		);
		assert.deepEqual(caught.journal.entries[1]?.outcome, {
			ok: false,
			message: "The reply is not a Review.",
			code: "ResultValidation",
		});
		assert.deepEqual(caught.journal.entries[2]?.outcome, { ok: true, value: { value: { ok: false, note: "still broken" } } });
	});

	it("ends with the error of a coded failure the script does not catch, at the call that failed", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("break it");'].join("\n"),
		);
		h.runner.onAsk = (ask) => ask.fail("AgentFailed", "The subagent gave up after three tool calls.");
		assert.deepEqual(await h.done, {
			status: "errored",
			error: { name: "AgentFailed", message: "The subagent gave up after three tool calls.", location: "L3:C14" },
		});
		assert.equal(h.run.status, "errored");
		assert.deepEqual(h.run.error, {
			name: "AgentFailed",
			message: "The subagent gave up after three tool calls.",
			location: "L3:C14",
		});
		assert.deepEqual(
			h.run.phaseStates.map((state) => state.state),
			["failed"],
		);
	});

	it("delivers a steer to the ask that is on its turn, and queues one for the next ask of an agent", async () => {
		const delivered = await startRun(
			[
				'phase("work");',
				'const w = agent("worker", "You work.");',
				'const other = agent("other", "You wait.");',
				'const job = w.ask("long job");',
				'const gate = await other.ask("release");',
				'const state = await w.steer("hurry");',
				"const done = await job;",
				"return [state, done, gate];",
			].join("\n"),
		);
		delivered.runner.onAsk = () => undefined;
		const [job, release] = await delivered.runner.started(2);
		job?.activity("bash npm test");
		release?.say("released");
		await until(() => delivered.runner.steers.length === 1, "the steer to reach the running child");
		assert.deepEqual(delivered.runner.steers[0], { askId: job?.request.askId, message: "hurry", mode: "steer" });
		job?.say("job done");
		assert.deepEqual(await delivered.done, { status: "completed", value: ["delivered", "job done", "released"] });
		assert.deepEqual(delivered.journal.entries[2], {
			seq: 3,
			now: START,
			op: "steer",
			key: delivered.journal.entries[2]?.key,
			outcome: { ok: true, value: "delivered" },
			meta: undefined,
		});

		const queued = await startRun(
			[
				'phase("work");',
				'const w = agent("worker", "You work.");',
				'const first = await w.steer("hurry");',
				'const done = await w.ask("job");',
				"return [first, done];",
			].join("\n"),
		);
		queued.runner.onAsk = () => undefined;
		const work = await queued.runner.next();
		await until(() => queued.journal.entries.some((entry) => entry.op === "steer"), "the steer to be journaled");
		assert.deepEqual(
			queued.journal.entries.find((entry) => entry.op === "steer")?.outcome,
			{ ok: true, value: "queued" },
			"with no ask running, the message is held",
		);
		assert.equal(queued.runner.steers.length, 0, "the child is not steered before it is on its turn");
		work.activity("read src");
		await until(() => queued.runner.steers.length === 1, "the held message to reach the next ask");
		assert.deepEqual(queued.runner.steers[0], { askId: work.request.askId, message: "hurry", mode: "steer" });
		work.say("job done");
		assert.deepEqual(await queued.done, { status: "completed", value: ["queued", "job done"] });

		const outside = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("job");'].join("\n"),
		);
		outside.runner.onAsk = () => undefined;
		const running = await outside.runner.next();
		running.activity("bash ls");
		assert.equal(await outside.driver.steer("n-worker-87eba76e", "focus", "follow_up"), "delivered");
		assert.equal(
			await outside.driver.steer("n-nobody-00000000", "focus"),
			"missed",
			"an agent the run never heard of cannot be steered",
		);
		running.say("job done");
		await outside.done;
		assert.deepEqual(outside.runner.steers, [{ askId: running.request.askId, message: "focus", mode: "follow_up" }]);
	});

	it("parks a hole until it is filled, then answers every later reach of the site at once", async () => {
		const h = await startRun(
			[
				'phase("decide");',
				'const w = agent("worker", "You work.");',
				'const facts = await w.ask("gather facts");',
				"const plans = [];",
				"for (let i = 0; i < 2; i++) {",
				'\tconst plan = await hole<string>("how", "plan " + i);',
				"\tplans.push(plan);",
				'\tif (i === 0) await w.ask("check");',
				"}",
				'const done = await w.ask("execute");',
				"return [facts, plans, done];",
			].join("\n"),
		);
		h.runner.onAsk = () => undefined;
		const gather = (await h.runner.started(1))[0];
		gather?.say("facts");
		await until(() => h.run.holes[0]?.status === "waiting", "the hole to park");
		const [hole] = h.run.holes;
		assert.ok(hole);
		assert.equal(hole.id, holeIdOf(hole.site));
		assert.deepEqual(
			[hole.name, hole.typeName, hole.prompt, hole.line, hole.column, hole.reaches, hole.askedAt],
			["how", "string", "plan 0", 6, 21, 1, START],
		);
		assert.deepEqual(
			hole.bindings.map((binding) => binding.name),
			["w", "facts", "plans", "i"],
		);
		assert.equal(h.run.status, "running", "the rest of the run is not ended by a hole");
		assert.equal(
			await h.driver.fillHole("hole#00000000", await fillOf(h, 'return "plan";')),
			false,
			"a hole the script does not have is not filled",
		);
		const fill = await fillOf(h, 'return "plan " + plans.length;');
		// The two waiters stand before the fill: once the hole is answered the script goes on by itself, and
		// an ask that starts before its waiter stands is not kept for it.
		const checked = h.runner.next();
		const executed = h.runner.next();
		assert.equal(await h.driver.fillHole(hole.id, fill), true);
		const [written, stored, effective, draft] = await Promise.all([
			readFile(join(h.dir, "fills", `${hole.id}.ts`), "utf8"),
			readFile(join(h.dir, "fills", `${hole.id}.json`), "utf8"),
			readFile(h.run.effectivePath, "utf8"),
			readFile(h.run.scriptPath, "utf8"),
		]);
		assert.equal(written, fill.fillText);
		assert.deepEqual(JSON.parse(stored), { bodyJs: fill.bodyJs, schemas: fill.schemas, commands: [] });
		assert.equal(effective, fill.effectiveText);
		assert.equal(draft, fill.effectiveText, "a draft is rewritten, so the main agent reads the script that is running");
		assert.deepEqual([hole.status, hole.fillPath, hole.filledAt], ["filled", `fills/${hole.id}.ts`, START]);

		const check = await checked;
		assert.equal(check.request.instructions, "check", "the branch of the hole goes on with the fill");
		check.say("checked");
		const execute = await executed;
		assert.equal(execute.request.instructions, "execute", "the second reach is answered at once, with the same body");
		assert.deepEqual([hole.status, hole.reaches], ["filled", 2]);
		execute.say("executed");
		assert.deepEqual(await h.done, { status: "completed", value: ["facts", ["plan 0", "plan 1"], "executed"] });
		const answers = h.journal.entries.filter((entry) => entry.op === "hole");
		assert.deepEqual(
			answers.map((entry) => [entry.key, entry.outcome]),
			[
				[`hole\u001f${hole.site}\u001f1`, { ok: true, value: { body: fill.bodyJs, schemas: fill.schemas, commands: [] } }],
				[`hole\u001f${hole.site}\u001f2`, { ok: true, value: { body: fill.bodyJs, schemas: fill.schemas, commands: [] } }],
			],
			"each reach is journaled, so a resume replays the fill",
		);
	});

	it("passes a question of a subagent to the main agent and its answer back", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("decide");'].join("\n"),
		);
		const asked = h.runner.next();
		h.runner.onAsk = (ask) => {
			ask.question("Cache or no cache?", "The build takes a minute either way.");
			ask.note("I will leave the docs for now.");
		};
		const ask = await asked;
		const question = h.run.questions[0];
		assert.deepEqual(question, {
			id: `q-${ask.request.askId}-1`,
			askId: ask.request.askId,
			agent: "worker",
			question: "Cache or no cache?",
			evidence: "The build takes a minute either way.",
			askedAt: START,
		});
		assert.equal(h.run.steps[0]?.state, "waiting-answer");
		assert.deepEqual(
			h.run.logs,
			[{ at: START, phase: "work", message: "Agent note (worker): I will leave the docs for now." }],
			"a note reaches the log",
		);
		assert.equal(await h.driver.answer("q-unknown", "Whatever."), false);
		assert.equal(await h.driver.answer(question?.id ?? "", "Use the cache."), true);
		assert.deepEqual(h.runner.answers, [{ askId: ask.request.askId, questionId: question?.id, message: "Use the cache." }]);
		assert.deepEqual([question?.answer, question?.answeredAt], ["Use the cache.", START]);
		assert.equal(h.run.steps[0]?.state, "running");
		assert.equal(await h.driver.answer(question?.id ?? "", "Twice."), false, "a question is answered once");
		ask.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: "done" });
	});

	it("keeps what the script reports and publishes, and ends the run over a cap", async () => {
		const h = await startRun(
			[
				'phase("report");',
				'const w = agent("worker", "You work.");',
				'await w.ask("work");',
				'artifact.chart("chart", { x: { field: "x" }, y: { field: "y" } });',
				'report({ x: 1, y: 2 }, "chart");',
				'report("a plain item");',
				'const doc = await artifact.markdown("summary", "# Summary", { title: "The summary", primary: true });',
				"return doc;",
			].join("\n"),
		);
		assert.deepEqual(await h.done, { status: "completed", value: { id: "summary", version: 1 } });
		assert.deepEqual(
			h.run.reports.map((report) => [report.at, report.phase, report.tag, report.item]),
			[
				[START, "report", "chart", { x: 1, y: 2 }],
				[START, "report", undefined, "a plain item"],
			],
		);
		assert.deepEqual(h.run.artifacts, [
			{
				id: "chart",
				kind: "chart",
				title: "chart",
				version: 1,
				primary: false,
				spec: { x: { field: "x" }, y: { field: "y" } },
				items: [{ x: 1, y: 2 }],
			},
			{
				id: "summary",
				kind: "markdown",
				title: "The summary",
				version: 1,
				path: "artifacts/summary/v1.md",
				primary: true,
				items: [],
			},
		]);
		assert.equal(await readFile(join(h.dir, "artifacts", "summary", "v1.md"), "utf8"), "# Summary");

		const over = await startRun(
			[
				'phase("report");',
				'const w = agent("worker", "You work.");',
				'await w.ask("work");',
				'report("x".repeat(1024 * 1024 + 1));',
				"return 1;",
			].join("\n"),
		);
		assert.deepEqual(await over.done, {
			status: "errored",
			error: { name: "ReportLimit", message: "A reported item is 1048579 bytes; the most one item may hold is 1048576." },
		});
	});

	it("fails an ask whose report file is missing, and one whose directory is not there", async () => {
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("writer", { system: "You write.", outputPath: "report.md" });',
				'const elsewhere = agent("lost", { system: "You are lost.", cwd: "nowhere" });',
				"const codes = [];",
				"try {",
				'\tawait w.ask("write the report");',
				"} catch (error) {",
				"\tcodes.push((error as { code?: string }).code);",
				"}",
				"try {",
				'\tawait elsewhere.ask("find yourself");',
				"} catch (error) {",
				"\tcodes.push((error as { code?: string }).code);",
				"}",
				"return codes;",
			].join("\n"),
		);
		assert.deepEqual(await h.done, { status: "completed", value: ["OutputMissing", "WorldError"] });
		assert.deepEqual(h.runner.asked, ["write the report"], "an agent whose directory is missing is never started");
		assert.deepEqual(
			h.run.steps.map((step) => [step.state, step.error]),
			[
				["failed", 'The subagent finished without writing "report.md", the file it was asked to write.'],
				["failed", `The directory of the subagent does not exist: ${join(h.cwd, "nowhere")}`],
			],
		);
	});
});

describe("the phase of the run after a function that held a marker of its own", () => {
	/** Phase a, a function that marks b and asks, and what follows the call, which the plan puts in a. */
	const head = [
		'phase("a");',
		'const w = agent("worker", "You work.");',
		"async function inner(): Promise<string> {",
		'\tphase("b");',
		'\treturn await w.ask("in b");',
		"}",
		"const first = await inner();",
	];

	/** The phases of the run by name, state, and how often each was entered. */
	const phases = (h: Harness) => h.run.phaseStates.map((state) => [h.run.phases[state.index]?.name, state.state, state.entered]);

	it("is a again while the ask after the call goes on: the marker of the function alone left the run in b", async () => {
		const h = await startRun(
			[...head, 'const second = await w.ask("back in a");', 'log("still in a");', "return [first, second];"].join("\n"),
		);
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions === "in b") ask.say("b done");
		};
		const later = (await h.runner.started(2))[1];
		assert.ok(later);
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.phase, step.state]),
			[
				["in b", "b", "done"],
				["back in a", "a", "running"],
			],
		);
		assert.deepEqual(
			phases(h),
			[
				["a", "active", 1],
				["b", "done", 1],
			],
			"the phase around the function is where the run is again, still the one phase entered once",
		);
		later.say("a done");
		assert.deepEqual(await h.done, { status: "completed", value: ["b done", "a done"] });
		assert.deepEqual(
			phases(h).map(([name, state]) => [name, state]),
			[
				["a", "done"],
				["b", "done"],
			],
		);
	});

	it("is the phase named as failed when the ask after the call fails the run, and the phase of the function stays done", async () => {
		const h = await startRun([...head, 'return await w.ask("back in a");'].join("\n"));
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions === "in b") ask.say("b done");
			else ask.fail("AgentFailed", "The subagent gave up.");
		};
		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AgentFailed");
		assert.deepEqual(
			phases(h).map(([name, state]) => [name, state]),
			[
				["a", "failed"],
				["b", "done"],
			],
			"the run stood in a when it failed, and b had ended with its ask",
		);
	});

	it("is where the run stood when the script throws after the call, which a log line alone tells the host", async () => {
		// No step fails here: the run is in a when the script throws, and only the log line after the call says so.
		const h = await startRun(
			[
				...head.slice(0, 2),
				'await world.run("true");',
				...head.slice(2),
				'log("still in a");',
				'JSON.parse("{");',
				"return first;",
			].join("\n"),
		);
		const outcome = await h.done;
		assert.equal(outcome.error?.name, "SyntaxError");
		assert.deepEqual(
			phases(h).map(([name, state]) => [name, state]),
			[
				["a", "failed"],
				["b", "done"],
			],
		);
	});
});

describe("the tool calls of an ask", () => {
	it("are counted for the attempt, from what the subagent reports while it goes on and from its outcome", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("busy");'].join("\n"),
		);
		let busy: FakeAsk | undefined;
		h.runner.onAsk = (ask) => {
			busy = ask;
		};
		await h.runner.started(1);
		assert.ok(busy);
		assert.equal(h.run.steps[0]?.toolCalls, undefined, "nothing is counted before the subagent reports");
		busy.usage({ toolCalls: 3 });
		assert.equal(h.run.steps[0]?.toolCalls, 3);
		busy.usage({ toolCalls: 5, turns: 1 });
		assert.equal(h.run.steps[0]?.toolCalls, 5, "what is reported is the count so far");
		busy.say("done", NO_USAGE, 7);
		assert.deepEqual(await h.done, { status: "completed", value: "done" });
		assert.equal(h.run.steps[0]?.toolCalls, 7, "the outcome has the final count");
		assert.equal(h.journal.entries.find((entry) => entry.op === "ask")?.meta?.toolCalls, 7, "which the journal keeps");
	});
});

describe("the read ops of the world", () => {
	/** Runs `git` in a directory and returns what it printed, trimmed. */
	const git = promisify(execFile);

	/** Makes a repository with two committed files and one untracked file, in a directory of its own. */
	async function repository(): Promise<string> {
		const repo = await mkdtemp(join(tmpdir(), "subflow-driver-world-"));
		const run = async (...args: string[]) => void (await git("git", args, { cwd: repo }));
		await run("init", "-q");
		await run("config", "user.email", "test@example.com");
		await run("config", "user.name", "A Test");
		await mkdir(join(repo, "notes"));
		await writeFile(join(repo, "notes", "idea.txt"), "the needle is in the haystack\n");
		await writeFile(join(repo, "readme.txt"), "nothing to find here\n");
		await run("add", "-A");
		await run("commit", "-qm", "base");
		await writeFile(join(repo, "scratch.txt"), "a needle left untracked\n");
		return repo;
	}

	it("dispatches the calls of files and git to the workspace, and journals one entry per op", async () => {
		const repo = await repository();
		const h = await startRun(
			[
				'phase("read");',
				'const w = agent("worker", "You work.");',
				'const seen = await w.ask("look around");',
				'const listed = await files.glob("**/*.txt");',
				'const text = await files.read("notes/idea.txt");',
				'const hits = await files.grep("needle", "**/*.txt");',
				"const state = await git.status();",
				"const history = await git.log(5);",
				"const changed = await git.changedFiles();",
				"const patch = await git.diff();",
				"return [seen, listed, text, hits, state, history, changed, patch];",
			].join("\n"),
			{ cwd: repo },
		);
		const outcome = await h.done;
		assert.equal(outcome.status, "completed");
		const [seen, listed, text, hits, state, history, changed, patch] = (outcome.value ?? []) as [
			string,
			string[],
			string,
			Array<{ path: string; line: number; text: string }>,
			{ clean: boolean; staged: string[]; unstaged: string[]; untracked: string[] },
			Array<{ hash: string; subject: string; author: string }>,
			string[],
			string,
		];
		assert.equal(seen, "done: look around");
		assert.deepEqual(listed, ["notes/idea.txt", "readme.txt", "scratch.txt"], "the walk lists the untracked file too, sorted");
		assert.equal(text, "the needle is in the haystack\n");
		assert.deepEqual(hits, [
			{ path: "notes/idea.txt", line: 1, text: "the needle is in the haystack" },
			{ path: "scratch.txt", line: 1, text: "a needle left untracked" },
		]);
		assert.deepEqual([state.staged, state.unstaged, state.untracked], [[], [], ["scratch.txt"]]);
		assert.equal(state.clean, false);
		assert.equal(history.length, 1);
		assert.equal(history[0]?.subject, "base");
		assert.equal(history[0]?.author, "A Test");
		assert.match(history[0]?.hash ?? "", /^[0-9a-f]{40}$/);
		assert.deepEqual(changed, ["scratch.txt"], "without a base, the untracked file changed");
		assert.equal(patch, "", "nothing differs from HEAD");
		assert.deepEqual(
			h.run.steps.map((step) => [step.kind, step.state]),
			[
				["ask", "done"],
				["glob", "done"],
				["read", "done"],
				["grep", "done"],
				["status", "done"],
				["log", "done"],
				["changedFiles", "done"],
				["diff", "done"],
			],
			"each op is a step of its own, and every one is done",
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase", "ask", "glob", "read", "grep", "git", "git", "git", "git"],
			"one journal line per dispatched op, the four calls of git under the git op",
		);
	});

	it("hands a failure of an op to the script as an error with a code, and the run goes on", async () => {
		const repo = await repository();
		const h = await startRun(
			[
				'phase("read");',
				'const w = agent("worker", "You work.");',
				'const answer = await w.ask("look");',
				'let caught = "none";',
				"try {",
				'\tawait files.read("missing.txt");',
				"} catch (error) {",
				'\tcaught = (error as { code?: string }).code ?? "none";',
				"}",
				"return [caught, answer];",
			].join("\n"),
			{ cwd: repo },
		);
		assert.deepEqual(
			await h.done,
			{ status: "completed", value: ["ReadError", "done: look"] },
			"the failure is the script's to catch, and no driver crash",
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.kind, step.state, step.error]),
			[
				["ask", "done", undefined],
				["read", "failed", '"missing.txt" does not exist'],
			],
			"the op that failed carries its error on the step it belongs to",
		);
		assert.deepEqual(h.journal.entries[2]?.outcome, {
			ok: false,
			message: '"missing.txt" does not exist',
			code: "ReadError",
		});
	});
});

describe("a command of the script", () => {
	/** A plan that names `true` alone, as one built from a script without the other command would. */
	const namesTrueAlone = (script: CompiledScript): CompiledScript => ({ ...script, commands: ["true"] });

	it("runs the commands the compiled plan names, and refuses any other with CommandNotAllowed, which the script can catch", async () => {
		const h = await startRun(
			[
				'phase("build");',
				"const codes = [];",
				'await world.run("true");',
				"try {",
				'\tawait world.run("touch", ["ran.txt"]);',
				"} catch (error) {",
				'\tcodes.push((error as { code?: string }).code ?? "none");',
				"}",
				"return codes;",
			].join("\n"),
			{ plan: namesTrueAlone },
		);
		assert.deepEqual(await h.done, { status: "completed", value: ["CommandNotAllowed"] });
		await assert.rejects(readFile(join(h.cwd, "ran.txt")), "the command the plan does not name never ran");
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.state]),
			[
				["true", "done"],
				["touch ran.txt", "failed"],
			],
		);
		assert.equal(
			h.run.steps[1]?.error,
			'The command "touch" is not one the script names, so the run does not start it: a run starts only the commands ' +
				'its world.run calls name by a literal (here: "true").',
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => [entry.op, entry.outcome.ok ? null : entry.outcome.code]),
			[
				["phase", null],
				["run", null],
				["run", "CommandNotAllowed"],
			],
			"the refusal is a result the script was given",
		);
	});

	it("names the commands of a hole fill with those of the script, once the fill is compiled", async () => {
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("worker", "You work.");',
				'await w.ask("warm up");',
				'const code = await hole<number>("count", "run a command and report its exit code");',
				"return code;",
			].join("\n"),
		);
		h.runner.onAsk = (ask) => ask.say("warm");
		await until(() => h.run.holes[0]?.status === "waiting", "the hole to park");
		const filled = await h.driver.fillHole(
			h.run.holes[0]?.id ?? "",
			await fillOf(h, 'const out = await world.run("true");\nreturn out.exitCode;'),
		);
		assert.equal(filled, true);
		assert.deepEqual(
			await h.done,
			{ status: "completed", value: 0 },
			"the command of the fill runs: the fill named it by a literal too",
		);
	});

	/** A script whose hole is filled with a body that runs a command, asks the agent around the hole, and runs the command again. */
	const withHole = [
		'phase("work");',
		'const w = agent("worker", "You work.");',
		'await w.ask("first");',
		'const code = await hole<number>("count", "run a command, ask, run it again, and report");',
		"return code;",
	].join("\n");

	const fillBody = [
		'const first = await world.run("true");',
		'await w.ask("from the fill");',
		'const second = await world.run("true");',
		"return first.exitCode + second.exitCode;",
	].join("\n");

	/** Starts the script, fills the hole, and stops the run while the ask of the fill goes on. */
	async function filledAndStopped(): Promise<Harness> {
		const h = await startRun(withHole);
		h.runner.onAsk = (ask) => ask.say("done");
		await h.runner.started(1);
		await until(() => h.run.holes[0]?.status === "waiting", "the hole to park");
		// The ask of the fill hangs, so that the run can be stopped in the middle of the fill.
		h.runner.onAsk = () => undefined;
		assert.equal(await h.driver.fillHole(h.run.holes[0]?.id ?? "", await fillOf(h, fillBody)), true);
		await h.runner.started(2);
		await until(() => h.journal.entries.some((entry) => entry.op === "run"), "the command of the fill to be journaled");
		await h.driver.stop("user");
		assert.equal((await h.done).status, "stopped");
		return h;
	}

	it("knows the commands of a fill again on a resume, from what the journal recorded of it", async () => {
		const first = await filledAndStopped();
		const second = await startRun(withHole, { run: first.run, replay: true });
		second.runner.onAsk = (ask) => ask.say(`again: ${ask.request.instructions}`);
		assert.deepEqual(await second.done, { status: "completed", value: 0 });
		assert.deepEqual(second.runner.asked, ["from the fill"], "the first ask and the first command are answered from the journal");
		assert.deepEqual(
			second.journal.entries.slice(first.journal.entries.length).map((entry) => [entry.op, entry.outcome.ok]),
			[
				["ask", true],
				["run", true],
			],
			"the second command of the fill runs after the replay: the fill named it, and the resume knows",
		);
	});

	it("knows the commands of a fill from the file of the fill when the journal lost the lines of the fill", async () => {
		const first = await filledAndStopped();
		// The journal loses the line of the hole and that of its command, as a stop can race them.
		const kept = first.journal.entries.filter((entry) => entry.op !== "hole" && entry.op !== "run");
		await writeFile(
			first.journal.path,
			`${kept.map((entry, at) => JSON.stringify({ ...entry, seq: at + 1 })).join("\n")}\n`,
			"utf8",
		);
		const second = await startRun(withHole, { run: first.run, replay: true });
		second.runner.onAsk = (ask) => ask.say(`again: ${ask.request.instructions}`);
		assert.deepEqual(
			await second.done,
			{ status: "completed", value: 0 },
			"both commands of the fill run live, and neither is refused",
		);
		assert.deepEqual(second.runner.asked, ["from the fill"]);
	});
});

describe("the phase a request carries is the one the plan gives its call site", () => {
	/** The label and the phase of every step of the run, in the order their requests arrived. */
	const steps = (h: Harness): (string | undefined)[][] => h.run.steps.map((step) => [step.label, step.phase]);

	/**
	 * Says that the plan and the run agree. The plan counts the call sites a phase owns, so in a run
	 * where every site ran, as many distinct sites must have carried the phase as the plan counts, and
	 * no step may carry a phase the plan does not name.
	 */
	function agreesWithThePlan(h: Harness, plan: CompiledScript["phases"] = h.script.phases): void {
		const sites = (kind: string, name: string): number =>
			new Set(h.run.steps.filter((step) => step.kind === kind && step.phase === name).map((step) => step.site)).size;
		assert.deepEqual(
			plan.map((phase) => [phase.name, sites("ask", phase.name), sites("run", phase.name)]),
			plan.map((phase) => [phase.name, phase.asks, phase.commands]),
			"each phase owns as many call sites as the plan counts for it",
		);
		assert.deepEqual(
			h.run.steps.filter((step) => !plan.some((phase) => phase.name === step.phase)).map((step) => [step.label, step.phase]),
			[],
			"a step carries a phase the plan does not name",
		);
	}

	const answers = (h: Harness): void => {
		h.runner.onAsk = (ask) => ask.say(`done: ${ask.request.instructions}`);
	};

	it("stays with the branch that made it when a block that marked b suspends and the top level marks c: b, c, b, c", async () => {
		const h = await startRun(
			[
				'phase("a");',
				'const b = agent("b", "You work.");',
				'const c = agent("c", "You work.");',
				'await b.ask("in a");',
				"const later = future(async () => {",
				'\tphase("b");',
				'\tawait b.ask("in b");',
				'\tawait b.ask("in b again");',
				"});",
				'phase("c");',
				'await c.ask("in c");',
				'await c.ask("in c again");',
				"await later;",
				"return 1;",
			].join("\n"),
		);
		// Only the first ask is answered at once: b and c stay suspended until the test lets each go on.
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions === "in a") ask.say("done");
		};
		const [, inB, inC] = await h.runner.started(3);
		assert.ok(inB && inC, "the block and the top level each have an ask going on");
		inB.say("done");
		const inBAgain = await h.runner.next();
		inC.say("done");
		const inCAgain = await h.runner.next();

		assert.deepEqual(
			steps(h),
			[
				["in a", "a"],
				["in b", "b"],
				["in c", "c"],
				["in b again", "b"],
				["in c again", "c"],
			],
			"the block went on in b and the top level in c, each after the other had asked",
		);
		agreesWithThePlan(h);
		inBAgain.say("done");
		inCAgain.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: 1 });
		assert.deepEqual(
			h.run.phaseStates.map((state) => [h.run.phases[state.index]?.name, state.state, state.entered]),
			[
				["a", "done", 1],
				["b", "done", 1],
				["c", "done", 1],
			],
			"each marker was entered once",
		);
	});

	it("is the phase around the function again once a function with a marker of its own was awaited to the end", async () => {
		const h = await startRun(
			[
				'phase("a");',
				'const w = agent("w", "You work.");',
				"async function inner(): Promise<string> {",
				'\tphase("b");',
				'\treturn await w.ask("in b");',
				"}",
				"const first = await inner();",
				'const second = await w.ask("back in a");',
				"return [first, second];",
			].join("\n"),
		);
		answers(h);
		assert.deepEqual(await h.done, { status: "completed", value: ["done: in b", "done: back in a"] });
		assert.deepEqual(steps(h), [
			["in b", "b"],
			["back in a", "a"],
		]);
		agreesWithThePlan(h);
	});

	it("is the phase of the caller for a call site inside a function, a class method, or an object-literal method", async () => {
		const h = await startRun(
			[
				'const w = agent("w", "You work.");',
				"async function helper(text: string): Promise<string> {",
				"\treturn await w.ask(text);",
				"}",
				"class Worker {",
				"\tasync run(text: string): Promise<string> {",
				"\t\treturn helper(text);",
				"\t}",
				"}",
				"const helpers = {",
				"\tasync run(text: string): Promise<string> {",
				"\t\treturn helper(text);",
				"\t}",
				"};",
				'phase("one");',
				'await helper("from one");',
				'await new Worker().run("from one through the class");',
				'await helpers.run("from one through the object");',
				'phase("two");',
				'await helper("from two");',
				'await new Worker().run("from two through the class");',
				'await helpers.run("from two through the object");',
				"return 1;",
			].join("\n"),
		);
		answers(h);
		assert.deepEqual(await h.done, { status: "completed", value: 1 });
		assert.deepEqual(steps(h), [
			["from one", "one"],
			["from one through the class", "one"],
			["from one through the object", "one"],
			["from two", "two"],
			["from two through the class", "two"],
			["from two through the object", "two"],
		]);
		assert.deepEqual(
			h.script.phases.map((phase) => [phase.name, phase.asks]),
			[
				["one", 1],
				["two", 1],
			],
			"the plan owns the one call site of the helper to each phase that reaches it, through the class and the object",
		);
		agreesWithThePlan(h);
	});

	it("is the phase around the hole again after a fill that marks a phase of its own", async () => {
		const h = await startRun(
			[
				'phase("plan");',
				'const w = agent("w", "You work.");',
				'const facts = await w.ask("gather facts");',
				'const picked = await hole<string>("pick", "Pick for " + facts);',
				'await w.ask("after the fill");',
				"return picked;",
			].join("\n"),
		);
		answers(h);
		await until(() => h.run.holes[0]?.status === "waiting", "the hole to park");
		const fill = await fillOf(h, ['phase("inside");', 'return "picked " + await w.ask("inside the fill");'].join("\n"));
		assert.deepEqual(
			fill.script.phases.map((phase) => [phase.name, phase.asks]),
			[
				["plan", 2],
				["inside", 1],
			],
			"the effective plan puts the ask of the fill in the phase it marks and the rest in plan",
		);
		assert.equal(await h.driver.fillHole(h.run.holes[0]?.id ?? "", fill), true);

		assert.deepEqual(await h.done, { status: "completed", value: "picked done: inside the fill" });
		assert.deepEqual(
			steps(h),
			[
				["gather facts", "plan"],
				["inside the fill", "inside"],
				["after the fill", "plan"],
			],
			"the marker of the fill covers the fill and nothing after it",
		);
		assert.deepEqual(
			h.run.phases.map((phase) => [phase.name, phase.asks]),
			[
				["plan", 2],
				["inside", 1],
			],
			"the phases of the fill were merged into the run as the effective plan has them",
		);
		agreesWithThePlan(h, fill.script.phases);
	});

	it("keeps a for await loop over a channel that a future feeds running, with each side in its own phase", async () => {
		const h = await startRun(
			[
				'const w = agent("w", "You work.");',
				'phase("produce");',
				'const ch = channel<string>("pieces");',
				"const produced = future(async () => {",
				'\tfor (const source of ["one", "two"]) ch.send(await w.ask("translate " + source));',
				"\tch.close();",
				"});",
				'phase("consume");',
				"const got: string[] = [];",
				'for await (const piece of ch) got.push(await w.ask("check " + piece));',
				"await produced;",
				"return got;",
			].join("\n"),
		);
		answers(h);
		assert.deepEqual(await h.done, {
			status: "completed",
			value: ["done: check done: translate one", "done: check done: translate two"],
		});
		assert.deepEqual(
			steps(h).filter(([label]) => label?.startsWith("translate")),
			[
				["translate one", "produce"],
				["translate two", "produce"],
			],
		);
		assert.deepEqual(
			steps(h).filter(([label]) => label?.startsWith("check")),
			[
				["check done: translate one", "consume"],
				["check done: translate two", "consume"],
			],
			"the loop took every piece in the order the future sent them, and ended when the channel closed",
		);
		agreesWithThePlan(h);
	});

	it("keeps the top level in its phase while a future that marks another phase waits on a channel the top level feeds", async () => {
		const h = await startRun(
			[
				'phase("produce");',
				'const w = agent("w", "You work.");',
				'const ch = channel<string>("pieces");',
				"const consumed: string[] = [];",
				"const consumer = future(async () => {",
				'\tphase("consume");',
				'\tfor await (const piece of ch) consumed.push(await w.ask("check " + piece));',
				"});",
				'\tconst one = await w.ask("make one");',
				"\tch.send(one);",
				'\tconst two = await w.ask("make two");',
				"\tch.send(two);",
				"\tch.close();",
				"\tawait consumer;",
				"\treturn consumed;",
			].join("\n"),
		);
		answers(h);
		assert.deepEqual(await h.done, {
			status: "completed",
			value: ["done: check done: make one", "done: check done: make two"],
		});
		assert.deepEqual(
			steps(h)
				.filter(([label]) => label?.startsWith("make"))
				.concat(steps(h).filter(([label]) => label?.startsWith("check"))),
			[
				["make one", "produce"],
				["make two", "produce"],
				["check done: make one", "consume"],
				["check done: make two", "consume"],
			],
			"the loop of the future waited in consume while the top level went on in produce",
		);
		agreesWithThePlan(h);
	});

	it("lets a fill hand a helper of the script the phase the fill marks, which the script never calls it from", async () => {
		const h = await startRun(
			[
				'phase("plan");',
				'const w = agent("w", "You work.");',
				"async function weigh(text: string): Promise<string> {",
				`\treturn \`weighed \${await w.ask(text)}\`;`,
				"}",
				'const plan = await weigh("the plan");',
				'const picked = await hole<string>("pick", "Pick for " + plan);',
				'const after = await weigh("the pick");',
				"return [plan, picked, after];",
			].join("\n"),
		);
		answers(h);
		await until(() => h.run.holes[0]?.status === "waiting", "the hole to park");
		const fill = await fillOf(h, ['phase("inside");', `return \`picked \${await weigh("inside the fill")}\`;`].join("\n"));
		assert.deepEqual(
			fill.script.phases.map((phase) => [phase.name, phase.asks]),
			[
				["plan", 1],
				["inside", 1],
			],
			"the one call site of the helper belongs to the range the script calls it from and to the range of the fill",
		);
		assert.equal(await h.driver.fillHole(h.run.holes[0]?.id ?? "", fill), true);

		assert.deepEqual(await h.done, {
			status: "completed",
			value: ["weighed done: the plan", "picked weighed done: inside the fill", "weighed done: the pick"],
		});
		assert.deepEqual(
			steps(h),
			[
				["the plan", "plan"],
				["inside the fill", "inside"],
				["the pick", "plan"],
			],
			"the helper the run started with asks in the phase of the fill that called it, and in plan again after the hole",
		);
		agreesWithThePlan(h, fill.script.phases);
	});

	it("is the phase of the caller for a function with a rest parameter and for an arrow function of one expression", async () => {
		const h = await startRun(
			[
				'const w = agent("w", "You work.");',
				"async function collect(...texts: string[]): Promise<string[]> {",
				"\tconst out: string[] = [];",
				"\tfor (const text of texts) out.push(await w.ask(text));",
				"\treturn out;",
				"}",
				`const tasks = { ask: async (text: string) => \`by arrow \${await w.ask(text)}\` };`,
				'phase("one");',
				'await collect("from one");',
				'await tasks.ask("from one, by arrow");',
				'phase("two");',
				'await collect("from two", "and again");',
				'await tasks.ask("from two, by arrow");',
				"return 1;",
			].join("\n"),
		);
		answers(h);
		assert.deepEqual(await h.done, { status: "completed", value: 1 });
		assert.deepEqual(steps(h), [
			["from one", "one"],
			["from one, by arrow", "one"],
			["from two", "two"],
			["and again", "two"],
			["from two, by arrow", "two"],
		]);
		agreesWithThePlan(h);
	});

	it("is the phase before the declaration of a helper that an array method calls, which hands it no phase", async () => {
		const h = await startRun(
			[
				'const w = agent("w", "You work.");',
				'phase("check");',
				'const found = await w.ask<string[]>("find");',
				"const checked = await Promise.all(found.map(check));",
				"async function check(file: string): Promise<string> {",
				`\treturn \`checked \${await w.ask(file)}\`;`,
				"}",
				"return checked.join();",
			].join("\n"),
		);
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions === "find") ask.json(["a", "b"]);
			else ask.say(`done: ${ask.request.instructions}`);
		};
		assert.deepEqual(await h.done, { status: "completed", value: "checked done: a,checked done: b" });
		assert.deepEqual(steps(h), [
			["find", "check"],
			["a", "check"],
			["b", "check"],
		]);
		agreesWithThePlan(h);
	});
});

/** Compiles the body of a fill for the one hole of the script of a run. */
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
