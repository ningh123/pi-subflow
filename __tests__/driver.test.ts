import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { compileHoleFill } from "../compiler/index.ts";
import type { CompiledScript } from "../compiler/types.ts";
import { createDriverSession, type HoleFill } from "../runtime/driver.ts";
import type { JournalEntry } from "../runtime/journal.ts";
import { agentKey } from "../runtime/keys.ts";
import type { SandboxSession } from "../runtime/sandbox.ts";
import { DEFAULT_SETTINGS } from "../settings.ts";
import {
	breathe,
	eventually,
	type FakeAsk,
	type Harness,
	START,
	settledOutcome,
	startRun,
	stopEverything,
	until,
} from "./fixtures/driver-harness.ts";

after(stopEverything);

/** The key of an agent the scripts below name `worker`. */
const WORKER = agentKey({ name: "worker" });

/** The key of an agent the scripts below name `bruno`. */
const BRUNO = agentKey({ name: "bruno" });

/** The pipeline of the skill's authoring guide (SKILL.md): a future feeds a channel with what its asks answer, and a loop over the channel reports each piece. */
const pipeline = [
	"interface Piece {",
	"\tsource: string;",
	"\ttranslation: string;",
	"}",
	'artifact.table("pieces", { title: "Pieces", columns: [{ field: "source" }, { field: "translation" }], key: "source" });',
	'phase("Translate");',
	'const translator = agent("translator", "You translate.");',
	'const translated = channel<Piece>("translated");',
	"future(async () => {",
	`\tfor (const source of ["one", "two", "three"]) translated.send(await translator.ask<Piece>(\`Translate:\\n\${source}\`));`,
	"\ttranslated.close();",
	"});",
	'for await (const piece of translated) report(piece, "pieces");',
	'return "done";',
].join("\n");

/** Answers the ask of the pipeline with a piece made of the source it was asked to translate. */
const translate = (ask: FakeAsk): void => {
	const source = /one|two|three$/.exec(ask.request.instructions)?.[0] ?? "?";
	ask.json({ source, translation: `translated ${source}` });
};

/** One ask, which a test holds by hand and answers when it is ready to. */
const single = ['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("go");'].join("\n");

/** A script that answers one ask and then computes without ever awaiting. */
const spinning = ['phase("work");', 'const w = agent("worker", "You work.");', 'await w.ask("quick");', "for (;;) {}"].join("\n");

describe("the sync watchdog", () => {
	it("aborts a script that computes for syncWatchdogMs without awaiting, as ScriptStalled", async () => {
		const h = await startRun(spinning, { settings: { syncWatchdogMs: 1_000 } });
		await until(() => h.run.steps[0]?.state === "done", "the ask to be answered and given to the script");
		// The watchdog is armed when the sandbox takes the answer and computes again, which is a moment later.
		await until(() => h.clock.pending > 0, "the watchdog to be armed");
		// The sandbox computes from here on and never reports that it waits, so the clock is not held for it.
		await h.clock.advance(999, true);
		assert.equal(h.run.status, "running");
		await h.clock.advance(1, true);
		assert.deepEqual(await h.done, {
			status: "errored",
			error: {
				name: "ScriptStalled",
				message: "The script computed for 1000 ms without awaiting: it loops without an ask, a command, a read, or a channel.",
			},
		});
		assert.deepEqual([h.run.status, h.run.phaseStates.map((state) => state.state)], ["errored", ["failed"]]);
	});

	it("is not re-armed by a notification the script does not wait for: a loop that only logs is a loop without an await", async () => {
		const h = await startRun(['phase("work");', 'for (;;) { log("x"); }', 'await world.run("true");', "return 1;"].join("\n"), {
			settings: { syncWatchdogMs: 1_000 },
		});
		await until(() => h.run.logs.length === 2000, "the loop to log more than the record keeps");
		await h.clock.advance(999, true);
		assert.equal(h.run.status, "running");
		await h.clock.advance(1, true);
		// The journal still has to write what the loop queued before the run can be said to be over. That
		// writing takes real time no clock of the test moves, and on a loaded machine it takes seconds:
		// the run is given the time of the harness, not a fixed breath.
		assert.deepEqual(await settledOutcome(h.done, "the run to settle once the watchdog fired"), {
			status: "errored",
			error: {
				name: "ScriptStalled",
				message: "The script computed for 1000 ms without awaiting: it loops without an ask, a command, a read, or a channel.",
			},
		});
		assert.deepEqual(
			[h.run.logs.length, h.run.logsDropped !== undefined],
			[2000, true],
			"the record keeps the latest lines and no more",
		);
		await until(
			() => h.journal.entries.filter((entry) => entry.op === "log").length >= 2000,
			"the journal to hold the lines the sandbox was answered for",
		);
	});

	it("is armed only while the sandbox computes: a script that waits on its asks is left alone", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("slow");'].join("\n"),
			{ settings: { syncWatchdogMs: 1_000 } },
		);
		h.runner.onAsk = () => undefined;
		const slow = (await h.runner.started(1))[0];
		// The clock waits until the sandbox has every result and reports that it waits: nothing of it computes now.
		await h.clock.advance(60_000);
		assert.equal(h.run.status, "running", "sixty times the watchdog passed while the sandbox had nothing to compute");
		slow?.say("finally");
		assert.deepEqual(await h.done, { status: "completed", value: "finally" });
	});
});

describe("the log of a run", () => {
	it("keeps the latest 2000 lines of the record, counts the ones it dropped, and journals every line", async () => {
		const h = await startRun(
			[
				'phase("work");',
				'for (let i = 0; i < 2500; i++) { log("line " + i); }',
				'const w = agent("worker", "You work.");',
				'await w.ask("leave a note");',
				"return 1;",
			].join("\n"),
		);
		h.runner.onAsk = (ask) => {
			ask.note("I will leave the docs for now.");
			ask.say("done");
		};
		assert.deepEqual(await h.done, { status: "completed", value: 1 });
		const logs = h.run.logs;
		assert.equal(logs.length, 2000);
		// The 500 oldest lines made room, then one more for the note of the subagent.
		assert.deepEqual(
			logs.slice(0, 2).map((line) => line.message),
			["line 501", "line 502"],
		);
		assert.deepEqual(
			logs.slice(-2).map((line) => [line.phase, line.message]),
			[
				["work", "line 2499"],
				["work", "Agent note (worker): I will leave the docs for now."],
			],
		);
		assert.equal(h.run.logsDropped, 501);
		assert.equal(
			h.journal.entries.filter((entry) => entry.op === "log").length,
			2500,
			"a line the record dropped is still a result the script was given",
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.seq),
			h.journal.entries.map((_entry, index) => index + 1),
			"numbered without a gap",
		);
	});

	it("stops journaling log lines once the journal holds 65,536 of them, answers the rest all the same, and the script goes on", async () => {
		const h = await startRun(
			['phase("work");', 'for (let i = 0; i < 65540; i++) { log("x"); }', 'await world.run("true");', 'return "logged";'].join(
				"\n",
			),
		);
		// Writing the 65,536 lines to the journal takes real time no clock of the test moves, and under
		// load it takes seconds: the run is given the time of the harness, not a fixed breath.
		assert.deepEqual(
			await settledOutcome(h.done, "the run to finish with the journal holding what it keeps"),
			{ status: "completed", value: "logged" },
			"every line was answered: the result after them was applied",
		);
		const ops = h.journal.entries.map((entry) => entry.op);
		assert.deepEqual([ops.length, ops.filter((op) => op === "log").length, ops.at(-1)], [65_538, 65_536, "run"]);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.seq),
			h.journal.entries.map((_entry, index) => index + 1),
		);
		assert.deepEqual([h.run.logs.length, h.run.logsDropped], [2000, 63_540], "the record counted every line, journaled or not");
	});

	it("is resumed from what the journal kept: nothing is journaled again, and the lines the journal stopped recording are answered without it", async () => {
		const script = [
			'phase("work");',
			'for (let i = 0; i < 65540; i++) { log("x"); }',
			'const w = agent("worker", "You work.");',
			'return await w.ask("after the lines");',
		].join("\n");
		const before = await startRun(script);
		before.runner.onAsk = () => undefined;
		const held = (await before.runner.started(1))[0];
		assert.ok(held);
		// The lines the script logged are still being written while the ask starts: the journal writes
		// its 65,536 of them one serialized line at a time, which under load takes seconds of real time.
		await eventually(
			() => before.journal.entries.filter((entry) => entry.op === "log").length === 65_536,
			"the journal to record what it keeps",
		);
		await before.driver.stop("user");
		assert.equal((await settledOutcome(before.done, "the stopped run to settle")).status, "stopped");

		const after = await startRun(script, { run: before.run, replay: true });
		after.runner.onAsk = (ask) => ask.say("done");
		// The resume reads the journal of 65,536 lines and answers the loop of the script from it,
		// which is real work no clock of the test moves: it is given the time of the harness.
		assert.deepEqual(await settledOutcome(after.done, "the resumed run to finish"), { status: "completed", value: "done" });
		assert.equal(after.runner.asked.length, 1, "the lines are answered from the journal, and the ask that was cancelled runs");
		assert.deepEqual(
			after.journal.entries.map((entry) => entry.op),
			[...before.journal.entries.map((entry) => entry.op), "ask"],
			"nothing is journaled again: not a line the journal has, and not one it stopped recording",
		);
		// The 65,536 recorded lines are not put in the record a second time. The four the journal stopped
		// recording are lines of the resumed script like any others after the journal: they are.
		assert.deepEqual([after.run.logs.length, after.run.logsDropped], [2000, 63_544]);
	});
});

describe("channels", () => {
	it("ends a script that waits on a channel nothing in flight can send to as ChannelDeadlock, naming the channel", async () => {
		const h = await startRun(
			[
				'phase("pipe");',
				'const w = agent("worker", "You work.");',
				'const produced = future(async () => w.ask("produce"));',
				'const ch = channel<string>("results");',
				"const got = [];",
				"for await (const item of ch) got.push(item);",
				"return [got, await produced];",
			].join("\n"),
		);
		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "ChannelDeadlock");
		assert.match(
			outcome.error?.message ?? "",
			/^The script waits on the channel "results" \(created at L\d+C\d+\) and nothing in flight can send to it: close the channel, or send to it from a branch that is still running\.$/,
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.state]),
			[["produce", "done"]],
			"the ask ran to its end; the channel is what nobody could settle",
		);

		const unnamed = await startRun(
			[
				'phase("pipe");',
				'const w = agent("worker", "You work.");',
				'await w.ask("noop");',
				"const ch = channel<string>();",
				"for await (const item of ch) void item;",
			].join("\n"),
		);
		const unnamedOutcome = await unnamed.done;
		assert.equal(unnamedOutcome.error?.name, "ChannelDeadlock");
		assert.match(
			unnamedOutcome.error?.message ?? "",
			/^The script waits on the unnamed channel created at L\d+C\d+ and nothing in flight/,
		);
	});

	it("runs a for await loop over a channel a future feeds: each piece is reported in order, and the loop ends when the channel closes", async () => {
		const h = await startRun(pipeline);
		h.runner.onAsk = translate;
		assert.deepEqual(await h.done, { status: "completed", value: "done" });
		assert.deepEqual(
			h.run.reports.map((report) => [report.phase, report.tag, report.item]),
			[
				["Translate", "pieces", { source: "one", translation: "translated one" }],
				["Translate", "pieces", { source: "two", translation: "translated two" }],
				["Translate", "pieces", { source: "three", translation: "translated three" }],
			],
			"the loop took every piece in the order the future sent them, and returned once the channel was closed",
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.state]),
			[
				["Translate: one", "done"],
				["Translate: two", "done"],
				["Translate: three", "done"],
			],
		);
	});

	it("takes what was sent before it asked, and a loop that stops after its first item leaves no receiver waiting: a later stall is not a deadlock", async () => {
		const stalled = {
			status: "errored",
			error: {
				name: "ScriptStalled",
				message:
					"The script waits on a promise that nothing can settle: no ask, command, or read is in flight, and no channel has a waiting receiver.",
			},
		};
		for (const [sends, trail] of [
			['future(async () => { ch.send("a"); ch.send("b"); });', "create, send, send, receive"],
			['future(async () => { await Promise.resolve(); ch.send("a"); });', "create, wait, send, receive"],
		]) {
			const h = await startRun(
				[
					'phase("pipe");',
					'await world.run("true");',
					'const ch = channel<string>("held");',
					sends,
					"const got: string[] = [];",
					"for await (const item of ch) {",
					"\tgot.push(item);",
					"\tbreak;",
					"}",
					'if (got.join() !== "a") throw new Error("the loop took " + got.join());',
					"await new Promise(() => {});",
				].join("\n"),
			);
			assert.deepEqual(await h.done, stalled, `the trail was ${trail}: the loop took its item and is waiting on nothing`);
		}
	});

	it("does not read a later stall as a deadlock on a channel whose receiver left while it waited", async () => {
		// The loop over a channel compiles and runs as it is (the two tests above). What no script can say any more is
		// the one thing this trail needs: a receiver that leaves while it waits takes the iterator of the channel by
		// hand, `ch[Symbol.asyncIterator]()`, which the analyzer refuses as a computed read of a facade callable
		// (9001). A `for await` loop only leaves after it got its item, and leaves nothing waiting. So the test compiles
		// a loop over the channel and hands the sandbox that loop written out by hand in its place: what the host sees
		// is the trail of a receiver that leaves, create, wait, leave.
		const h = await startRun(
			[
				'phase("pipe");',
				'const w = agent("worker", "You work.");',
				'await w.ask("noop");',
				'const ch = channel<string>("held");',
				"for await (const item of ch) void item;",
				"await new Promise(() => {});",
			].join("\n"),
			{
				plan: (script) => {
					const js = script.js.replace(
						/for await \(const item of ch(?:\[Symbol\.asyncIterator\]\("[^"]*"\))?\)\s*void item;/,
						"const it = ch[Symbol.asyncIterator]();\n    void it.next();\n    await it.return?.(undefined);",
					);
					assert.notEqual(js, script.js, "the loop was found in the compiled script");
					return { ...script, js };
				},
			},
		);
		assert.deepEqual(
			await h.done,
			{
				status: "errored",
				error: {
					name: "ScriptStalled",
					message:
						"The script waits on a promise that nothing can settle: no ask, command, or read is in flight, and no channel has a waiting receiver.",
				},
			},
			"the trail was create, wait, leave: the receiver that left is not waiting on anything",
		);
	});
});

describe("a future that rejects with nothing to handle it", () => {
	/**
	 * A compiled script with a line of JavaScript of its own ahead of its body. It sends the request
	 * the facade sends for such a rejection, by the way the sandbox itself reaches the host. Sent
	 * after a turn, the request comes once the calls of the script's first run were made.
	 */
	const reporting =
		(request: Record<string, unknown>, afterATurn = false) =>
		(script: CompiledScript): CompiledScript => {
			const send = `globalThis.__wf(${JSON.stringify(request)})`;
			const line = afterATurn ? `void Promise.resolve().then(() => ${send});` : `${send};`;
			return { ...script, js: `${line}\n${script.js}` };
		};

	it("ends the run as a script error with the name and the message of the rejection, and no child is started for it", async () => {
		const h = await startRun(single, {
			plan: reporting({ op: "unhandled", name: "TypeError", message: "The branch failed: x is not a function." }),
		});
		assert.deepEqual(await h.done, {
			status: "errored",
			error: { name: "TypeError", message: "The branch failed: x is not a function." },
		});
		assert.deepEqual(h.runner.asked, [], "a run that is ending starts nothing more");
		assert.deepEqual(h.run.steps, [], "the calls that arrived with the report leave no step behind");
		assert.deepEqual(h.run.status, "errored");
	});

	it("ends the run as that error even when the rest of the script had finished by the time the report came", async () => {
		const report = JSON.stringify({ op: "unhandled", name: "Error", message: "The branch failed after the script was done." });
		// The script waits for its ask and returns; the branch it left rejects a turn later.
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'const out = await w.ask("go");', "return out;"].join("\n"),
			{
				plan: (script) => ({
					...script,
					js: script.js.replace("return out;", `void Promise.resolve().then(() => globalThis.__wf(${report}));\n    return out;`),
				}),
			},
		);
		assert.deepEqual(
			await h.done,
			{ status: "errored", error: { name: "Error", message: "The branch failed after the script was done." } },
			"the value the script returned is not the outcome of the run",
		);
		assert.deepEqual([h.run.status, h.run.result], ["errored", undefined]);
	});

	it("ends the asks that went on when the report comes, and leaves nothing of them in the journal", async () => {
		const h = await startRun(single, {
			plan: reporting({ op: "unhandled", name: "Error", message: "The branch failed." }, true),
		});
		h.runner.onAsk = () => undefined;
		const held = (await h.runner.started(1))[0];
		assert.deepEqual(await h.done, { status: "errored", error: { name: "Error", message: "The branch failed." } });
		assert.equal(held?.isDone, true, "the child of the ask is ended through its signal");
		assert.deepEqual(
			h.settled.map((ask) => ask.state),
			["cancelled"],
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase"],
			"nothing of the ask is a result the script was given",
		);
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["cancelled"],
		);
		assert.equal(h.clock.pending, 0, "the run leaves no timer behind");
	});

	it("places the error where its stack says, as it places one the script throws", async () => {
		const h = await startRun(single, {
			plan: reporting({
				op: "unhandled",
				name: "TypeError",
				message: "boom",
				stack: "TypeError: boom\n    at <anonymous> (<input>:3:7)",
			}),
		});
		// The frame of a fill reads `<input>:L:C`, where the body of the fill starts on the second line.
		assert.deepEqual(await h.done, {
			status: "errored",
			error: { name: "TypeError", message: "boom", location: "fills/<input>:L1:C7" },
		});
	});

	it("names the error Error when the report names none", async () => {
		const h = await startRun(single, {
			plan: reporting({ op: "unhandled", message: "a rejection with a value that is no error" }),
		});
		assert.deepEqual(await h.done, {
			status: "errored",
			error: { name: "Error", message: "a rejection with a value that is no error" },
		});
	});

	it("ends the pipeline of the skill as errored with the error of the ask its future awaited, not as a deadlock of its channel and not as a success", async () => {
		const h = await startRun(pipeline);
		h.runner.onAsk = (ask) => {
			if (ask.request.instructions.endsWith("two")) ask.fail("AgentFailed", "The subagent gave up.");
			else translate(ask);
		};
		const outcome = await h.done;
		assert.deepEqual([outcome.status, outcome.stopReason, outcome.value], ["errored", undefined, undefined]);
		assert.deepEqual([outcome.error?.name, outcome.error?.message], ["AgentFailed", "The subagent gave up."]);
		assert.equal(outcome.error?.location, "L10:C70", "where the future awaited the ask that failed");
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.state]),
			[
				["Translate: one", "done"],
				["Translate: two", "failed"],
			],
		);
		assert.deepEqual(
			h.run.reports.map((report) => report.item),
			[{ source: "one", translation: "translated one" }],
			"the loop got the piece made before the failure, and nothing after it",
		);
		assert.deepEqual([h.run.status, h.run.result, h.run.error?.name], ["errored", undefined, "AgentFailed"]);
		assert.equal(h.clock.pending, 0, "the run leaves no timer behind");
	});
});

describe("a subagent that reports nothing", () => {
	it("is flagged once it has been silent for stallMinutes, once per ask", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("quiet");'].join("\n"),
			{
				settings: { stallMinutes: 1 },
			},
		);
		h.runner.onAsk = (ask) => {
			ask.activity("bash npm test");
		};
		const quiet = (await h.runner.started(1))[0];
		assert.ok(quiet);
		await h.clock.advance(59_999);
		assert.deepEqual(h.stalls, []);
		await h.clock.advance(1);
		assert.deepEqual(h.stalls, [
			{
				askId: quiet.request.askId,
				agentKey: WORKER,
				agent: "worker",
				phase: "work",
				startedAt: START,
				silentMs: 60_000,
				activity: "bash npm test",
			},
		]);
		await h.clock.advance(120_000);
		assert.equal(h.stalls.length, 1, "one notice per ask");
		assert.equal(h.run.status, "running", "a notice flags the subagent and stops nothing: the main agent steers or stops it");
		quiet.text("still here");
		await h.clock.advance(59_999);
		quiet.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: "done" });
	});

	it("is not silent while it waits on the provider, or on an answer", async () => {
		const waiting = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("retrying");'].join("\n"),
			{
				settings: { stallMinutes: 1 },
			},
		);
		waiting.runner.onAsk = (ask) => {
			ask.waitingProvider();
		};
		await waiting.runner.started(1);
		await waiting.clock.advance(180_000);
		assert.deepEqual(waiting.stalls, [], "a step in waiting-provider is not silent");
		assert.equal(waiting.run.steps[0]?.state, "waiting-provider");

		const asking = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("unsure");'].join("\n"),
			{
				settings: { stallMinutes: 1 },
			},
		);
		asking.runner.onAsk = (ask) => {
			ask.question("Which file?");
		};
		await asking.runner.started(1);
		await asking.clock.advance(180_000);
		assert.deepEqual(asking.stalls, [], "a step in waiting-answer is not silent");
		assert.equal(asking.run.steps[0]?.state, "waiting-answer");
	});
});

describe("where an error is placed", () => {
	it("is the line of the script for an error the script threw, and the fill's own file for one thrown inside a fill", async () => {
		const plain = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'await w.ask("fine");', 'JSON.parse("{");', "return 1;"].join(
				"\n",
			),
		);
		const thrown = await plain.done;
		assert.equal(thrown.error?.name, "SyntaxError");
		assert.equal(
			thrown.error?.location,
			"L4:C6",
			"mapped back from the frame the sandbox reported: the call that threw, `parse` at column 6",
		);

		const filled = await startRun(
			[
				'phase("decide");',
				'const w = agent("worker", "You work.");',
				'const facts = await w.ask("facts");',
				'const plan = await hole<string>("how", "plan it");',
				"return plan;",
			].join("\n"),
		);
		await until(() => filled.run.holes[0]?.status === "waiting", "the hole to park");
		const hole = filled.run.holes[0];
		assert.ok(hole);
		const fill = await fillOf(filled, 'if (facts !== "") {\n\tthrow new RangeError("in the fill");\n}\nreturn "ok";');
		assert.equal(await filled.driver.fillHole(hole.id, fill), true);
		const inFill = await filled.done;
		assert.equal(inFill.error?.name, "RangeError");
		assert.match(
			inFill.error?.location ?? "",
			/^fills\/hole#[0-9a-f]{8}\.ts:L2:C19$/,
			"line 2 of the fill's TypeScript, where the frame read <input>:4",
		);
		assert.equal(hole.fillPath && inFill.error?.location?.startsWith(hole.fillPath), true);
	});

	it("is the first ask of two subagents that share a computed name, which is DuplicateAgent", async () => {
		const h = await startRun(
			[
				'const make = (name: string) => agent(name, "You judge.");',
				'const first = make("judge");',
				'const second = make("judge");',
				'phase("judge");',
				'let caught = "nothing";',
				"try {",
				'\tawait Promise.all([first.ask("a"), second.ask("b")]);',
				"} catch (error) {",
				'\tcaught = (error as { code?: string }).code ?? "none";',
				"}",
				"return caught;",
			].join("\n"),
		);
		assert.deepEqual(await h.done, { status: "completed", value: "DuplicateAgent" });
		assert.equal(
			h.runner.asked.length,
			1,
			"the host learns of a subagent at its first ask, and the second of one name never starts",
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.state, (step.error ?? "").includes("must not be given the same name twice")]),
			[
				["done", false],
				["failed", true],
			],
		);
		assert.equal(h.run.agents.length, 1, "one record for one identity");
	});

	it("is nowhere the script can catch for a definition that is gone, and the ask carries what a definition says", async () => {
		const gone = await startRun(
			['phase("review");', 'const r = agent("reviewer");', 'return await r.ask("review it");'].join("\n"),
			{
				definitions: {
					resolve: () => undefined,
					notFound: (name) => `No agent named "${name}" is defined.`,
				},
			},
		);
		assert.deepEqual(await gone.done, {
			status: "errored",
			error: { name: "AgentDefinitionNotFound", message: 'No agent named "reviewer" is defined.', location: "L3:C14" },
		});
		assert.deepEqual(gone.runner.asked, []);

		const there = await startRun(
			['phase("review");', 'const r = agent("reviewer");', 'return await r.ask("review it");'].join("\n"),
			{
				definitions: {
					resolve: (name) =>
						name === "reviewer"
							? {
									systemPrompt: "You review diffs.",
									path: "/agents/reviewer.md",
									tools: ["read", "grep"],
									model: "provider/reviewer",
									thinking: "high",
									mcp: true,
									maxToolCalls: 5,
								}
							: undefined,
					notFound: (name) => `No agent named "${name}" is defined.`,
				},
				settings: { subagentModel: "provider/default" },
			},
		);
		assert.deepEqual(await there.done, { status: "completed", value: "done: review it" });
		assert.deepEqual(there.runner.requests[0], {
			runId: there.run.id,
			askId: `ask-${agentKey({ name: "reviewer" })}-0`,
			agentKey: agentKey({ name: "reviewer" }),
			name: "reviewer",
			ordinal: 0,
			instructions: "review it",
			persona: "You review diffs.",
			model: "provider/reviewer",
			result: { kind: "text" },
			maxToolCalls: 5,
			mcp: true,
			sessionDir: join(there.dir, "sessions"),
			cwd: there.cwd,
			tools: ["read", "grep"],
			thinking: "high",
			trusted: false,
		});
		assert.deepEqual(there.run.agents[0], {
			key: agentKey({ name: "reviewer" }),
			name: "reviewer",
			persona: "You review diffs.",
			model: "provider/reviewer",
			definition: "/agents/reviewer.md",
			context: "fresh",
			asks: 1,
			state: "idle",
			sessionFile: `sessions/${agentKey({ name: "reviewer" })}.jsonl`,
		});
	});

	it("runs every subagent on the model the user chose for the run, over what the persona, a definition, and the settings name", async () => {
		const script = [
			'phase("review");',
			'const named = agent("named", { system: "You review.", model: "provider/persona" });',
			'const byFile = agent("reviewer");',
			'const plain = agent("plain", "You read.");',
			"return (await named.ask('one')) + (await byFile.ask('two')) + (await plain.ask('three'));",
		].join("\n");
		const definitions = {
			resolve: (name: string) =>
				name === "reviewer"
					? { systemPrompt: "You review diffs.", path: "/agents/reviewer.md", model: "provider/reviewer" }
					: undefined,
			notFound: (name: string) => `No agent named "${name}" is defined.`,
		};
		// Without the choice of the user, each subagent runs on what names its model, nearest first.
		const own = await startRun(script, {
			definitions,
			settings: { subagentModel: "provider/default" },
		});
		assert.deepEqual(await own.done, { status: "completed", value: "done: onedone: twodone: three" });
		assert.deepEqual(
			own.runner.requests.map((request) => request.model),
			["provider/persona", "provider/reviewer", "provider/default"],
		);
		// With it, every subagent runs on that model, and the ledger of the run says so.
		const chosen = await startRun(script, {
			definitions,
			settings: { subagentModel: "provider/default" },
			record: { options: { maxConcurrency: 5, subagentModel: "provider/default", modelOverride: "provider/chosen", mcp: false } },
		});
		assert.deepEqual(await chosen.done, { status: "completed", value: "done: onedone: twodone: three" });
		assert.deepEqual(
			chosen.runner.requests.map((request) => request.model),
			["provider/chosen", "provider/chosen", "provider/chosen"],
		);
		assert.deepEqual(
			chosen.run.agents.map((agent) => agent.model),
			["provider/chosen", "provider/chosen", "provider/chosen"],
		);
		assert.deepEqual(
			chosen.settled.map((ask) => ask.model),
			["provider/chosen", "provider/chosen", "provider/chosen"],
		);
	});

	it("thinks at the level the user chose for the run, over what a definition names, and keeps it as it was chosen", async () => {
		const script = [
			'phase("review");',
			'const byFile = agent("reviewer");',
			'const plain = agent("plain", "You read.");',
			"return (await byFile.ask('one')) + (await plain.ask('two'));",
		].join("\n");
		const definitions = {
			resolve: (name: string) =>
				name === "reviewer" ? { systemPrompt: "You review diffs.", path: "/agents/reviewer.md", thinking: "low" } : undefined,
			notFound: (name: string) => `No agent named "${name}" is defined.`,
		};
		// The session of the host thinks at medium, which is the default of a subagent that names none.
		const session = createDriverSession(DEFAULT_SETTINGS, { thinking: "medium" });
		// Without the choice of the user, a subagent thinks at the level its definition names, and one without a definition at the level of the session.
		const own = await startRun(script, { definitions, session });
		assert.deepEqual(await own.done, { status: "completed", value: "done: onedone: two" });
		assert.deepEqual(
			own.runner.requests.map((request) => [request.thinking, request.defaultThinking]),
			[
				["low", "medium"],
				[undefined, "medium"],
			],
		);
		// With it, every subagent is given the level as the user chose it: pi clamps it to the model where the subagent runs.
		const chosen = await startRun(script, {
			definitions,
			session,
			record: { options: { maxConcurrency: 5, thinkingOverride: "max", mcp: false } },
		});
		assert.deepEqual(await chosen.done, { status: "completed", value: "done: onedone: two" });
		assert.deepEqual(
			chosen.runner.requests.map((request) => [request.thinking, request.defaultThinking]),
			[
				["max", "medium"],
				["max", "medium"],
			],
		);
		assert.equal(chosen.run.options.thinkingOverride, "max");
	});
});

describe("a subagent that writes", () => {
	it("keeps the tail of what it writes as the status of its step, until a tool call replaces it", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("go");'].join("\n"),
		);
		h.runner.onAsk = () => undefined;
		const [ask] = await h.runner.started(1);
		ask.activity("bash npm test");
		ask.writing("thinking", "the retry path is only used once");
		await breathe();
		const step = h.run.steps[0];
		assert.deepEqual(step?.writing, { kind: "thinking", tail: "the retry path is only used once" });
		assert.equal(step?.activity, undefined, "the tool call that came before is behind the thought");

		ask.activity("read src/a.ts");
		await breathe();
		assert.equal(step?.writing, undefined, "a tool call ends the tail");
		assert.equal(step?.activity, "read src/a.ts");

		ask.writing("text", "done");
		await breathe();
		assert.deepEqual(step?.writing, { kind: "text", tail: "done" });
		ask.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: "done" });
	});

	it("leaves no tail of the attempt a pause ended, nor of the one the provider failed, on the attempt that follows", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("go");'].join("\n"),
			{ random: () => 0 },
		);
		h.runner.onAsk = () => undefined;
		const [ask] = await h.runner.started(1);
		ask.writing("thinking", "half a thought");
		await breathe();
		assert.deepEqual(h.run.steps[0]?.writing, { kind: "thinking", tail: "half a thought" });
		// A pause ends the child: the step says it is paused, and keeps no tail of the attempt it ended.
		await h.driver.pause(WORKER);
		await breathe();
		assert.equal(h.run.steps[0]?.state, "paused");
		assert.equal(h.run.steps[0]?.writing, undefined, "the tail a pause ended does not stay on the step");
		const restarting = h.runner.next();
		await h.driver.resume();
		const again = await restarting;
		await breathe();
		assert.equal(h.run.steps[0]?.state, "running");
		assert.equal(h.run.steps[0]?.writing, undefined, "the attempt after a pause starts with no tail");
		again.writing("text", "a new reply");
		await breathe();
		assert.deepEqual(h.run.steps[0]?.writing, { kind: "text", tail: "a new reply" });
		// The provider fails that attempt: the retry is another child, and shows no tail of the one before it.
		again.fail("Transient", "HTTP 429 Too Many Requests");
		await breathe();
		assert.equal(h.run.steps[0]?.state, "waiting-provider");
		const retrying = h.runner.next();
		await h.clock.advance(1_000);
		const retried = await retrying;
		await breathe();
		assert.equal(h.run.steps[0]?.state, "running");
		assert.equal(h.run.steps[0]?.writing, undefined, "the attempt after a transient failure starts with no tail");
		retried.say("done");
		assert.deepEqual(await h.done, { status: "completed", value: "done" });
	});
});

describe("what a run tells its listeners", () => {
	it("is the record itself, at most once every 100 ms, and always once at the end", async () => {
		const h = await startRun(
			[
				'phase("fan");',
				'const a = agent("anna", "You are Anna.");',
				'const b = agent("bruno", "You are Bruno.");',
				'const c = agent("carla", "You are Carla.");',
				'const all = await Promise.all([a.ask("one"), b.ask("two"), c.ask("three")]);',
				"return all;",
			].join("\n"),
		);
		h.runner.onAsk = () => undefined;
		const seen: Array<{ at: number; status: string }> = [];
		const batchesBefore = h.persisted;
		const stopListening = h.driver.onChange((record) => {
			assert.equal(record, h.run, "the listener is given the record itself, which it may read");
			seen.push({ at: h.clock.now(), status: record.status });
		});
		const all = await h.runner.started(3);
		await until(() => h.run.steps.length === 3, "the three steps to be recorded");
		assert.equal(seen.length, 0, "the changes since the listener was added wait for the window");
		await h.clock.advance(99);
		assert.equal(seen.length, 0, "not one call before the hundred milliseconds have passed");
		await h.clock.advance(1);
		assert.deepEqual(seen, [{ at: START + 100, status: "running" }], "a dozen changes since the listener was added are one call");
		for (const ask of all) ask.say("yes");
		assert.deepEqual(await h.done, { status: "completed", value: ["yes", "yes", "yes"] });
		assert.deepEqual(
			seen.map((batch) => batch.status),
			["running", "completed"],
			"the end of the run is told at once, whatever the window",
		);
		assert.equal(
			h.persisted - batchesBefore,
			seen.length,
			"the record is persisted with every change batch a listener is told of",
		);
		stopListening();
	});

	it("is nothing after the listener is removed, and a driver starts its run once", async () => {
		const h = await startRun(
			['phase("work");', 'const w = agent("worker", "You work.");', 'return await w.ask("go");'].join("\n"),
		);
		await h.done;
		let told = 0;
		const remove = h.driver.onChange(() => {
			told++;
		});
		remove();
		await h.driver.setConcurrency(1);
		await h.clock.advance(100);
		assert.equal(told, 0, "a listener that was removed hears nothing, though the record changed");
		await assert.rejects(h.driver.start(), /A driver starts its run once/);
	});
});

describe("a result that cannot reach the script", () => {
	it("ends the run as JournalError when the result cannot be written, and leaves it out of the journal so a resume runs the ask again", async () => {
		const h = await startRun(single);
		h.runner.onAsk = () => undefined;
		const ask = await h.runner.next();
		// The harness appends every result through its own wrapper; the test turns the wrapper against the ask alone.
		const append = h.journal.append.bind(h.journal);
		h.journal.append = (entry) =>
			entry.op === "ask" ? Promise.reject(new Error("ENOSPC: no space left on device")) : append(entry);
		ask.say("the answer");
		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "JournalError");
		assert.match(
			outcome.error?.message ?? "",
			/^The result of the ask at L3C\d+ could not be written to the journal: ENOSPC: no space left on device$/,
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase"],
			"the answer is nowhere in the journal: nothing the script may not have got is recorded",
		);
		assert.deepEqual(
			h.settled.map((ask) => ask.state),
			["cancelled"],
			"the ledger is told the ask was cancelled: the run ended before its result could be written",
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.state]),
			[["go", "cancelled"]],
		);
		assert.deepEqual([h.run.status, h.run.phaseStates.map((state) => state.state)], ["errored", ["failed"]]);
		assert.equal(h.clock.pending, 0);
	});

	it("ends the run as SandboxError when the sandbox refuses the result, after the result was written to the journal", async () => {
		const h = await startRun(single);
		h.runner.onAsk = () => undefined;
		const ask = await h.runner.next();
		const sandbox = (h.driver as unknown as { sandbox?: SandboxSession }).sandbox;
		assert.ok(sandbox, "the driver keeps the session of its sandbox");
		const deliver = sandbox.deliver.bind(sandbox);
		// The first result is the phase marker; the refusal is for the answer of the ask, which is result 2.
		sandbox.deliver = (seq, now, callId, outcome) => {
			if (seq >= 2) throw new Error("the result does not belong to this run");
			deliver(seq, now, callId, outcome);
		};
		ask.say("the answer");
		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "SandboxError");
		assert.match(
			outcome.error?.message ?? "",
			/^The sandbox refused result 2, the ask at L3C\d+: the result does not belong to this run$/,
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase", "ask"],
			"the answer was written first: the run stops rather than hand out a result the script already missed",
		);
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.state]),
			[["go", "done"]],
			"the ask itself finished; it is the hand-over to the script that failed",
		);
		assert.equal(h.clock.pending, 0);
	});
});

describe("a runner that throws instead of taking an ask", () => {
	it("settles the ask as AgentFailed the script can catch, and leaves nothing dangling: the next ask of the agent runs", async () => {
		const h = await startRun(
			[
				'phase("work");',
				'const w = agent("worker", "You work.");',
				'let first = "fine";',
				"try {",
				'\tawait w.ask("break");',
				"} catch (error) {",
				'\tfirst = (error as { code?: string }).code ?? "none";',
				"}",
				'const second = await w.ask("again");',
				"return [first, second];",
			].join("\n"),
		);
		h.runner.onAsk = (ask) => {
			if (ask.request.ordinal === 0) throw new Error("the runner is down");
			ask.say(`still: ${ask.request.instructions}`);
		};
		assert.deepEqual(await h.done, { status: "completed", value: ["AgentFailed", "still: again"] });
		assert.deepEqual(
			h.run.steps.map((step) => [step.label, step.state, step.error]),
			[
				["break", "failed", "The subagent could not be asked: the runner is down"],
				["again", "done", undefined],
			],
		);
		assert.deepEqual(
			h.settled.map((ask) => ask.state),
			["failed", "done"],
			"both asks settle: a throw is a failure the run records, not a hole in it",
		);
		assert.deepEqual(
			h.journal.entries.filter((entry) => entry.op === "ask").map((entry) => entry.outcome),
			[
				{ ok: false, code: "AgentFailed", message: "The subagent could not be asked: the runner is down" },
				{ ok: true, value: { value: "still: again" } },
			],
		);
		assert.deepEqual([h.run.agents[0]?.asks, h.run.agents[0]?.state], [2, "idle"]);
		assert.equal(h.run.spawns, 2);
		assert.equal(h.clock.pending, 0, "nothing is left waiting");
	});
});

describe("a resume of a run that holds a steer", () => {
	it("queues the recorded steer again on a replay, and delivers it exactly once, in order, to the next ask of the agent", async () => {
		const script = [
			'phase("work");',
			'const w = agent("worker", "You work.");',
			'const first = await w.steer("hurry");',
			'const done = await w.ask("job");',
			"return [first, done];",
		].join("\n");
		const before = await startRun(script);
		before.runner.onAsk = () => undefined;
		await before.runner.next();
		await until(() => before.journal.entries.some((entry) => entry.op === "steer"), "the steer to be journaled");
		assert.deepEqual(
			before.journal.entries.find((entry) => entry.op === "steer")?.outcome,
			{ ok: true, value: "queued" },
			"the ask was not on its turn yet, so the message waited",
		);
		await before.driver.stop("user");
		assert.deepEqual(await before.done, { status: "stopped", stopReason: "user" });

		const after = await startRun(script, { run: before.run, replay: true });
		after.runner.onAsk = () => undefined;
		const job = await after.runner.next();
		job.activity("read src");
		await until(() => after.runner.steers.length === 1, "the held steer to reach the ask once it is on its turn");
		assert.deepEqual(
			after.runner.steers,
			[{ askId: job.request.askId, message: "hurry", mode: "steer" }],
			"the message the stopped run held is the message the resumed run delivers, to the ask that runs now",
		);
		job.activity("bash npm test");
		await breathe();
		assert.equal(after.runner.steers.length, 1, "the steer is delivered exactly once");
		job.say("job done");
		assert.deepEqual(await after.done, { status: "completed", value: ["queued", "job done"] });
		// The entries of a replayed journal are read back from the file, so the test compares what a line holds, not the object in memory.
		const asRecorded = (entries: JournalEntry[]) =>
			entries.map((entry) => [entry.seq, entry.op, entry.key, entry.now, entry.outcome]);
		assert.deepEqual(
			asRecorded(after.journal.entries.slice(0, before.journal.entries.length)),
			asRecorded(before.journal.entries),
			"a replayed result is delivered as it was recorded, not appended again",
		);
		assert.deepEqual(
			after.journal.entries.slice(before.journal.entries.length).map((entry) => [entry.seq, entry.op]),
			[[before.journal.entries.length + 1, "ask"]],
			"only the ask that ran again is appended, without a gap",
		);
	});

	it("does not queue again a recorded steer that an ask of the agent took before the run stopped: its replay delivers nothing twice", async () => {
		const script = [
			'phase("work");',
			'const w = agent("worker", "You work.");',
			'const first = await w.steer("hurry");',
			'const one = await w.ask("one");',
			'const two = await w.ask("two");',
			"return [first, one, two];",
		].join("\n");
		const before = await startRun(script);
		before.runner.onAsk = (ask) => {
			ask.activity("bash npm test");
			if (ask.request.instructions === "one") ask.say("first job");
		};
		await before.runner.started(2);
		assert.deepEqual(
			before.runner.steers.map((steer) => [steer.askId, steer.message]),
			[[before.runner.asks[0]?.request.askId, "hurry"]],
			"the first ask took the steer the script had queued before it",
		);
		await until(() => before.journal.entries.filter((entry) => entry.op === "ask").length === 1, "the first ask to be journaled");
		await before.driver.stop("user");
		assert.deepEqual(await before.done, { status: "stopped", stopReason: "user" });

		const after = await startRun(script, { run: before.run, replay: true });
		after.runner.onAsk = (ask) => {
			ask.activity("read src");
		};
		const job = await after.runner.next();
		assert.equal(job.request.instructions, "two", "the first ask is answered from the journal");
		job.activity("bash npm test");
		await breathe();
		assert.deepEqual(after.runner.steers, [], "the ask that took the steer is replayed, so the message is not handed out again");
		job.say("second job");
		assert.deepEqual(await after.done, { status: "completed", value: ["queued", "first job", "second job"] });
	});
});

describe("a run that cannot start", () => {
	it("settles errored at once when the record handed to the sandbox cannot be written, before any ask goes out", async () => {
		const before = await startRun(single);
		assert.equal((await before.done).status, "completed");
		// The record the sandbox reads names the run this one continues; a record with no JSON cannot be written
		// into the sandbox, and that is an error of the run, not one the script could catch. The attempt
		// opens a journal of its own, so that the journal a run continues is not what stops it here.
		const resumed = await startRun(single, {
			run: { ...before.run, resumedFrom: 1n as unknown as string, effectivePath: join(before.dir, "again", "effective.ts") },
		});
		const outcome = await resumed.done;
		assert.deepEqual(outcome, {
			status: "errored",
			error: { name: "TypeError", message: "Do not know how to serialize a BigInt" },
		});
		assert.equal(resumed.run.status, "errored");
		assert.deepEqual(resumed.run.error, outcome.error);
		assert.deepEqual(resumed.runner.asked, [], "no subagent is started");
		assert.equal(resumed.clock.pending, 0);
	});

	it("settles errored at once when the journal it is handed already holds entries and replay was not asked for", async () => {
		const before = await startRun(single);
		before.runner.onAsk = () => undefined;
		const go = await before.runner.next();
		go.say("first");
		assert.deepEqual(await before.done, { status: "completed", value: "first" });
		const held = before.journal.entries.length;
		assert.ok(held > 0, "the first run wrote its results to the journal");

		// The same journal, started again without a replay: the results would be numbered from 1 where
		// the journal continues, so the script would wait for results that never come.
		const resumed = await startRun(single, { run: before.run });
		const outcome = await resumed.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "JournalError");
		assert.match(
			outcome.error?.message ?? "",
			new RegExp(
				`^The journal at .* already holds ${held} entries, and the run was started without a replay: .* A run whose journal holds entries is a resume: start it with replay\\.$`,
			),
		);
		assert.equal(resumed.run.status, "errored");
		assert.deepEqual(resumed.run.error, outcome.error);
		assert.deepEqual(resumed.runner.asked, [], "no subagent is started");
		assert.deepEqual(
			resumed.journal.entries.map((entry) => [entry.seq, entry.op]),
			before.journal.entries.map((entry) => [entry.seq, entry.op]),
			"nothing is appended: the journal stays what a resume with a replay would read",
		);
		assert.equal(resumed.clock.pending, 0);
	});

	it("runs again over the same journal when replay is asked for, delivering what it recorded and nothing else", async () => {
		const script = single;
		const before = await startRun(script);
		before.runner.onAsk = () => undefined;
		const go = await before.runner.next();
		go.say("first");
		assert.deepEqual(await before.done, { status: "completed", value: "first" });

		const after = await startRun(script, { run: before.run, replay: true });
		assert.deepEqual(
			await after.done,
			{ status: "completed", value: "first" },
			"the recorded result is delivered as it was recorded",
		);
		assert.deepEqual(after.runner.asked, [], "the journal answers the script: no subagent runs again");
		// The entries of a replayed journal are read back from the file, so the test compares what a line holds, not the object in memory.
		const asRecorded = (entries: JournalEntry[]) =>
			entries.map((entry) => [entry.seq, entry.op, entry.key, entry.now, entry.outcome]);
		assert.deepEqual(
			asRecorded(after.journal.entries),
			asRecorded(before.journal.entries),
			"nothing is appended: the journal was drained, and the run needed nothing live",
		);
		assert.equal(after.clock.pending, 0);
	});
});

describe("a pause of one agent that has two asks in flight", () => {
	/** Two asks of one agent, started together, each with a limit of its own. */
	const pair = [
		'phase("work");',
		'const w = agent("worker", { system: "You work.", timeoutMs: 10_000 });',
		'return await Promise.all([w.ask("one"), w.ask("two")]);',
	].join("\n");

	it("holds both asks without a child running for either, and the resume starts them again with their budgets intact", async () => {
		const h = await startRun(pair);
		h.runner.onAsk = () => undefined;
		await h.runner.started(1);
		await h.clock.advance(4_000);
		await h.driver.pause(WORKER);
		assert.equal(h.run.status, "running", "pausing one agent does not pause the run");
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["paused"],
			"the ask that was going on is paused, and the one that waits for the agent stays out of the record",
		);
		// A whole minute with the agent paused: no ask of it starts again, whatever the clock does.
		await h.clock.advance(60_000);
		assert.equal(h.runner.asks.length, 1, "no ask of the agent starts again while it is paused");
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["paused"],
			"the ask stays paused through the clock",
		);
		assert.equal(h.run.status, "running", "the run stays running the whole time");
		assert.deepEqual(h.settled, [], "nothing settled while the agent was paused");
		// On the resume the ask starts again on the same session, told where it left off, with what is
		// left of its limit: the minute the agent was paused is no time of the ask.
		const restarting = h.runner.next();
		await h.driver.resume();
		const again = await restarting;
		assert.equal(again.request.timeoutMs, 6_000, "the paused minute did not consume the budget of the ask");
		assert.match(
			again.request.instructions,
			/The previous attempt at this task was paused\. Continue from where you left off\.$/,
		);
		again.say("one");
		// The ask that waited for the agent starts after the first is done, with the whole of its own limit.
		const second = await h.runner.next();
		assert.equal(second.request.instructions, "two");
		assert.equal(second.request.timeoutMs, 10_000, "the ask that never started keeps the whole of its limit");
		second.say("two");
		assert.deepEqual(await h.done, { status: "completed", value: ["one", "two"] });
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["done", "done"],
		);
	});
});

describe("a pause of one agent whose ask waits for a slot", () => {
	/** Two asks of two agents, started together, where the run holds one ask in flight at a time. */
	const pair = [
		'phase("work");',
		'const a = agent("anna", "You are Anna.");',
		'const b = agent("bruno", { system: "You are Bruno.", timeoutMs: 10_000 });',
		'return await Promise.all([a.ask("one"), b.ask("two")]);',
	].join("\n");

	it("reaches the ask that waits for a slot: it is not admitted while its agent is paused, and the resume runs it with its budget intact", async () => {
		const h = await startRun(pair, { maxConcurrency: 1 });
		h.runner.onAsk = () => undefined;
		const first = (await h.runner.started(1))[0];
		assert.ok(first);
		assert.equal(first.request.instructions, "one");
		await until(
			() => h.run.steps.length === 2 && h.run.steps[1]?.state === "queued",
			"the ask of bruno to wait for the slot of the run",
		);
		await h.driver.pause(BRUNO);
		assert.equal(h.run.status, "running", "pausing one agent does not pause the run");
		assert.deepEqual(
			h.run.steps.map((step) => [step.agent, step.state]),
			[
				["anna", "running"],
				["bruno", "paused"],
			],
			"the ask that waits for a slot is paused with its agent, not left to be admitted",
		);
		assert.deepEqual(
			h.run.agents.map((agent) => [agent.name, agent.state]),
			[
				["anna", "running"],
				["bruno", "paused"],
			],
		);
		// Anna is done and her slot frees: the ask of the paused agent must not take it.
		first.say("one");
		await until(() => h.journal.entries.some((entry) => entry.op === "ask"), "the answer of anna to be journaled");
		await h.clock.advance(60_000);
		assert.equal(h.runner.asks.length, 1, "no ask of the paused agent starts, though a slot was free");
		assert.deepEqual(
			h.run.steps.map((step) => [step.agent, step.state]),
			[
				["anna", "done"],
				["bruno", "paused"],
			],
		);
		assert.equal(h.run.spawns, 1, "the ask of the paused agent was never counted as spawned");
		assert.equal(
			(h.run.steps[1] as unknown as { activeMs?: number }).activeMs,
			0,
			"no time runs for an ask that has not started",
		);
		// On the resume the ask is queued again, starts as it is, and keeps the whole of its limit.
		const starting = h.runner.next();
		await h.driver.resume();
		const second = await starting;
		assert.equal(second.request.instructions, "two", "an ask that never started is not told of a paused attempt");
		assert.equal(second.request.timeoutMs, 10_000, "the paused wait did not consume any of the budget of the ask");
		assert.equal(second.request.askId, `ask-${BRUNO}-0`, "the ask keeps its identity");
		second.say("two");
		assert.deepEqual(await h.done, { status: "completed", value: ["one", "two"] });
		assert.deepEqual(
			h.run.steps.map((step) => step.state),
			["done", "done"],
		);
		assert.equal(h.run.spawns, 2, "the ask that started on the resume is one spawn, as any ask is");
	});

	it("leaves nothing behind when the run stops while the ask of a paused agent sits held", async () => {
		const h = await startRun(pair, { maxConcurrency: 1 });
		h.runner.onAsk = () => undefined;
		const first = (await h.runner.started(1))[0];
		assert.ok(first);
		await until(
			() => h.run.steps.length === 2 && h.run.steps[1]?.state === "queued",
			"the ask of bruno to wait for the slot of the run",
		);
		await h.driver.pause(BRUNO);
		first.say("one");
		await until(() => h.journal.entries.some((entry) => entry.op === "ask"), "the answer of anna to be journaled");
		await h.clock.advance(1_000);
		assert.deepEqual(
			h.run.steps.map((step) => [step.agent, step.state]),
			[
				["anna", "done"],
				["bruno", "paused"],
			],
			"the ask of bruno refused the slot that freed and holds on the gate of its pause",
		);
		await h.driver.stop("user");
		assert.deepEqual(await h.done, { status: "stopped", stopReason: "user" });
		assert.deepEqual(
			h.run.steps.map((step) => [step.agent, step.state]),
			[
				["anna", "done"],
				["bruno", "cancelled"],
			],
		);
		assert.deepEqual(
			h.settled.map((ask) => [ask.agentKey, ask.state]),
			[
				[agentKey({ name: "anna" }), "done"],
				[BRUNO, "cancelled"],
			],
			"the held ask is reported as cancelled, like any ask the run ended",
		);
		assert.deepEqual(
			h.journal.entries.map((entry) => entry.op),
			["phase", "ask"],
			"the held ask left nothing in the journal",
		);
		assert.equal(h.clock.pending, 0, "nothing is left waiting: the gate the ask held opened");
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
