import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { compileHoleFill } from "../compiler/index.ts";
import type { HoleFill } from "../runtime/driver.ts";
import { buildCacheIndex, type Outcome } from "../runtime/journal.ts";
import { agentKey } from "../runtime/keys.ts";
import { type Harness, NO_USAGE, START, startRun, stopEverything, until } from "./fixtures/driver-harness.ts";

after(stopEverything);

/** The key of the one agent the scripts below use. */
const WORKER = agentKey({ name: "worker" });

/** What a run that asks the same five things reads back, by instruction. */
const answers: Record<string, string> = {
	pure: "pure answer",
	reader: "read answer",
	writer: "wrote answer",
	later: "later answer",
};

describe("provider errors", () => {
	it("stops the run on a deterministic provider error, with an error that names the fix and nothing journaled for the ask", async () => {
		const script = ['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("go");'].join("\n");
		const cases: Array<[string, RegExp]> = [
			["HTTP 401 Unauthorized: invalid API key", /Sign in to the provider again or set a valid API key/],
			["404 model not found: nope/model", /Name a model the provider offers/],
			["You exceeded your current quota", /The plan cannot pay for more requests/],
		];
		for (const [message, fix] of cases) {
			const h = await startRun(script);
			h.runner.onAsk = (ask) => {
				ask.usage({ input: 120, output: 30, cost: 0.004, turns: 1 });
				ask.fail("ProviderError", message);
			};
			const outcome = await h.done;
			assert.equal(outcome.status, "stopped");
			assert.equal(outcome.stopReason, "provider");
			assert.equal(outcome.error?.name, "ProviderError");
			assert.match(outcome.error?.message ?? "", fix);
			assert.ok(outcome.error?.message.startsWith(message), "the error repeats what the provider said");
			assert.deepEqual([h.run.status, h.run.stopReason, h.run.error], ["stopped", "provider", outcome.error]);
			assert.deepEqual(
				h.journal.entries.map((entry) => entry.op),
				["phase"],
				"a failed ask is not a result the script was given",
			);
			assert.deepEqual(
				h.run.steps.map((step) => [step.state, step.usage?.cost]),
				[["cancelled", 0.004]],
				"what the attempt reported is kept",
			);
			assert.equal(h.run.usage.cost, 0.004);
		}
	});

	it("starts an ask again on the same session after a transient provider error, once a back-off that halves the slots of the session has passed", async () => {
		const h = await startRun(
			[
				'phase("work");',
				'const a = agent("anna", "You are Anna.");',
				'const b = agent("bruno", "You are Bruno.");',
				'const both = await Promise.all([a.ask("flaky"), b.ask("steady")]);',
				"return both;",
			].join("\n"),
		);
		let flakyAttempts = 0;
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions !== "flaky") return;
			flakyAttempts++;
			if (flakyAttempts === 1) ask.fail("Transient", "HTTP 429 Too Many Requests: rate limit exceeded");
			else ask.say("recovered");
		};
		const [flaky, steady] = await h.runner.started(2);
		await until(() => h.run.steps[0]?.state === "waiting-provider", "the step to wait on the provider");
		assert.equal(h.session.slots.limit(), 2, "the slots of the session are halved, never below one");
		assert.equal(h.session.slots.inUse(), 1, "the ask that waits to retry holds no slot; the one that goes on keeps its");
		await h.clock.advance(999);
		assert.equal(
			h.runner.requests.length,
			2,
			"the ask starts again only after the back-off: two seconds at the first attempt, with the least jitter",
		);
		const again = h.runner.next();
		await h.clock.advance(1);
		const retried = await again;
		assert.deepEqual(
			[retried.request.askId, retried.request.agentKey, retried.request.sessionDir, retried.request.instructions],
			[flaky?.request.askId, flaky?.request.agentKey, flaky?.request.sessionDir, "flaky"],
			"the same ask, on the same subagent session",
		);
		assert.equal(h.run.spawns, 3, "the retry is another attempt, which counts against the spawn caps like the first");
		await h.clock.advance(59_000);
		assert.equal(h.session.slots.limit(), 2, "the slots stay halved for the minute");
		await h.clock.advance(1_000);
		steady?.say("fine");
		assert.deepEqual(await h.done, { status: "completed", value: ["recovered", "fine"] });
		assert.equal(h.session.slots.limit(), 5, "once the minute is over the slots of the session return");
		assert.deepEqual(
			h.run.steps.map((step) => [step.state, step.startedAt, step.endedAt]),
			[
				["done", START, START + 1_000],
				["done", START, START + 61_000],
			],
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => [entry.op, entry.outcome.ok ? entry.outcome.value : entry.outcome.code]),
			[
				["phase", null],
				["ask", { value: "recovered" }],
				["ask", { value: "fine" }],
			],
			"the attempt that failed leaves no journal line",
		);
	});
});

describe("a resume", () => {
	/** A script whose last two asks are held, so that a stop cancels them. */
	const lines = [
		'phase("work");',
		'const a = agent("anna", "You are Anna.");',
		'const b = agent("bruno", "You are Bruno.");',
		'const first = await a.ask("first");',
		'const rest = await Promise.all([a.ask("second"), b.ask("third")]);',
		"return [first, ...rest];",
	];
	const script = lines.join("\n");

	/** Starts the script and stops it once two asks are going on. */
	async function stoppedMidway(): Promise<Harness> {
		const h = await startRun(script);
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions === "first") ask.say("done: first");
		};
		const [, second, third] = await h.runner.started(3);
		second?.activity("bash npm test");
		third?.activity("read src");
		await h.driver.stop("user");
		assert.deepEqual(await h.done, { status: "stopped", stopReason: "user" });
		return h;
	}

	it("stops with nothing journaled for the calls a stop cancelled, which keeps them for a resume", async () => {
		const h = await stoppedMidway();
		assert.equal(h.run.status, "stopped");
		assert.equal(h.run.stopReason, "user");
		assert.equal(h.run.error, undefined, "a stop by the user is no error");
		assert.deepEqual(
			h.run.steps.map((step) => [step.state, step.activity]),
			[
				["done", undefined],
				["cancelled", undefined],
				["cancelled", undefined],
			],
		);
		assert.deepEqual(
			h.run.agents.map((agent) => [agent.name, agent.asks, agent.state]),
			[
				["anna", 2, "idle"],
				["bruno", 1, "idle"],
			],
		);
		assert.deepEqual(
			h.run.phaseStates.map((state) => state.state),
			["failed"],
			"a phase a stopped run stood in did not finish",
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase", "ask"],
			"only the result the script was given is in the journal",
		);
		assert.equal(h.run.spawns, 3);
	});

	it("replays the journal: a finished call does not run again, and a cancelled one runs again", async () => {
		const before = await stoppedMidway();
		const recorded = before.journal.entries.map((entry) => [entry.seq, entry.key, entry.now]);
		const after = await startRun(script, { run: before.run, replay: true });
		assert.deepEqual(await after.done, { status: "completed", value: ["done: first", "done: second", "done: third"] });
		assert.deepEqual(
			after.runner.asked,
			["second", "third"],
			"the first ask is answered from the journal, and the two that were cancelled run again",
		);
		assert.deepEqual(
			after.run.steps.map((step) => [step.state, step.startedAt, step.endedAt]),
			[
				["replayed", START, START],
				["done", START, START],
				["done", START, START],
			],
		);
		assert.deepEqual(
			after.run.agents.map((agent) => [agent.name, agent.asks, agent.state, agent.sessionFile]),
			[
				["anna", 2, "idle", `sessions/${agentKey({ name: "anna" })}.jsonl`],
				["bruno", 1, "idle", `sessions/${agentKey({ name: "bruno" })}.jsonl`],
			],
			"the agents are known again, with what the journal said of them",
		);
		assert.equal(after.run.status, "completed");
		assert.deepEqual(
			after.run.phaseStates.map((state) => [state.state, state.entered]),
			[["done", 1]],
		);
		assert.deepEqual(
			after.journal.entries.slice(0, recorded.length).map((entry) => [entry.seq, entry.key, entry.now]),
			recorded,
			"a replayed result is delivered as it was recorded, not appended again",
		);
		assert.deepEqual(
			after.journal.entries.slice(recorded.length).map((entry) => [entry.seq, entry.op]),
			[
				[3, "ask"],
				[4, "ask"],
			],
			"what ran again is appended after the journal, without a gap",
		);
		assert.equal(after.run.spawns, 5, "the asks that ran again are counted again");
	});

	it("fails as JournalDivergence, naming the expected key, when the script does not ask for what was recorded next", async () => {
		const before = await stoppedMidway();
		const changed = ['log("something the recorded run never said");', ...lines].join("\n");
		const after = await startRun(changed, { run: before.run, replay: true });
		const outcome = await after.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "JournalDivergence");
		assert.ok(
			outcome.error?.message.includes(JSON.stringify(before.journal.entries[0]?.key)),
			"the error names the key that was expected",
		);
		assert.deepEqual(after.journal.entries.length, before.journal.entries.length, "nothing of a diverged replay is journaled");
	});

	it("replays the body of a filled hole from the journal, and parks a hole that was still waiting", async () => {
		const holey = [
			'phase("decide");',
			'const w = agent("worker", "You work.");',
			'const facts = await w.ask("facts");',
			'const plan = await hole<string>("filled", "plan the first");',
			'const open = await hole<string>("open", "plan the second");',
			'const done = await w.ask("do " + plan + open);',
			"return [facts, plan, open, done];",
		].join("\n");
		const first = await startRun(holey);
		first.runner.onAsk = (ask) => {
			if (ask.request.instructions === "facts") ask.say("the facts");
		};
		await first.runner.started(1);
		await until(() => first.run.holes[0]?.status === "waiting", "the first hole to park");
		const filled = first.run.holes[0];
		assert.ok(filled);
		assert.equal(await first.driver.fillHole(filled.id, await fillOf(first, 'return "the plan";')), true);
		await until(() => first.run.holes.length === 2 && first.run.holes[1]?.status === "waiting", "the second hole to park");
		await first.driver.stop("user");
		assert.deepEqual(
			first.run.holes.map((hole) => [hole.status, hole.reaches]),
			[
				["filled", 1],
				["cancelled", 1],
			],
		);

		const second = await startRun(holey, { run: first.run, replay: true });
		second.runner.onAsk = (ask) => {
			ask.say(`again: ${ask.request.instructions}`);
		};
		await until(() => second.run.holes[1]?.status === "waiting", "the hole that was still waiting to park again");
		const open = second.run.holes[1];
		assert.ok(open);
		assert.equal(await second.driver.fillHole(open.id, await fillOf(second, 'return "the other plan";', 1)), true);
		assert.deepEqual(await second.done, {
			status: "completed",
			value: ["the facts", "the plan", "the other plan", "again: do the planthe other plan"],
		});
		assert.deepEqual(
			second.run.holes.map((hole) => [hole.status, hole.reaches]),
			[
				["filled", 1],
				["filled", 1],
			],
		);
		assert.deepEqual(
			second.runner.asked,
			["do the planthe other plan"],
			"only the last ask runs: the facts were recorded, and both holes came from the journal and the fill",
		);
	});

	it("answers a hole whose fill was recorded but whose journal line was lost with the fill the disk holds", async () => {
		const holey = [
			'phase("decide");',
			'const w = agent("worker", "You work.");',
			'const facts = await w.ask("facts");',
			'const plan = await hole<string>("how", "plan it");',
			"return plan;",
		].join("\n");
		const first = await startRun(holey);
		first.runner.onAsk = (ask) => {
			if (ask.request.instructions === "facts") ask.say("the facts");
		};
		await first.runner.started(1);
		await until(() => first.run.holes[0]?.status === "waiting", "the hole to park");
		const hole = first.run.holes[0];
		assert.ok(hole);
		assert.equal(await first.driver.fillHole(hole.id, await fillOf(first, 'return "from the disk";')), true);
		assert.deepEqual(await first.done, { status: "completed", value: "from the disk" });

		// The record of the run says the hole was filled and `fills/` holds the body, but the line of
		// its answer is gone from the journal, as it is when a stop raced the fill.
		const kept = first.journal.entries.filter((entry) => entry.op !== "hole");
		await writeFile(
			first.journal.path,
			`${kept.map((entry, at) => JSON.stringify({ ...entry, seq: at + 1 })).join("\n")}\n`,
			"utf8",
		);

		const second = await startRun(holey, { run: first.run, replay: true });
		assert.deepEqual(
			await second.done,
			{ status: "completed", value: "from the disk" },
			"the reach of the site is answered from the fill on the disk, and the hole is not asked again",
		);
		assert.equal(second.runner.asks.length, 0);
		assert.deepEqual(
			second.run.holes.map((seeded) => [seeded.status, seeded.reaches]),
			[["filled", 1]],
		);
		assert.deepEqual(
			second.journal.entries.filter((entry) => entry.op === "hole").map((entry) => entry.seq),
			[kept.length + 1],
			"the answer is journaled again, so the resume after this one reads it",
		);
	});
});

describe("an amend", () => {
	/**
	 * Runs the predecessor and builds the cache an amend starts from: the journal the driver itself
	 * wrote, so every key in it is one the driver computes, whatever a key is made of.
	 */
	async function predecessor(): Promise<{ cache: ReturnType<typeof buildCacheIndex> }> {
		const workspace = await mkdtemp(join(tmpdir(), "subflow-driver-predecessor-"));
		await writeFile(join(workspace, "config.txt"), "config v1", "utf8");
		const h = await startRun(
			[
				'phase("original");',
				'const w = agent("worker", "You work.");',
				'const config = await files.read("config.txt");',
				'const setup = await world.run("echo", ["setup"]);',
				'const pure = await w.ask("pure");',
				'const reader = await w.ask("reader");',
				'const writer = await w.ask("writer");',
				'const later = await w.ask("later");',
				'const again = await files.read("config.txt");',
				"return [config, setup.exitCode, pure, reader, writer, later, again];",
			].join("\n"),
			{ cwd: workspace },
		);
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions === "reader") ask.touchedWith("read");
			if (ask.request.instructions === "writer") ask.touchedWith("write");
			ask.say(answers[ask.request.instructions] ?? "", { ...NO_USAGE, cost: 0.01, turns: 1 });
		};
		await h.done;
		return { cache: buildCacheIndex(h.journal.entries) };
	}

	it("reuses the finished work of its predecessor, and closes the cache at the first live command", async () => {
		const { cache } = await predecessor();
		const h = await startRun(
			[
				'phase("amended");',
				'const w = agent("worker", "You work.");',
				'const config = await files.read("config.txt");',
				'const setup = await world.run("echo", ["setup"]);',
				'const pure = await w.ask("pure");',
				'const fresh = await world.run("echo", ["fresh"]);',
				'const reader = await w.ask("reader");',
				'const writer = await w.ask("writer");',
				'const later = await w.ask("later");',
				'const again = await files.read("config.txt");',
				"return [config, setup.exitCode, pure, fresh.exitCode, reader, writer, later, again];",
			].join("\n"),
			{ cache },
		);
		await writeFile(join(h.cwd, "config.txt"), "config v2", "utf8");
		assert.deepEqual(await h.done, {
			status: "completed",
			value: ["config v1", 0, "pure answer", 0, "done: reader", "done: writer", "later answer", "config v2"],
		});
		assert.deepEqual(
			h.runner.asked,
			["reader", "writer"],
			"an ask whose subagent touched anything runs live, and so does a new one",
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.kind, step.label, step.state]),
			[
				["read", "read config.txt", "cached"],
				["run", "echo setup", "cached"],
				["ask", "pure", "cached"],
				["run", "echo fresh", "done"],
				["ask", "reader", "done"],
				["ask", "writer", "done"],
				["ask", "later", "cached"],
				["read", "read config.txt", "done"],
			],
			"after the cache is closed nothing is reused that read or changed the world, while an ask that only answered keeps settling from the cache",
		);
		assert.deepEqual(
			h.settled.map((ask) => [ask.askId, ask.state]),
			[
				[`ask-${WORKER}-0`, "cached"],
				[`ask-${WORKER}-1`, "done"],
				[`ask-${WORKER}-2`, "done"],
				[`ask-${WORKER}-3`, "cached"],
			],
			"the ledger hears of a cached ask under the id it had, marked not billed by its state",
		);
		assert.equal(h.run.spawns, 2, "a cached ask is not a spawn");
		assert.equal(h.run.usage.cost, 0, "a cached ask is not paid for again");
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase", "read", "run", "ask", "run", "ask", "ask", "ask", "read"],
			"the amended run journals what it reused, so that it can be resumed itself",
		);
		assert.deepEqual(h.journal.entries[3]?.meta?.askId, `ask-${WORKER}-0`);
	});

	it("closes the cache as soon as the subagent of a live ask writes, before that ask is over", async () => {
		const { cache } = await predecessor();
		const h = await startRun(
			[
				'phase("amended");',
				'const w = agent("worker", "You work.");',
				'const other = agent("other", "You wait.");',
				'const before = await files.read("config.txt");',
				'const work = future(async () => w.ask("newcomer"));',
				'await other.ask("go");',
				'const after = await files.read("config.txt");',
				"return [before, await work, after];",
			].join("\n"),
			{ cache },
		);
		await writeFile(join(h.cwd, "config.txt"), "config v2", "utf8");
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions === "newcomer") ask.touchedWith("write");
		};
		const [work, go] = await h.runner.started(2);
		assert.ok(work && go);
		await until(() => h.run.steps.some((step) => step.touched === "write"), "the subagent to report that it wrote");
		assert.equal(work.isDone, false, "the ask that wrote is still going on");
		go.say("go");
		// The read goes from `queued` through `running` to its end: which end is what the next line says.
		await until(
			() => h.run.steps[3] !== undefined && h.run.steps[3]?.state !== "queued" && h.run.steps[3]?.state !== "running",
			"the read after the write to be over",
		);
		assert.equal(work.isDone, false, "and made while the ask that wrote still goes on");
		assert.equal(h.run.steps[3]?.state, "done", "it ran live: the cache was closed when the subagent reported that it wrote");
		work.say("wrote a file");
		assert.deepEqual(await h.done, { status: "completed", value: ["config v1", "wrote a file", "config v2"] });
		assert.deepEqual(
			h.run.steps.map((step) => [step.kind, step.state]),
			[
				["read", "cached"],
				["ask", "done"],
				["ask", "done"],
				["read", "done"],
			],
			"the read made after the write, while the ask was still going on, ran live",
		);
	});

	it("refuses a request without a call site before it asks the cache, though the predecessor recorded one under the same key", async () => {
		const { cache } = await predecessor();
		const h = await startRun(
			[
				'phase("amended");',
				'const loose: any = agent("worker", "You work.");',
				'const config = await files.read("config.txt");',
				'const setup = await world.run("echo", ["setup"]);',
				"let pure: string;",
				"try {",
				'\tpure = await loose.ask("pure");',
				"} catch (error) {",
				'\tpure = (error as { code?: string }).code ?? "none";',
				"}",
				"return [config, setup.exitCode, pure];",
			].join("\n"),
			{ cache },
		);
		// The read and the command are reused while the cache is open, so the ask that follows would be too.
		assert.deepEqual(await h.done, { status: "completed", value: ["config v1", 0, "CallSiteMissing"] });
		assert.deepEqual(h.runner.asked, [], "nothing runs for the call the compiler never saw");
		assert.deepEqual(
			h.run.steps.map((step) => [step.kind, step.label, step.state]),
			[
				["read", "read config.txt", "cached"],
				["run", "echo setup", "cached"],
			],
			"and it is not a step either",
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => [entry.op, entry.outcome.ok ? null : entry.outcome.code]),
			[
				["phase", null],
				["read", null],
				["run", null],
				["ask", "CallSiteMissing"],
			],
		);
	});
});

describe("a request without a call site", () => {
	/** What the host answers a request of `op` that reached it without a call site. */
	const refusal = (op: string): Extract<Outcome, { ok: false }> => ({
		ok: false,
		code: "CallSiteMissing",
		message:
			`The ${op} reached the host without a call site, so the run does not serve it: a call the script makes where the compiler ` +
			"can see it carries the site it was made from, and this one reached the facade through a value the compiler could not " +
			"follow. Call the facade directly, where it is named.",
	});

	/**
	 * A script whose ask is made through a value typed `any`. The analyzer sees the `agent(…)` call
	 * and not the read of its member, so nothing is appended to the ask: it reaches the host with no
	 * site and no phase. The command is there because a phase must own an ask or a command (9004).
	 */
	const throughAny = ['phase("work");', 'const loose: any = agent("worker", "You work.");', 'await world.run("true");'];

	it("refuses an ask made through a value the compiler could not follow, with an error the script can catch: no subagent starts for it", async () => {
		const h = await startRun(
			[
				...throughAny,
				"try {",
				'\tawait loose.ask("unseen");',
				'\treturn "answered";',
				"} catch (error) {",
				'\treturn (error as { code?: string }).code ?? "none";',
				"}",
			].join("\n"),
		);
		assert.deepEqual(await h.done, { status: "completed", value: "CallSiteMissing" });
		assert.deepEqual(h.runner.asked, [], "no subagent is started for a call the compiler never saw");
		assert.deepEqual(h.run.agents, [], "and the host learns of no agent from it");
		assert.deepEqual(
			h.run.steps.map((step) => [step.kind, step.site, step.state]),
			[["run", "L3C7", "done"]],
			"the refused request leaves no step behind",
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => [entry.op, entry.outcome.ok ? null : entry.outcome.code]),
			[
				["phase", null],
				["run", null],
				["ask", "CallSiteMissing"],
			],
			"the refusal is a result the script was given, so a resume hands it back the same way",
		);
	});

	it("ends a run that does not catch it with that error; it names no location, as the request has no call site", async () => {
		const h = await startRun([...throughAny, 'return await loose.ask("unseen");'].join("\n"));
		assert.deepEqual(await h.done, {
			status: "errored",
			error: { name: "CallSiteMissing", message: refusal("ask").message },
		});
	});

	it("serves the one request that carries no site by design: a steer, which the plan gives a phase and no site", async () => {
		// The other is the report of a rejected future, which has no phase either; it ends the run before a call is routed.
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("worker", "You work.");',
				'const queued = await w.steer("a hint");',
				'return [queued, await w.ask("hello")];',
			].join("\n"),
		);
		assert.deepEqual(await h.done, { status: "completed", value: ["queued", "done: hello"] });
		assert.deepEqual(
			h.journal.entries.map((entry) => [entry.op, entry.outcome.ok ? entry.outcome.value : entry.outcome.code]),
			[
				["phase", null],
				["steer", "queued"],
				["ask", { value: "done: hello" }],
			],
		);
	});

	it("refuses every other such request: the command does not run, the line is not kept, and the marker moves no phase", async () => {
		const requests = [
			{ op: "run", cmd: "touch", args: ["ran.txt"], opts: {} },
			{ op: "log", message: "from nowhere" },
			{ op: "report", item: { from: "nowhere" } },
			{ op: "phase", name: "nowhere" },
		];
		// The facade is reached by the way the sandbox itself reaches the host, with requests written out by hand.
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'const out = await w.ask("hello");', "return out;"].join(
				"\n",
			),
			{
				plan: (script) => ({
					...script,
					js: script.js.replace(
						"return out;",
						`const refused = [];\n    for (const request of ${JSON.stringify(requests)}) {\n        try {\n            refused.push(await __wf(request));\n        } catch (error) {\n            refused.push({ ok: false, code: error.code, message: error.message });\n        }\n    }\n    return [out, refused];`,
					),
				}),
			},
		);
		assert.ok(h.script.js.includes("await __wf(request)"), "the requests are sent by the compiled script");
		assert.deepEqual(await h.done, {
			status: "completed",
			value: ["done: hello", requests.map((request) => refusal(request.op))],
		});
		await assert.rejects(readFile(join(h.cwd, "ran.txt")), "the command was not started");
		assert.deepEqual(
			[
				h.run.logs,
				h.run.reports,
				h.run.phases.map((phase) => phase.name),
				h.run.steps.map((step) => [step.kind, step.phase, step.state]),
			],
			[[], [], ["work"], [["ask", "work", "done"]]],
			"the refused requests left nothing in the record",
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => [entry.op, entry.outcome.ok ? null : entry.outcome.code]),
			[
				["phase", null],
				["ask", null],
				["run", "CallSiteMissing"],
				["log", "CallSiteMissing"],
				["report", "CallSiteMissing"],
				["phase", "CallSiteMissing"],
			],
		);
	});

	it("hands a recorded refusal back on a resume, as it hands back any result, instead of failing as a divergence", async () => {
		const script = [
			...throughAny,
			'const code = await loose.ask("unseen").then(() => "answered", (error: { code?: string }) => error.code ?? "none");',
			'const w = agent("second", "You work.");',
			'return [code, await w.ask("held")];',
		].join("\n");
		const before = await startRun(script);
		before.runner.onAsk = () => undefined;
		const held = (await before.runner.started(1))[0];
		assert.equal(held?.request.instructions, "held", "the refused ask started nothing: this is the ask that is held");
		await before.driver.stop("user");
		assert.deepEqual(await before.done, { status: "stopped", stopReason: "user" });

		const resumed = await startRun(script, { run: before.run, replay: true });
		assert.deepEqual(await resumed.done, { status: "completed", value: ["CallSiteMissing", "done: held"] });
		assert.deepEqual(
			resumed.run.steps.map((step) => [step.label, step.state]),
			[
				["true", "replayed"],
				["held", "done"],
			],
			"the refusal was replayed without making a step, and the ask that was cancelled ran again",
		);
	});
});

describe("a step that waits on the provider", () => {
	it("closes a question of the attempt that failed: the attempt that starts again is another child, which never asked it", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("flaky");'].join("\n"),
		);
		let attempts = 0;
		h.runner.onAsk = (ask) => {
			attempts++;
			ask.question(attempts === 1 ? "Which file?" : "Which file now?");
			if (attempts === 1) ask.fail("Transient", "HTTP 503 Service Unavailable");
		};
		await until(() => h.run.steps[0]?.state === "waiting-provider", "the step to wait on the provider");
		const first = h.run.questions[0];
		assert.ok(first);
		assert.deepEqual(
			h.run.questions.map((pending) => [pending.question, pending.answeredAt, pending.answer]),
			[["Which file?", START, "Cancelled: the attempt that asked ended."]],
			"the question of the attempt that failed is closed",
		);
		assert.equal(await h.driver.answer(first.id, "src/config.ts"), false);

		const restarting = h.runner.next();
		await h.clock.advance(1_000);
		await restarting;
		const second = h.run.questions[1];
		assert.ok(second);
		assert.equal(second.id !== first.id, true, "a question of the attempt that started again is a question of its own");
		assert.equal(await h.driver.answer(first.id, "src/config.ts"), false, "the closed one stays closed");
		assert.equal(await h.driver.answer(second.id, "src/other.ts"), true, "the new one is answered");
		h.runner.asks[1]?.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: "done" });
	});

	it("says when its next attempt is due, and stops saying it once that attempt starts", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("flaky");'].join("\n"),
		);
		h.runner.onAsk = (ask) => {
			if (h.runner.requests.length === 1) ask.fail("Transient", "HTTP 503 Service Unavailable");
			else ask.say("back");
		};
		await until(() => h.run.steps[0]?.state === "waiting-provider", "the step to wait on the provider");
		const step = h.run.steps[0];
		assert.ok(step);
		assert.equal(step.retryAt, START + 1_000, "now plus the back-off: two seconds, halved by the least jitter");
		await h.clock.advance(999);
		assert.equal(step.retryAt, START + 1_000, "the wait is not over a millisecond early");
		assert.equal(h.runner.requests.length, 1);
		await h.clock.advance(1);
		assert.deepEqual(await h.done, { status: "completed", value: "back" });
		assert.equal(step.state, "done");
		assert.equal(step.retryAt, undefined, "the next attempt started, and the step is over: nothing is retried");
		assert.equal(h.runner.requests.length, 2);
	});

	it("has nothing left to retry as the next attempt starts, while that attempt is still going on", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("flaky");'].join("\n"),
		);
		h.runner.onAsk = (ask) => {
			if (h.runner.requests.length === 1) ask.fail("Transient", "HTTP 503 Service Unavailable");
		};
		await until(() => h.run.steps[0]?.state === "waiting-provider", "the step to wait on the provider");
		const step = h.run.steps[0];
		assert.ok(step);
		assert.equal(step.retryAt, START + 1_000, "set while the step waits on the provider");
		const second = h.runner.next();
		await h.clock.advance(1_000);
		const again = await second;
		assert.deepEqual(
			[step.state, step.retryAt, step.endedAt],
			["running", undefined, undefined],
			"cleared as the attempt starts",
		);
		assert.equal(h.runner.requests.length, 2);
		again.say("back");
		assert.deepEqual(await h.done, { status: "completed", value: "back" });
	});
});

/** Compiles the body of a fill for a hole of the script of a run. */
async function fillOf(h: Harness, body: string, at = 0): Promise<HoleFill> {
	const hole = h.script.holes[at];
	assert.ok(hole, `the script has a hole number ${at}`);
	const compiled = await compileHoleFill(
		{ source: h.source, script: h.script, fill: { text: body, path: join(h.dir, "fills", `${hole.id}.ts`) } },
		hole.id,
	);
	assert.ok(compiled.ok, `the fill of the test does not compile: ${JSON.stringify(compiled.ok ? [] : compiled.diagnostics)}`);
	return compiled;
}
