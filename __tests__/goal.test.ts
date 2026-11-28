import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";

import { compileScript } from "../compiler/index.ts";
import type { CompiledScript } from "../compiler/types.ts";
import {
	MAX_GOAL_CHARS,
	MAX_GOAL_ROUNDS,
	MAX_PLAN_CRITERIA,
	MAX_PLAN_TASKS,
	registerGoalCommand,
	synthesizeGoalScript,
} from "../goal.ts";
import { commandOutputFor } from "../notify.ts";
import { sha256Hex } from "../runtime/keys.ts";
import { DEFAULT_SETTINGS, parseSettings, type WorkflowSettings } from "../settings.ts";
import type { Engine } from "../tools.ts";
import { type FakeAsk, type Harness, startRun, stopEverything } from "./fixtures/driver-harness.ts";

/** A goal of the fixtures, long enough to be one and short enough to read in an assertion. */
const GOAL = "Make the coupon test pass, and keep the changelog honest.";

/** A goal that holds everything that could end a literal or start an expression in a script. */
const HOSTILE = [
	"Fix the \"double\" and the 'single' quotes, then the `backtick`.",
	`A placeholder \${braces} and a lone brace { and } and a backslash \\ and a tab \t.`,
	"A line that ends with a backslash \\",
	"\u2028 and \u2029 inside a line",
	"and a comment end */ and </script> and a slash /",
].join("\n");

/** The phases every goal script has, and the one the fix loop adds. */
const PHASES = ["Plan the work", "Carry out the tasks", "Verify the criteria"];
const FIX_PHASE = "Fix what failed";

/** The rounds the command reads from the fake settings of the session. */
const SETTINGS_ROUNDS = 5;

/** What the planner of the fixtures returns: two tasks and the two criteria they are judged by. */
const PLAN = {
	tasks: [
		{ title: "Write the coupon module.", detail: "Create src/coupon.ts with the discount function." },
		{ title: "Test the discount.", detail: "Add a test that makes the discount check pass." },
	],
	criteria: [
		{ name: "coupon module", check: "src/coupon.ts exists and names the discount." },
		{ name: "tests pass", check: "npm test exits 0." },
	],
};

/** The verdict of a verifier that saw proof of every criterion. */
function passingVerdict(): { pass: boolean; results: { name: string; pass: boolean; evidence: string }[] } {
	return {
		pass: true,
		results: PLAN.criteria.map((criterion, index) => ({ name: criterion.name, pass: true, evidence: `saw proof ${index}` })),
	};
}

/** The verdict of a verifier that saw the first criterion hold and the second fail. */
function failingVerdict(): { pass: boolean; results: { name: string; pass: boolean; evidence: string }[] } {
	return {
		pass: false,
		results: [
			{ name: PLAN.criteria[0]?.name ?? "", pass: true, evidence: "saw proof 0" },
			{ name: PLAN.criteria[1]?.name ?? "", pass: false, evidence: "npm test failed with 2 failures" },
		],
	};
}

/** Compiles a script that must pass; otherwise the assertion names the diagnostics. */
async function compiled(text: string): Promise<CompiledScript> {
	const result = await compileScript({ text, path: "/virtual/goal.ts" }, "run");
	assert.ok(result.ok, `the goal script did not compile: ${JSON.stringify(result.ok ? undefined : result.diagnostics)}`);
	return result.script;
}

/** One call the stand-in for the engine received. */
interface Call {
	method: string;
	args: unknown[];
}

/** What the stand-in for the engine answers a method with: a value, or a function of its arguments. */
type Answers = Record<string, unknown>;

/** The mode a session runs in. */
type Mode = ExtensionCommandContext["mode"];

/** A hand-written stand-in for the `pi` object an extension receives, which records what it is given. */
function fakePi(settings: Partial<WorkflowSettings> = {}, withGetSettings = true) {
	const commands: { name: string; options: Omit<RegisteredCommand, "name" | "sourceInfo"> }[] = [];
	const entries: { customType: string; data: unknown }[] = [];
	return {
		commands,
		entries,
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			commands.push({ name, options });
		},
		appendEntry(customType: string, data?: unknown): void {
			entries.push({ customType, data });
		},
		sendMessage(): void {
			throw new Error("what a command prints must never reach the model of the session");
		},
		...(withGetSettings ? { getSettings: (): unknown => ({ subflow: settings }) } : {}),
	};
}

/** A stand-in for the engine that records `createWorkflow` and answers it as `answers` says. */
function fakeEngine(answers: Answers = {}) {
	const calls: Call[] = [];
	const engine = {
		createWorkflow: (...args: unknown[]): unknown => {
			calls.push({ method: "createWorkflow", args });
			const programmed = answers.createWorkflow;
			if (typeof programmed === "function") return (programmed as (...values: unknown[]) => unknown)(...args);
			if (programmed !== undefined) return programmed;
			throw new Error("The stand-in for the engine was not told what to answer createWorkflow.");
		},
	};
	return { engine: engine as Engine, calls };
}

/** Registers `/goal` on the stand-ins. What it prints is collected instead of reaching the user. */
function setup(answers: Answers = {}, settings: Partial<WorkflowSettings> = {}, withGetSettings = true) {
	const fake = fakePi(settings, withGetSettings);
	const { engine, calls } = fakeEngine(answers);
	const printed: string[][] = [];
	const written: string[] = [];
	registerGoalCommand(fake as unknown as ExtensionAPI, engine, (pi, lines, mode) =>
		commandOutputFor(pi, lines, mode, (text) => {
			printed.push(lines as string[]);
			written.push(text);
		}),
	);
	const command = fake.commands.find((registered) => registered.name === "goal");
	assert.ok(command !== undefined, "/goal was not registered");
	/** Runs `/goal` with its arguments in a mode, as pi does; in the terminal UI unless a test says otherwise. */
	const run = (args: string, mode: Mode = "tui"): Promise<void> =>
		Promise.resolve(command.options.handler(args, { mode } as ExtensionCommandContext));
	/** What the command appended as one entry. */
	const entries = (): string[][] => fake.entries.map((entry) => (entry.data as { lines: string[] }).lines);
	return { fake, engine, calls, run, entries, printed, written };
}

describe("synthesizeGoalScript", () => {
	it("writes the phases of a goal run, and the script compiles for the bounds 1, 2, and 8", async () => {
		for (const rounds of [1, 2, 8]) {
			const text = synthesizeGoalScript(GOAL, rounds);
			for (const phase of PHASES) assert.ok(text.includes(`phase("${phase}")`), `${rounds}: ${phase}`);
			// The loop bound is the literal the run was started with, and a bound of 1 writes no fix phase at all.
			if (rounds === 1) {
				assert.ok(!text.includes(`phase("${FIX_PHASE}")`), text);
				assert.ok(!text.includes("while ("), text);
			} else {
				assert.ok(text.includes(`phase("${FIX_PHASE}")`), text);
				assert.ok(text.includes(`round < ${rounds}`), text);
			}

			const script = await compiled(text);
			assert.equal(script.holes.length, 0);
			const names = script.phases.map((phase) => phase.name);
			assert.deepEqual(names.slice(0, PHASES.length), PHASES, String(rounds));
			// The verifier's one ask site is reused by every round; the fix phase adds the worker's fix ask.
			assert.equal(script.askCount, rounds === 1 ? 3 : 4, String(rounds));
			assert.deepEqual(script.agentNames, ["planner", "worker", "verifier"], String(rounds));
			assert.ok(Object.keys(script.schemas).length >= 2, "the plan and the verdict are typed answers");
		}
	});

	it("rejects an empty goal and a bound outside 1 to 8", () => {
		assert.throws(() => synthesizeGoalScript("", 3), /needs a goal/);
		assert.throws(() => synthesizeGoalScript("   \t ", 3), /needs a goal/);
		for (const rounds of [0, -1, 9, 2.5, Number.NaN]) {
			assert.throws(() => synthesizeGoalScript(GOAL, rounds), /whole number from 1 to 8/, String(rounds));
		}
	});

	it("gives the planner, the worker, and the verifier personas of their own, so no definition files are needed", () => {
		const text = synthesizeGoalScript(GOAL, 3);
		assert.ok(text.includes('const planner = agent("planner", { system: '), text);
		assert.ok(text.includes('const worker = agent("worker", { system: '), text);
		assert.ok(text.includes('const verifier = agent("verifier", { system: '), text);
		// The bounds the planner is told are the constants the run keeps the plan to.
		assert.ok(
			text.includes(`Write at most ${MAX_PLAN_TASKS} concrete tasks and at most ${MAX_PLAN_CRITERIA} acceptance criteria.`),
			text,
		);
		assert.match(text, /objectively checkable/);
		assert.match(text, /do not run git commit/);
	});

	it("keeps quotes, backticks, placeholders, backslashes, and line breaks of a goal as data", async () => {
		const text = synthesizeGoalScript(HOSTILE, 3);
		// The goal enters the script as one JSON string literal, on a line of its own, with the two
		// line separators of Unicode escaped as the idiom escapes them.
		const literal = JSON.stringify(HOSTILE).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
		assert.ok(text.includes(`const goal = ${literal};`), text);

		const script = await compiled(text);
		assert.equal(script.holes.length, 0);
	});

	it("says what the run is in one comment", () => {
		const text = synthesizeGoalScript(GOAL, 3);
		assert.match(
			text,
			/^\/\/ A goal run synthesized by \/goal: plan, execute, verify, fix until the criteria pass or the rounds run out\.\n/,
		);
	});
});

describe("registerGoalCommand", () => {
	it("registers /goal once, with a description that names it", () => {
		const { fake } = setup();
		assert.deepEqual(
			fake.commands.map((command) => command.name),
			["goal"],
		);
		assert.match(fake.commands[0]?.options.description ?? "", /\/goal <goal text>/);
	});

	it("prints the usage for no arguments and for help, and calls nothing", async () => {
		for (const args of ["", "   ", "help"]) {
			const { run, entries, calls } = setup();
			await run(args);
			assert.deepEqual(calls, [], JSON.stringify(args));
			const lines = entries()[0] ?? [];
			assert.equal(lines[0], "Usage:", args);
			assert.ok(
				lines.some((line) => line.startsWith("/goal <goal text>")),
				args,
			);
			assert.ok(
				lines.some((line) => line.includes("subflow.goalMaxRounds")),
				args,
			);
			// The default and the range the usage names come from the settings, where the one copy lives.
			assert.ok(
				lines.some((line) => line.includes(`(${DEFAULT_SETTINGS.goalMaxRounds} by default, 1 to ${MAX_GOAL_ROUNDS})`)),
				args,
			);
			assert.ok(
				lines.some((line) => line.includes("approval")),
				args,
			);
		}
	});

	it("refuses to start a run where no user can approve the plan", async () => {
		const printed = setup({ createWorkflow: { ok: true, data: { runId: "wf-0123456789ab", status: "running" } } });
		await printed.run(GOAL, "print");
		assert.deepEqual(printed.calls, [], "print mode");
		assert.deepEqual(printed.entries(), [], "print mode appends no entry");
		assert.match(printed.written[0] ?? "", /^✗ \/goal needs an interactive session/);

		const streamed = setup({ createWorkflow: { ok: true, data: { runId: "wf-0123456789ab", status: "running" } } });
		await streamed.run(GOAL, "json");
		assert.deepEqual(streamed.calls, [], "json mode");
		assert.match(streamed.entries()[0]?.[0] ?? "", /^✗ \/goal needs an interactive session/);
	});

	it("synthesizes the script, starts the run through the engine with the rounds of the settings, and prints the run", async () => {
		const { run, entries, calls } = setup(
			{ createWorkflow: { ok: true, data: { runId: "wf-4c1a9b7e2d30", status: "running" } } },
			{
				goalMaxRounds: SETTINGS_ROUNDS,
			},
		);
		await run(`  ${GOAL}  `);
		assert.deepEqual(calls, [
			{
				method: "createWorkflow",
				args: [
					{
						name: `goal-${sha256Hex(GOAL).slice(0, 8)}`,
						origin: { kind: "script", text: synthesizeGoalScript(GOAL, SETTINGS_ROUNDS) },
					},
				],
			},
		]);
		assert.match(calls[0]?.args[0]?.name as string, /^goal-[0-9a-f]{8}$/);
		assert.deepEqual(entries(), [["✓ Run wf-4c1a9b7e2d30 is running.", `Goal: ${GOAL}`]]);
	});

	it("reads the rounds from pi's settings, and the defaults where pi has none", async () => {
		const without = setup({ createWorkflow: { ok: true, data: { runId: "wf-0123456789ab", status: "running" } } }, {}, false);
		await without.run(GOAL);
		const defaults = (without.calls[0]?.args[0] as { origin?: { text?: string } } | undefined)?.origin?.text;
		assert.deepEqual(defaults, synthesizeGoalScript(GOAL, DEFAULT_SETTINGS.goalMaxRounds));

		const withRounds = setup(
			{ createWorkflow: { ok: true, data: { runId: "wf-0123456789ab", status: "running" } } },
			{
				goalMaxRounds: 1,
			},
		);
		await withRounds.run(GOAL);
		const rounds = (withRounds.calls[0]?.args[0] as { origin?: { text?: string } } | undefined)?.origin?.text;
		assert.deepEqual(rounds, synthesizeGoalScript(GOAL, 1));
	});

	it("prints the refusal of the engine as one failing line", async () => {
		const { run, entries } = setup({
			createWorkflow: { ok: false, code: "diagnostics", message: "The script does not typecheck: 1 problem(s)." },
		});
		await run(GOAL);
		assert.deepEqual(entries(), [["✗ diagnostics: The script does not typecheck: 1 problem(s)."]]);
	});

	it("prints what the handler throws as a failing line, and reaches nobody else", async () => {
		const { run, entries, fake } = setup({
			createWorkflow: (): never => {
				throw new Error("the store is gone");
			},
		});
		await run(GOAL);
		assert.deepEqual(entries(), [["✗ /goal failed: the store is gone"]]);
		assert.deepEqual(
			fake.entries.map((entry) => entry.customType),
			["pi-subflow-output"],
		);
	});

	it("refuses a goal over the cap with one failing line, and starts nothing", async () => {
		const { run, entries, calls } = setup();
		await run("word ".repeat(Math.ceil((MAX_GOAL_CHARS + 1) / 5)));
		assert.deepEqual(calls, [], "no run was started");
		const lines = entries()[0] ?? [];
		assert.equal(lines.length, 1, JSON.stringify(lines));
		assert.match(lines[0] ?? "", /^✗ The goal is \d+ characters, over the cap of 4000/);
	});

	it("takes a goal of exactly the cap, counting UTF-16 code units the way .length does", async () => {
		const { run, calls } = setup({ createWorkflow: { ok: true, data: { runId: "wf-0123456789ab", status: "running" } } });
		await run("a".repeat(MAX_GOAL_CHARS));
		assert.equal(calls.length, 1, "4000 characters start a run");

		// 2000 emoji outside the BMP are 4000 code units: at the cap, and taken on purpose.
		const emoji = "\u{1F536}".repeat(MAX_GOAL_CHARS / 2);
		assert.equal(emoji.length, MAX_GOAL_CHARS);
		await run(emoji);
		assert.equal(calls.length, 2, "4000 code units of emoji start a run too");
	});

	it("refuses a goal one character over the cap, and names both numbers", async () => {
		const { run, entries, calls } = setup();
		await run(`${"a".repeat(MAX_GOAL_CHARS)}!`);
		assert.deepEqual(calls, [], "no run was started");
		assert.match(entries()[0]?.[0] ?? "", /^✗ The goal is 4001 characters, over the cap of 4000/);
	});

	it("starts the run with the bound the settings are clamped to: 99 rounds plan a run of at most 8", async () => {
		const { run, calls } = setup(
			{ createWorkflow: { ok: true, data: { runId: "wf-0123456789ab", status: "running" } } },
			{ goalMaxRounds: 99 },
		);
		await run(GOAL);
		const text = (calls[0]?.args[0] as { origin?: { text?: string } } | undefined)?.origin?.text ?? "";
		// The settings are clamped before the script is written from them, so the loop is bounded by the cap.
		assert.deepEqual(parseSettings({ goalMaxRounds: 99 }).settings.goalMaxRounds, MAX_GOAL_ROUNDS);
		assert.deepEqual(text, synthesizeGoalScript(GOAL, MAX_GOAL_ROUNDS));
		assert.ok(text.includes("round < 8"), text.slice(0, 400));
	});

	it("echoes the goal it captured, so a flag-looking goal is seen for what it is", async () => {
		const { run, entries, calls } = setup({
			createWorkflow: { ok: true, data: { runId: "wf-0123456789ab", status: "running" } },
		});
		await run("--rounds 5 make the tests pass");
		assert.equal(calls.length, 1, "the goal runs as goal text, flags and all");
		assert.deepEqual(entries(), [["✓ Run wf-0123456789ab is running.", "Goal: --rounds 5 make the tests pass"]]);
	});

	it("echoes a multi-line goal as its first line, with the rest counted", async () => {
		const { run, entries } = setup({
			createWorkflow: { ok: true, data: { runId: "wf-0123456789ab", status: "running" } },
		});
		await run("fix the bug\nthen the docs\nand the changelog");
		assert.deepEqual(entries()[0]?.[1], "Goal: fix the bug (+2 more lines)");
	});
});

describe("the script of a goal run", () => {
	after(async () => {
		await stopEverything();
	});

	/** Feeds a goal run: the plan, the answers of the two tasks, then one value for every later ask, in order. */
	function feed(
		harness: Harness,
		afterTasks: (ask: { json: (value: unknown) => void; say: (text: string) => void }) => unknown,
	): void {
		let seen = 0;
		harness.runner.onAsk = (ask) => {
			seen += 1;
			if (seen === 1) {
				ask.json(PLAN);
				return;
			}
			if (seen <= 1 + PLAN.tasks.length) {
				ask.say(`done step ${seen}`);
				return;
			}
			const answer = afterTasks(ask);
			if (answer !== undefined) ask.json(answer);
		};
	}

	it("delivers when the verifier passes the first round: the run completes, and the goal report is the primary artifact", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		feed(h, () => passingVerdict());

		const outcome = await h.done;
		assert.deepEqual(outcome, {
			status: "completed",
			value: { delivered: true, rounds: 1, criteria: passingVerdict().results },
		});
		assert.deepEqual(
			h.runner.asks.map((ask) => ask.request.name),
			["planner", "worker", "worker", "verifier"],
		);
		// The verdicts are reported one by one, and the verdict table is the primary markdown artifact of the run.
		assert.deepEqual(
			h.run.reports.map((report) => report.item),
			passingVerdict().results,
		);
		const artifact = h.run.artifacts.find((candidate) => candidate.id === "goal-report");
		assert.ok(artifact !== undefined, "the goal report was published");
		assert.equal(artifact.primary, true);
		const table = await readFile(join(h.dir, "artifacts", "goal-report", "v1.md"), "utf8");
		assert.match(table, /\| Criterion \| Verdict \| Evidence \|/);
		for (const criterion of PLAN.criteria) assert.ok(table.includes(criterion.name), table);
		assert.match(table, /Delivered after 1 round of checks/);
	});

	it("fixes and verifies again when the first round fails: a fix ask goes between the two verifier asks, and the run completes in round 2", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		let verifierAsks = 0;
		let fixAskSeen: string | undefined;
		feed(h, () => {
			verifierAsks += 1;
			return verifierAsks === 1 ? failingVerdict() : passingVerdict();
		});
		void (async () => {
			// The asks start one after another: the fifth is the fix, between the two verifier asks.
			for (let index = 0; index < 5; index += 1) {
				const ask = await h.runner.next();
				if (index === 4) fixAskSeen = ask.request.instructions;
			}
		})();

		const outcome = await h.done;
		assert.equal(outcome.status, "completed");
		assert.deepEqual(outcome.value, { delivered: true, rounds: 2, criteria: passingVerdict().results });
		assert.deepEqual(
			h.runner.asks.map((ask) => ask.request.name),
			["planner", "worker", "worker", "verifier", "worker", "verifier"],
		);
		// The fix is asked about the failed criteria, with the evidence against them, and about nothing else.
		assert.ok(fixAskSeen !== undefined, "the fix ask started");
		assert.ok(fixAskSeen.includes("tests pass"), fixAskSeen);
		assert.ok(fixAskSeen.includes("npm test failed with 2 failures"), fixAskSeen);
		assert.ok(!fixAskSeen.includes("coupon module"), fixAskSeen);
		// One publication of the goal report, at the end.
		assert.deepEqual(
			h.run.artifacts.map((artifact) => [artifact.id, artifact.version]),
			[["goal-report", 1]],
		);
	});

	it("fails loudly when the criteria never pass: the run errors with AcceptanceFailed, and the goal report is published first", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		feed(h, () => failingVerdict());

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		// The error names each unmet criterion with its evidence summary, and says how many rounds were spent.
		assert.match(outcome.error?.message ?? "", /1 of 2 criteria are unmet after 3 rounds/);
		assert.match(outcome.error?.message ?? "", /"tests pass" \(npm test failed with 2 failures\)/);
		assert.equal(outcome.value, undefined);
		// The verdict report was published before the throw: one verdict per criterion, then what is unmet.
		assert.deepEqual(
			h.run.reports.slice(0, 2).map((report) => report.item),
			failingVerdict().results,
		);
		assert.deepEqual(h.run.reports[2]?.item, {
			unmet: [{ name: "tests pass", evidence: "npm test failed with 2 failures" }],
		});
		const artifact = h.run.artifacts.find((candidate) => candidate.id === "goal-report");
		assert.ok(artifact !== undefined, "the goal report was published");
		assert.equal(artifact.primary, true);
		// Three rounds of checks, with a fix between them: plan, two tasks, verify, fix, verify, fix, verify.
		assert.equal(h.runner.asks.length, 8);
		assert.deepEqual(
			h.runner.asks.map((ask) => ask.request.name),
			["planner", "worker", "worker", "verifier", "worker", "verifier", "worker", "verifier"],
		);
	});

	it("carries a goal that holds everything that could end a literal as data, and asks the planner about it alone", async () => {
		const h = await startRun(synthesizeGoalScript(HOSTILE, 2));
		feed(h, () => passingVerdict());

		const outcome = await h.done;
		assert.equal(outcome.status, "completed");
		// The goal reaches the planner as it came in, and no other ask carries it.
		const [planner] = h.runner.asks;
		assert.ok(planner?.request.instructions.includes(`The goal of this run:\n${JSON.stringify(HOSTILE)}`), "the goal as JSON");
		assert.ok(
			h.runner.asks.slice(1).every((ask) => !ask.request.instructions.includes(HOSTILE)),
			"the rest of the run reads the plan, not the goal",
		);
	});

	it("keeps the verdict trail when the fix round itself fails: the error names the fix, and the goal report is published first", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		let seen = 0;
		h.runner.onAsk = (ask) => {
			seen += 1;
			if (seen === 1) {
				ask.json(PLAN);
				return;
			}
			if (seen <= 1 + PLAN.tasks.length) {
				ask.say(`done step ${seen}`);
				return;
			}
			// The first check fails, and the fix ask after it fails the way a crashed child does.
			if (seen === 4) {
				ask.json(failingVerdict());
				return;
			}
			ask.fail("AgentFailed", "the subagent crashed");
		};

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /The fix round failed with AgentFailed: the subagent crashed/);
		assert.match(outcome.error?.message ?? "", /1 of 2 criteria are unmet after 1 round/);
		// The verdict of the round in hand was reported before the throw, the fix failure and the unmet with it.
		assert.deepEqual(
			h.run.reports.slice(0, 2).map((report) => report.item),
			failingVerdict().results,
		);
		assert.deepEqual(h.run.reports[2]?.item, { fixFailed: "AgentFailed: the subagent crashed" });
		assert.deepEqual(h.run.reports[3]?.item, {
			unmet: [{ name: "tests pass", evidence: "npm test failed with 2 failures" }],
		});
		const artifact = h.run.artifacts.find((candidate) => candidate.id === "goal-report");
		assert.ok(artifact !== undefined, "the goal report was published");
		assert.equal(artifact.primary, true);
		// The run ended where the fix failed: the second check never came.
		assert.deepEqual(
			h.runner.asks.map((ask) => ask.request.name),
			["planner", "worker", "worker", "verifier", "worker"],
		);
	});

	it("does not self-refute when the verifier says fail but judges nothing: the message comes from the results", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		feed(h, () => ({ pass: false, results: [] }));

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /2 of 2 criteria were never judged/);
		assert.doesNotMatch(outcome.error?.message ?? "", /0 of 0/);
		// The table says what the results say: no rows, and no FAIL in them.
		const table = await readFile(join(h.dir, "artifacts", "goal-report", "v1.md"), "utf8");
		assert.ok(table.includes("| Criterion | Verdict | Evidence |"), table);
		assert.ok(!table.includes("FAIL"), table);
	});

	it("does not self-refute when the verifier says fail while every result passes: the run calls the verdict inconsistent", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		feed(h, () => ({ pass: false, results: passingVerdict().results }));

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /the verdict was inconsistent — it said not pass/);
		assert.match(outcome.error?.message ?? "", /while the results say every criterion passes/);
		assert.doesNotMatch(outcome.error?.message ?? "", /0 of 0/);
		// The table carries the passing rows the results gave, uncontradicted.
		const table = await readFile(join(h.dir, "artifacts", "goal-report", "v1.md"), "utf8");
		for (const result of passingVerdict().results) assert.ok(table.includes(`| ${result.name} | pass |`), table);
		assert.ok(!table.includes("FAIL"), table);
	});

	it("trims an overshooting plan to the bounds of the planner, and the trail shows what was cut", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		const tasks = Array.from({ length: MAX_PLAN_TASKS + 2 }, (_, index) => ({
			title: `task ${index + 1}`,
			detail: `do part ${index + 1}.`,
		}));
		const criteria = Array.from({ length: MAX_PLAN_CRITERIA + 1 }, (_, index) => ({
			name: `criterion ${index + 1}`,
			check: `check ${index + 1}.`,
		}));
		let seen = 0;
		h.runner.onAsk = (ask) => {
			seen += 1;
			if (seen === 1) {
				ask.json({ tasks, criteria });
				return;
			}
			if (ask.request.name === "worker") {
				ask.say("done step");
				return;
			}
			ask.json({
				pass: true,
				results: criteria
					.slice(0, MAX_PLAN_CRITERIA)
					.map((criterion, index) => ({ name: criterion.name, pass: true, evidence: `saw proof ${index}` })),
			});
		};

		const outcome = await h.done;
		assert.equal(outcome.status, "completed", JSON.stringify(outcome));
		// Six tasks were carried out, not eight, and the two over the bound were named as dropped.
		const workerAsks = h.runner.asks.filter((ask) => ask.request.name === "worker");
		assert.equal(workerAsks.length, MAX_PLAN_TASKS);
		assert.ok(workerAsks[MAX_PLAN_TASKS - 1]?.request.instructions.includes("task 6"));
		assert.ok(!h.runner.asks.some((ask) => ask.request.instructions.includes("task 7")));
		// The verifier judged the eight kept criteria, not nine.
		const verifierAsk = h.runner.asks.find((ask) => ask.request.name === "verifier");
		assert.ok(verifierAsk?.request.instructions.includes("criterion 8"), verifierAsk?.request.instructions);
		assert.ok(!verifierAsk?.request.instructions.includes("criterion 9"));
		assert.deepEqual(h.run.reports[0]?.item, { droppedTasks: ["task 7", "task 8"] });
		assert.deepEqual(h.run.reports[1]?.item, { droppedCriteria: ["criterion 9"] });
	});

	it("delivers by the results, not by the verdict's word: a criterion without a verdict blocks delivery, and an extra one is marked", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		feed(h, () => ({
			pass: true,
			results: [
				{ name: PLAN.criteria[0]?.name ?? "", pass: true, evidence: "saw proof 0" },
				{ name: "bonus sparkle", pass: true, evidence: "saw proof of a bonus" },
			],
		}));

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /the verdict was inconsistent — it said pass/);
		assert.match(outcome.error?.message ?? "", /while the results say 1 of 2 criteria were never judged/);
		// The extra criterion is in the table, marked as extra; the unjudged one has no row.
		const table = await readFile(join(h.dir, "artifacts", "goal-report", "v1.md"), "utf8");
		assert.ok(table.includes("| bonus sparkle (extra) | pass |"), table);
		assert.ok(table.includes(`| ${PLAN.criteria[0]?.name} | pass |`), table);
		assert.ok(!table.includes("tests pass"), table);
	});

	it("says how many rounds the run took when it stops early on an inconsistent verdict, not the bound it never reached", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		feed(h, () => ({
			pass: true,
			results: [
				{ name: PLAN.criteria[0]?.name ?? "", pass: false, evidence: "the coupon is missing" },
				{ name: "bonus sparkle", pass: true, evidence: "saw proof of a bonus" },
			],
		}));

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /after 1 round/);
		assert.doesNotMatch(outcome.error?.message ?? "", /after 3 rounds/);
	});

	it("delivers with a passing extra: results beyond the plan are informational only", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		const extra = { name: "bonus sparkle", pass: true, evidence: "saw proof of a bonus" };
		feed(h, () => ({ pass: true, results: [...passingVerdict().results, extra] }));

		const outcome = await h.done;
		assert.deepEqual(outcome, {
			status: "completed",
			value: { delivered: true, rounds: 1, criteria: [...passingVerdict().results, extra] },
		});
		// The table carries the plan criteria and the extra, the extra marked as one.
		const table = await readFile(join(h.dir, "artifacts", "goal-report", "v1.md"), "utf8");
		for (const result of passingVerdict().results) assert.ok(table.includes(`| ${result.name} | pass |`), table);
		assert.ok(table.includes("| bonus sparkle (extra) | pass |"), table);
	});

	it("delivers even when a passing verdict carries a failing extra: the plan decides, not the extras", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		feed(h, () => ({
			pass: true,
			results: [...passingVerdict().results, { name: "bonus sparkle", pass: false, evidence: "the sparkle is gone" }],
		}));

		const outcome = await h.done;
		assert.equal(outcome.status, "completed");
		const table = await readFile(join(h.dir, "artifacts", "goal-report", "v1.md"), "utf8");
		// The failing extra is on the record as what it is, and it delivers all the same.
		assert.ok(table.includes("| bonus sparkle (extra) | FAIL |"), table);
		for (const result of passingVerdict().results) assert.ok(table.includes(`| ${result.name} | pass |`), table);
		assert.match(table, /Delivered after 1 round of checks/);
	});

	it("does not deliver a failing verdict whose plan criteria all pass, and counts the failing extra in what the results say", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		feed(h, () => ({
			pass: false,
			results: [...passingVerdict().results, { name: "bonus sparkle", pass: false, evidence: "the sparkle is gone" }],
		}));

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /the verdict was inconsistent — it said not pass/);
		assert.match(outcome.error?.message ?? "", /every criterion of the plan passes, with 1 beyond it \(1 fail\)/);
		assert.match(outcome.error?.message ?? "", /after 1 round/);
	});

	it("counts a failed plan criterion against the plan, not against an extra verdict", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 1));
		feed(h, () => ({
			pass: false,
			results: [...failingVerdict().results, { name: "bonus sparkle", pass: true, evidence: "saw proof of a bonus" }],
		}));

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /1 of 2 criteria are unmet after 1 round/);
		assert.doesNotMatch(outcome.error?.message ?? "", /1 of 3 criteria/);
	});

	it("runs exactly one round when the bound is 1: no fix ask, and the error says after 1 round", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 1));
		feed(h, () => failingVerdict());

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /1 of 2 criteria are unmet after 1 round/);
		// One check, and no fix phase after it: the first failing verdict is the last.
		assert.deepEqual(
			h.runner.asks.map((ask) => ask.request.name),
			["planner", "worker", "worker", "verifier"],
		);
		// The goal report was published before the throw.
		const artifact = h.run.artifacts.find((candidate) => candidate.id === "goal-report");
		assert.ok(artifact !== undefined, "the goal report was published");
		assert.equal(artifact.primary, true);
	});

	it("ends loudly when the planner fails, and says nothing has run yet", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		h.runner.onAsk = (ask) => ask.fail("AgentFailed", "the planner crashed");

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "GoalFailed");
		assert.match(outcome.error?.message ?? "", /The planner failed with AgentFailed: the planner crashed; nothing has run yet\./);
		assert.deepEqual(
			h.runner.asks.map((ask) => ask.request.name),
			["planner"],
		);
	});

	it("ends loudly when a worker fails, and names the task that failed", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		h.runner.onAsk = (ask) => {
			if (ask.request.name === "planner") {
				ask.json(PLAN);
				return;
			}
			ask.fail("AgentFailed", "the worker crashed");
		};

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "GoalFailed");
		assert.match(
			outcome.error?.message ?? "",
			/Task 1 of 2, "Write the coupon module\.", failed with AgentFailed: the worker crashed\./,
		);
	});

	it("ends loudly when the verifier fails its first check, and says the criteria are unjudged", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		h.runner.onAsk = (ask) => {
			if (ask.request.name === "verifier") {
				ask.fail("AgentFailed", "the verifier crashed");
				return;
			}
			if (ask.request.name === "planner") {
				ask.json(PLAN);
				return;
			}
			ask.say("done step");
		};

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "GoalFailed");
		assert.match(
			outcome.error?.message ?? "",
			/The verifier failed with AgentFailed: the verifier crashed; the criteria are unjudged\./,
		);
	});

	it("ends loudly when the goal report cannot be published, after the verdicts are on the record", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		// The asks wait while the blocker is put in place: a file where the artifact's directory would
		// be made keeps every version of the report from being written.
		const held: FakeAsk[] = [];
		h.runner.onAsk = (ask) => held.push(ask);
		await mkdir(join(h.dir, "artifacts"), { recursive: true });
		await writeFile(join(h.dir, "artifacts", "goal-report"), "", "utf8");
		feed(h, () => passingVerdict());
		for (const ask of held.splice(0)) h.runner.onAsk(ask);

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "GoalFailed");
		assert.match(outcome.error?.message ?? "", /The goal report could not be published/);
		// The verdicts were reported before the publish failed, and the failure itself is on the record too.
		assert.deepEqual(
			h.run.reports.slice(0, 2).map((report) => report.item),
			passingVerdict().results,
		);
		const failureReport = h.run.reports.at(-1)?.item as { failed?: unknown } | undefined;
		assert.match(String(failureReport?.failed ?? ""), /The goal report could not be published/);
	});

	it("keeps the verdict trail when the re-check after a fix itself fails: the run ends on the verdict it already has", async () => {
		const h = await startRun(synthesizeGoalScript(GOAL, 3));
		let seen = 0;
		h.runner.onAsk = (ask) => {
			seen += 1;
			if (seen === 1) {
				ask.json(PLAN);
				return;
			}
			if (seen <= 1 + PLAN.tasks.length) {
				ask.say(`done step ${seen}`);
				return;
			}
			// The first check fails, the fix ask after it succeeds, and the re-check fails the way a crashed child does.
			if (seen === 4) {
				ask.json(failingVerdict());
				return;
			}
			if (seen === 5) {
				ask.say("fixed what failed");
				return;
			}
			ask.fail("AgentFailed", "the verifier crashed");
		};

		const outcome = await h.done;
		assert.equal(outcome.status, "errored");
		assert.equal(outcome.error?.name, "AcceptanceFailed");
		assert.match(outcome.error?.message ?? "", /The re-check failed with AgentFailed: the verifier crashed/);
		assert.match(outcome.error?.message ?? "", /1 of 2 criteria are unmet after 1 round/);
		// The verdict of the round in hand was reported, with the re-check failure and the unmet beside it.
		assert.deepEqual(
			h.run.reports.slice(0, 2).map((report) => report.item),
			failingVerdict().results,
		);
		assert.deepEqual(h.run.reports[2]?.item, { verifyFailed: "AgentFailed: the verifier crashed" });
		assert.deepEqual(h.run.reports[3]?.item, {
			unmet: [{ name: "tests pass", evidence: "npm test failed with 2 failures" }],
		});
		const artifact = h.run.artifacts.find((candidate) => candidate.id === "goal-report");
		assert.ok(artifact !== undefined, "the goal report was published");
		assert.equal(artifact.primary, true);
		// The run ended where the re-check failed: no second fix round came.
		assert.deepEqual(
			h.runner.asks.map((ask) => ask.request.name),
			["planner", "worker", "worker", "verifier", "worker", "verifier"],
		);
	});

	it("carries a long goal into the report as a slice, so the markdown stays far under its cap", async () => {
		const long = `Fix the coupon module and keep the changelog honest. ${"Detail detail detail. ".repeat(120)}and the release notes too.`;
		assert.ok(long.length > 2000, "the goal of this test runs past the slice the report keeps");
		const h = await startRun(synthesizeGoalScript(long, 3));
		feed(h, () => passingVerdict());

		const outcome = await h.done;
		assert.equal(outcome.status, "completed");
		const table = await readFile(join(h.dir, "artifacts", "goal-report", "v1.md"), "utf8");
		assert.ok(table.includes(`Goal: ${long.slice(0, 2000)}…`), "the goal line is the kept slice with an ellipsis");
		assert.ok(!table.includes("and the release notes too"), "the tail of the goal is not in the report");
		assert.ok(table.length < 64 * 1024, `the table is ${table.length} characters`);
	});
});
