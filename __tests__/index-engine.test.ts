/**
 * The engine of a session: what starts a run, with the
 * real store, the real driver, and the real sandbox, and a fake runner.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, readdirSync } from "node:fs";
import { access, appendFile, chmod, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { type KeyId, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { EngineContext, EngineResult } from "../index.ts";
import { CARD_ENTRY_TYPE, NOTICE_CUSTOM_TYPE } from "../notify.ts";
import { agentKey } from "../runtime/keys.ts";
import { compiledPath, draftsDir, effectivePath, originalPath, projectDir, projectKey, runsDir } from "../store/paths.ts";
import { readRun, writeRun } from "../store/runs.ts";
import type { KeySource } from "../tui/confirm.ts";
import type { AgentRecord, RunRecord } from "../types.ts";
import { FakeClock } from "./fixtures/driver-harness.ts";
import {
	buildInWorktree,
	dataOf,
	engineContextOf,
	engineOf,
	engineUiOf,
	type FakeUi,
	gitIn,
	IN_A_WORKTREE,
	isAlive,
	LADDER,
	makeRepository,
	makeWorld,
	ONE_ASK,
	settledWithoutWaiting,
	untilThat,
	type World,
} from "./index-fixture.ts";

/** A workflow whose persona names a model, which the run would use unless the user chose one for all. */
const NAMED_MODEL = [
	'phase("Review")',
	'const reviewer = agent("reviewer", { system: "You review code.", model: "openai/gpt-5" });',
	'const answer = await reviewer.ask("Review the change.");',
	"return answer;",
].join("\n");

/** The keys pi binds by default to the bindings the confirmation dialog reads, named as the dialog is pressed. */
const DIALOG_BINDINGS: Record<string, KeyId[]> = {
	"tui.select.up": ["up"],
	"tui.select.down": ["down"],
	"tui.select.confirm": ["enter"],
	"tui.select.cancel": ["escape"],
};
const DIALOG_KEYS: KeySource = {
	getKeys: (keybinding) => DIALOG_BINDINGS[keybinding] ?? [],
	matches: (data, keybinding) => (DIALOG_BINDINGS[keybinding] ?? []).some((key) => key === data),
};
/** What the test presses, which is the key itself: the fake keys match the name of a key, not its escape sequence. */
const PRESS = { down: "down", up: "up", enter: "enter", escape: "escape" } as const;

/** Presses `keys` on the dialog that is on top, as the terminal would hand them to the component. */
function press(ui: FakeUi, ...keys: readonly string[]): void {
	const component = ui.open.at(-1)?.component as unknown as { handleInput(data: string): void } | undefined;
	assert.ok(component !== undefined, "a dialog is open");
	for (const key of keys) component.handleInput(key);
}

const worlds: World[] = [];

/** A session of one test, removed when the test is over. */
async function world(settings: Record<string, unknown> = {}, sessionId?: string): Promise<World> {
	const made = await makeWorld(settings, sessionId);
	worlds.push(made);
	return made;
}

afterEach(async () => {
	for (const made of worlds.splice(0)) await made.cleanup();
});

/** The directory the runs of a session are recorded in. */
function runsDirectoryOf(made: World): string {
	return runsDir(projectDir(made.storageDir, projectKey(made.cwd)));
}

/** Every file under a directory, by relative path. */
function filesUnder(directory: string): string[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true, encoding: "utf8" })
		.map((entry) => entry.toString())
		.filter((entry) => /\.[a-z]+$/.test(entry));
}

/** The directory of a run on the disk. */
function directoryOf(record: RunRecord): string {
	return dirname(record.originalPath);
}

/** The ids of the runs a session has directories for: the directory a run is made in before it takes its own name is none. */
function runIdsOf(made: World): string[] {
	return readdirSync(runsDirectoryOf(made)).filter((name) => !name.startsWith("."));
}

/** Starts a run that stays in its ask, and waits until the runner has it. */
async function hangingRun(made: World, engine: ReturnType<typeof engineOf>, name = "hanging"): Promise<string> {
	made.runner.onAsk = () => undefined;
	const started = await engine.createWorkflow({ name, origin: { kind: "script", text: ONE_ASK } });
	assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
	await untilThat(() => made.runner.asks.length > 0, "the ask to start");
	return started.data.runId;
}

/** The body of the fork-session test of a delegation resume, with the agent directory of the test in the environment. */
async function carriesForkSession(made: World): Promise<void> {
	// The host session a fork copies: the session this very session runs in, in the directory of
	// pi's store that the working directory is encoded into, the way the fork looks a file up.
	const hostFile = join(
		made.agentDir,
		"sessions",
		`--${made.cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`,
		`2026-11-24T10-00-00-000Z_${made.facts.sessionId}.jsonl`,
	);
	await mkdir(dirname(hostFile), { recursive: true });
	await writeFile(
		hostFile,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: made.facts.sessionId,
			timestamp: "2026-11-24T10-00-00-000Z",
			cwd: made.cwd,
		})}\n${JSON.stringify({
			type: "message",
			id: "h1",
			parentId: null,
			timestamp: "2026-11-24T10-00-01.000Z",
			message: { role: "user", content: [{ type: "text", text: "Plan the work." }], timestamp: 1 },
		})}\n`,
		"utf8",
	);
	const engine = engineOf(made);
	const first = dataOf(
		await engine.createDelegation({
			tasks: [{ name: "reviewer", persona: "You review things.", task: "Review the work.", context: "fork" }],
		}),
	);
	await engine.waitFor(first.runId, 10_000);
	const predecessor = engine.run(first.runId) as RunRecord;
	const key = agentKey({ name: "reviewer" });
	const before = join(directoryOf(predecessor), "sessions");
	const forkName = readdirSync(before).find((name) => name.endsWith(`_${key}.fork.jsonl`));
	assert.ok(forkName !== undefined, `the delegation in the fork context left its copy: ${readdirSync(before).join(", ")}`);
	const forkText = await readFile(join(before, forkName), "utf8");

	const resumed = dataOf(await engine.resumeDelegation({ runId: first.runId, task: "Continue the review." }));
	const successor = engine.run(resumed.runId) as RunRecord;
	const after = join(directoryOf(successor), "sessions");
	const names = readdirSync(after).filter((name) => name.endsWith(".jsonl"));
	// The very file of the predecessor is there: the same name is the same fork, made once at the
	// time its name says, and a second fork of the successor would carry a later time instead.
	assert.ok(names.includes(forkName), `the fork session of the agent is copied; found: ${names.join(", ")}`);
	assert.equal(names.filter((name) => name.endsWith(".fork.jsonl")).length, 1, "the successor forked nothing of its own");
	assert.equal(
		await readFile(join(after, forkName), "utf8"),
		forkText,
		"the copy of the fork session is the file of the predecessor, byte for byte",
	);
	await untilThat(() => made.runner.asks.length >= 2, "the continued ask to start");
	assert.equal(
		made.runner.requests[1]?.sessionId,
		`${key}.fork`,
		"the continued ask runs in the fork session, not in a new fork",
	);
	await engine.waitFor(resumed.runId, 10_000);
}

describe("a run from an inline script in the terminal UI", () => {
	it("asks with the dialog, and once approved writes the draft, records the run, sets the panel, tells the model, appends the card, and removes the panel", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		made.ui.hold = true;
		const starting = engine.createWorkflow({ name: "Review the change", origin: { kind: "script", text: ONE_ASK } });

		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		const dialog = made.ui.renderTop().join("\n");
		assert.match(dialog, /Review the change/);
		assert.match(dialog, /Review/);
		// Nothing is written before the user approves.
		assert.deepEqual(filesUnder(made.storageDir), []);

		made.ui.close("approved");
		const started = await starting;
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		assert.equal(started.data.status, "running");
		assert.equal(started.data.plan?.asks, 1);
		assert.equal(started.data.plan?.agents, 1);
		assert.ok(started.data.draftPath?.endsWith(".workflow.ts"), "the result names the draft");
		assert.equal(await readFile(started.data.draftPath as string, "utf8"), ONE_ASK);

		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const runId = started.data.runId;
		assert.deepEqual(
			made.ui.widgets.filter((widget) => widget.key === "pi-subflow").map((widget) => widget.removed),
			[false],
			"the live panel is set while the run goes on",
		);
		assert.match(made.ui.renderWidget("pi-subflow").join("\n"), /Review the change/);
		assert.deepEqual(made.pi.entriesOf(CARD_ENTRY_TYPE), [], "a run a tool call starts has its tool row for a record");

		const asked = made.runner.asks[0];
		asked.say("two nits", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 }, 2);
		// No tool call waits on the run: its settle is told to the model and put in the transcript.
		await settledWithoutWaiting(engine, runId);
		const settled = dataOf(engine.snapshot(runId));
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.returnValue, "two nits");

		assert.deepEqual(
			made.ui.widgets.filter((widget) => widget.key === "pi-subflow").map((widget) => widget.removed),
			[false, true],
			"the live panel is removed when the last active run leaves",
		);
		assert.equal(made.ui.shown("pi-subflow"), false);

		const notices = made.pi.messages.filter((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].display, false);
		assert.equal(notices[0].triggerTurn, true);
		assert.equal(notices[0].deliverAs, "followUp");
		assert.deepEqual(notices[0].details, { kind: "completed", runId, name: "Review the change", value: "two nits", reported: 0 });
		assert.match(notices[0].content, new RegExp(runId));
		assert.match(notices[0].content, /two nits/);
		assert.deepEqual(
			made.pi.entriesOf(CARD_ENTRY_TYPE).map((card) => (card as { kind: string }).kind),
			["settled"],
		);

		const stored = await readRun(runsDirectoryOf(made), runId);
		assert.ok(stored);
		assert.equal(stored.status, "completed");
		assert.equal(stored.sessionId, "session-1");
		assert.deepEqual(stored.notified, [`completed@${stored.endedAt}`]);
		const onDisk = filesUnder(made.storageDir);
		assert.ok(onDisk.includes("usage.jsonl"), `the ledger is written: ${onDisk.join(", ")}`);
	});

	it("sends no notice and no card for the settle a tool call waits for: the result of that call carries everything", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Waited for", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		// What `workflow_run wait` and a blocking delegation do.
		const waiting = engine.waitFor(runId, 10_000);
		made.runner.asks[0]?.say("two nits", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 }, 2);
		const settled = dataOf(await waiting);
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.returnValue, "two nits");
		assert.deepEqual(
			made.pi.messages.filter((message) => message.customType === NOTICE_CUSTOM_TYPE),
			[],
		);
		assert.deepEqual(made.pi.entriesOf(CARD_ENTRY_TYPE), []);
	});

	it("carries at most 2,000 characters of the return value in the notice, and names the call that returns all of it", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("x".repeat(5_000));
		const runId = dataOf(await engine.createWorkflow({ name: "Long", origin: { kind: "script", text: ONE_ASK } })).runId;
		await settledWithoutWaiting(engine, runId);

		const notice = made.pi.messages.find((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.ok(notice, "the settle is told to the model");
		const line = notice.content.split("\n")[1] ?? "";
		// The JSON of the value opens with a quote, so 1,999 characters of it follow before the cut.
		assert.ok(line.startsWith(`Return value: "${"x".repeat(1_999)}… (cut after 2000 characters; `), line.slice(0, 80));
		assert.ok(!line.includes("x".repeat(2_000)), "the notice carries no more than 2,000 characters of the value");
		assert.equal(line.endsWith(`workflow_run {"action": "get", "run_id": "${runId}"} returns all of it)`), true);
		assert.ok(notice.content.length < 2_600, `the notice is short: ${notice.content.length} characters`);
		const whole = dataOf(engine.snapshot(runId)).returnValue;
		assert.equal(typeof whole === "string" ? whole.length : -1, 5_000, "a call that asks for the run reads the whole value");
	});

	it("sends the notice and the card once no tool call waits any more: a waiter that timed out or was aborted is none", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Unwaited", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		assert.equal(dataOf(await engine.waitFor(runId, 150)).run.status, "running", "the wait ran out of time");
		const controller = new AbortController();
		const aborted = engine.waitFor(runId, 10_000, controller.signal);
		controller.abort();
		assert.equal(dataOf(await aborted).run.status, "running", "the wait was aborted");

		made.runner.asks[0]?.say("done", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 }, 2);
		await settledWithoutWaiting(engine, runId);
		const notices = made.pi.messages.filter((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.deepEqual(
			notices.map((notice) => notice.details?.kind),
			["completed"],
		);
		assert.deepEqual(
			made.pi.entriesOf(CARD_ENTRY_TYPE).map((card) => (card as { kind: string }).kind),
			["settled"],
		);
	});

	it("announces a subagent that reports nothing for stallMinutes once per ask, to the model and never twice", async () => {
		const made = await world({ stallMinutes: 1 });
		const clock = new FakeClock();
		const engine = engineOf(made, { timers: clock.driverTimers, now: clock.now });
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Quiet", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const notices = () => made.pi.messages.filter((message) => message.customType === NOTICE_CUSTOM_TYPE);

		await clock.advance(59_999);
		assert.deepEqual(notices(), []);
		await clock.advance(1);
		assert.equal(notices().length, 1);
		const notice = notices()[0];
		assert.equal(notice?.display, false, "it enters the context of the model and never the transcript");
		assert.equal(notice?.triggerTurn, true);
		assert.equal(notice?.deliverAs, "followUp");
		assert.deepEqual(notice?.details, { kind: "stalled", runId, name: "Quiet", agent: "reviewer", stepId: 2, silentMs: 60_000 });
		assert.match(notice?.content ?? "", /^Run "Quiet" \([a-z0-9-]+\): "reviewer" has been silent for 1m 00s\./);
		assert.match(notice?.content ?? "", /call workflow_steer \{"run_id": "[a-z0-9-]+", "agent": "reviewer"/);
		assert.deepEqual(made.pi.entriesOf(CARD_ENTRY_TYPE), [], "a stall has no card");

		// The subagent goes on reporting nothing: the ask is announced once.
		await clock.advance(120_000);
		assert.equal(notices().length, 1, "one notice per ask");
		assert.equal(dataOf(engine.snapshot(runId)).run.status, "running", "a notice flags the subagent and stops nothing");
		await engine.stop({ runId });
	});

	it("appends a `started` card only for a run that starts without a tool row", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Resumed", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const started = () =>
			made.pi
				.entriesOf(CARD_ENTRY_TYPE)
				.filter((card) => card.kind === "started")
				.map((card) => card.runId);
		assert.deepEqual(started(), [], "the row of the tool call that started it is the record");

		await engine.stop({ runId });
		// What the monitor and `/workflow resume` do.
		assert.deepEqual(await engine.resume({ runId }), { ok: true, data: { runId, status: "running" } });
		assert.deepEqual(started(), [runId]);
		await engine.stop({ runId });
		// What the tool of the model does: its own tool row is the record of the start.
		assert.deepEqual(await engine.resume({ runId }, { card: false }), { ok: true, data: { runId, status: "running" } });
		assert.deepEqual(started(), [runId], "a resume by the tool of the model appends no second card");
		await engine.stop({ runId });
	});

	it("is refused when the dialog is rejected, and nothing is written", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.ui.hold = true;
		const starting = engine.createWorkflow({ name: "Nope", origin: { kind: "script", text: ONE_ASK } });
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		made.ui.close("rejected");
		const refused = await starting;
		assert.deepEqual(refused, { ok: false, code: "rejected", message: (refused as { message: string }).message });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(filesUnder(made.storageDir), []);
		assert.equal(made.runner.asks.length, 0);
		assert.equal(made.pi.messages.length, 0);
		assert.equal(made.ui.widgets.length, 0);
	});

	it("lets the user pick a model for every subagent in the dialog, which beats what the script names and stays on the run", async () => {
		const made = await world();
		made.facts.offered = ["openai/gpt-5", "acme/fast"];
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		made.ui.hold = true;
		made.ui.keys = DIALOG_KEYS;
		const starting = engine.createWorkflow({ name: "Review the change", origin: { kind: "script", text: NAMED_MODEL } });
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		// The summary says what the script names before anything asks the user, and the row of the model, the last of the facts, the model of the run.
		const summary = stripTerminalSequences(made.ui.renderTop().join("\n"));
		assert.match(summary, / Models {6}openai\/gpt-5 · named by the script/);
		assert.match(summary, / Tools {7}read, bash, edit, write, grep, find, ls · MCP off/);
		assert.match(summary, / Model {7}the model of the session\n/);
		// One press up from Approve and start reaches the row of the model; confirm opens the picker, where a typed filter
		// narrows the list to the model wanted and confirm picks it. The picker shows none of the options, and the marker
		// returns to the row of the model.
		press(made.ui, PRESS.up, PRESS.enter);
		const picker = stripTerminalSequences(made.ui.renderTop().join("\n"));
		assert.match(picker, /Keep openai\/gpt-5/);
		assert.match(picker, /acme\/fast/);
		assert.doesNotMatch(picker, /Approve and start|View script/);
		press(made.ui, "a", "c", "m", PRESS.enter);
		const chosen = stripTerminalSequences(made.ui.renderTop().join("\n"));
		assert.match(chosen, /▸ Model {6}acme\/fast\n/);
		assert.match(chosen, /openai\/gpt-5 · named by the script · overridden/);
		// One press down is the row that approves.
		press(made.ui, PRESS.down, PRESS.enter);

		const started = await starting;
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		assert.equal(started.data.plan?.modelOverride, "acme/fast");
		const record = await readRun(runsDirectoryOf(made), started.data.runId);
		assert.equal(record?.options.modelOverride, "acme/fast");
		assert.equal(record?.options.subagentModel, undefined, "the pick is not the default of the settings");
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const request = made.runner.requests[0];
		assert.equal(request?.model, "acme/fast", "the subagent runs on the model the user picked");
		made.runner.asks[0]?.say("two nits", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 }, 2);
		await settledWithoutWaiting(engine, started.data.runId);

		// An amend keeps the pick: the record of the run it starts carries it, and its plan says it.
		const amended = await engine.amendRun({
			runId: started.data.runId,
			origin: { kind: "script", text: `${NAMED_MODEL}\n// one more line` },
		});
		assert.ok(amended.ok, `the amend starts: ${JSON.stringify(amended)}`);
		assert.equal(amended.data.plan?.modelOverride, "acme/fast");
		assert.equal((await readRun(runsDirectoryOf(made), amended.data.runId))?.options.modelOverride, "acme/fast");
		await settledWithoutWaiting(engine, amended.data.runId);
		await engine.stop({ runId: amended.data.runId });
	});

	it("keeps nothing of a model the user picked before rejecting the run, and nothing of one picked where nobody approves", async () => {
		const made = await world();
		made.facts.offered = ["openai/gpt-5", "acme/fast"];
		const engine = engineOf(made);
		made.ui.hold = true;
		made.ui.keys = DIALOG_KEYS;
		const starting = engine.createWorkflow({ name: "Review the change", origin: { kind: "script", text: NAMED_MODEL } });
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		press(made.ui, PRESS.up, PRESS.enter, PRESS.down, PRESS.down, PRESS.enter);
		assert.match(stripTerminalSequences(made.ui.renderTop().join("\n")), /▸ Model {6}acme\/fast\n/);
		press(made.ui, PRESS.escape);
		const refused = await starting;
		assert.equal(refused.ok ? "ok" : refused.code, "rejected");
		assert.deepEqual(filesUnder(made.storageDir), [], "nothing was written for a run that was refused");

		// Where the session offers no model to pick, the picker lists the entry that keeps alone, and a run
		// approved without a pick carries none.
		made.ui.hold = false;
		const plain = await engine.createWorkflow({ name: "Plain", origin: { kind: "script", text: NAMED_MODEL } });
		assert.ok(plain.ok);
		assert.equal(plain.data.plan?.modelOverride, undefined);
		const record = await readRun(runsDirectoryOf(made), plain.data.runId);
		assert.equal("modelOverride" in (record?.options ?? {}), false);
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		assert.equal(made.runner.requests.at(-1)?.model, "openai/gpt-5", "the subagent runs on what the script names");
		made.runner.asks.at(-1)?.say("two nits", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 }, 2);
		await settledWithoutWaiting(engine, plain.data.runId);
	});

	it("lets the user pick a thinking level for every subagent in the dialog, which the run keeps through an amend", async () => {
		const made = await world();
		made.facts.offered = ["openai/gpt-5", "acme/fast"];
		made.facts.thinking = "medium";
		made.facts.levels = { "": LADDER, "openai/gpt-5": ["off", "low", "medium", "high"], "acme/fast": LADDER };
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		made.ui.hold = true;
		made.ui.keys = DIALOG_KEYS;
		const starting = engine.createWorkflow({ name: "Review the change", origin: { kind: "script", text: NAMED_MODEL } });
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		// The row of the model says the level of the session beside the model.
		assert.match(stripTerminalSequences(made.ui.renderTop().join("\n")), / Model {7}the model of the session · medium\n/);
		// Up to the row of the model, confirm: the picker names the level on its first row; up again, confirm: the levels of the model in effect.
		press(made.ui, PRESS.up, PRESS.enter, PRESS.up, PRESS.enter);
		const levels = stripTerminalSequences(made.ui.renderTop().join("\n"));
		assert.match(levels, /Thinking for every subagent · the model of the session\n/);
		// The picker has the lines of the options too, which leaves room for every level of the ladder under the entry that keeps.
		assert.match(levels, / ▸ default\n {3}off\n {3}minimal\n {3}low\n {3}medium\n {3}high\n {3}xhigh\n {3}max\n\n/);
		// Seven rows down is max; confirm picks it and returns to the picker, on the row that keeps, with the level on the first row.
		press(made.ui, ...Array<string>(7).fill(PRESS.down), PRESS.enter);
		assert.match(
			stripTerminalSequences(made.ui.renderTop().join("\n")),
			/Model for every subagent\n[^\n]*\n\n {3}Thinking {2}max\n/,
		);
		// Confirm on the row that keeps returns to the summary, where the row of the model says the level; one down is the row that approves.
		press(made.ui, PRESS.enter);
		assert.match(stripTerminalSequences(made.ui.renderTop().join("\n")), /▸ Model {6}the model of the session · max\n/);
		press(made.ui, PRESS.down, PRESS.enter);

		const started = await starting;
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		assert.equal(started.data.plan?.thinkingOverride, "max");
		assert.equal(started.data.plan?.thinking, "max");
		const record = await readRun(runsDirectoryOf(made), started.data.runId);
		assert.equal(record?.options.thinkingOverride, "max");
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		assert.equal(made.runner.requests[0]?.thinking, "max", "the subagent thinks at the level the user picked");
		made.runner.asks[0]?.say("two nits", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 }, 2);
		await settledWithoutWaiting(engine, started.data.runId);

		// An amend keeps the pick: the record of the run it starts carries it, and its plan says the level.
		const amended = await engine.amendRun({
			runId: started.data.runId,
			origin: { kind: "script", text: `${NAMED_MODEL}\n// one more line` },
		});
		assert.ok(amended.ok, `the amend starts: ${JSON.stringify(amended)}`);
		assert.equal(amended.data.plan?.thinkingOverride, "max");
		assert.equal((await readRun(runsDirectoryOf(made), amended.data.runId))?.options.thinkingOverride, "max");
		await settledWithoutWaiting(engine, amended.data.runId);
		await engine.stop({ runId: amended.data.runId });
	});

	it("clamps the level the user picked to the model they picked, and beats the level a definition names", async () => {
		const made = await world();
		await mkdir(join(made.agentDir, "agents"), { recursive: true });
		await writeFile(
			join(made.agentDir, "agents", "reviewer.md"),
			"---\nversion: 1\nname: reviewer\ndescription: Reviews\nthinking: low\n---\nYou review.\n",
		);
		made.facts.offered = ["openai/gpt-5", "acme/fast"];
		made.facts.thinking = "medium";
		made.facts.levels = { "": LADDER, "openai/gpt-5": ["off", "low", "medium", "high"], "acme/fast": LADDER };
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		made.ui.hold = true;
		made.ui.keys = DIALOG_KEYS;
		const BY_DEFINITION = [
			'phase("Review")',
			'const reviewer = agent("reviewer");',
			'return await reviewer.ask("Review it.");',
		].join("\n");
		const starting = engine.createWorkflow({ name: "Review the change", origin: { kind: "script", text: BY_DEFINITION } });
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		// The summary lists the level the definition names.
		const summary = stripTerminalSequences(made.ui.renderTop().join("\n"));
		assert.match(summary, / Thinking {4}low · named by the definition reviewer\n/);
		assert.match(summary, / Model {7}the model of the session · medium\n/);
		// Pick max, then the model that tops out at high: the row of the model says the level in effect, and the definition's level is overridden.
		press(made.ui, PRESS.up, PRESS.enter, PRESS.up, PRESS.enter, ...Array<string>(7).fill(PRESS.down), PRESS.enter);
		press(made.ui, PRESS.down, PRESS.enter);
		const chosen = stripTerminalSequences(made.ui.renderTop().join("\n"));
		assert.match(chosen, /▸ Model {6}openai\/gpt-5 · high\n/);
		assert.match(chosen, / Thinking {4}low · named by the definition reviewer · overridden\n/);
		press(made.ui, PRESS.down, PRESS.enter);

		const started = await starting;
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		// The pick is kept as it was chosen; the plan says the level the model runs at.
		assert.equal(started.data.plan?.thinkingOverride, "max");
		assert.equal(started.data.plan?.thinking, "high");
		const record = await readRun(runsDirectoryOf(made), started.data.runId);
		assert.equal(record?.options.thinkingOverride, "max");
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		// The child is given the pick as chosen, over the level of its definition; pi clamps it to the model where it runs.
		assert.equal(made.runner.requests[0]?.thinking, "max");
		made.runner.asks[0]?.say("two nits", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 }, 2);
		await settledWithoutWaiting(engine, started.data.runId);
		await engine.stop({ runId: started.data.runId });
	});

	it("names the models of the script in the question of a UI that only confirms, where no model can be picked", async () => {
		const made = await world();
		made.facts.offered = ["acme/fast"];
		const rpc = engineOf(made, { context: { ...engineContextOf(made.ui, made.facts), mode: "rpc" } });
		const started = await rpc.createWorkflow({ name: "Remote", origin: { kind: "script", text: NAMED_MODEL } });
		assert.ok(started.ok);
		assert.equal(made.ui.customs, 0, "the dialog of the terminal is not used");
		const question = made.ui.confirmations.at(-1)?.message ?? "";
		assert.match(question, /Model: the model of the session; thinking: the level pi gives the model; concurrency/);
		assert.match(question, /Model named by the script: openai\/gpt-5\./);
		assert.equal(started.data.plan?.modelOverride, undefined);
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		assert.equal(made.runner.requests.at(-1)?.model, "openai/gpt-5", "the subagent runs on what the script names");
		made.runner.asks.at(-1)?.say("two nits", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 }, 2);
		await settledWithoutWaiting(rpc, started.data.runId);
	});

	it("is refused without a UI unless autoApprove applies", async () => {
		const made = await world();
		const print = { ...engineContextOf(made.ui, made.facts), mode: "print" as const };
		const quiet = engineOf(made, { context: print });
		const refused = await quiet.createWorkflow({ name: "Print", origin: { kind: "script", text: ONE_ASK } });
		assert.equal(refused.ok, false);
		assert.equal((refused as { code: string }).code, "rejected");
		assert.deepEqual(filesUnder(made.storageDir), []);

		const automatic = engineOf(made, { context: print, rawSettings: { autoApprove: true } });
		const approved = await automatic.createWorkflow({ name: "Print", origin: { kind: "script", text: ONE_ASK } });
		assert.ok(approved.ok, `autoApprove starts the run: ${JSON.stringify(approved)}`);
		await automatic.waitFor(approved.data.runId, 10_000);

		const made2 = await world();
		const earlier = process.env.PI_SUBFLOW_AUTO_APPROVE;
		process.env.PI_SUBFLOW_AUTO_APPROVE = "1";
		try {
			const byVariable = engineOf(made2, { context: { ...engineContextOf(made2.ui, made2.facts), mode: "json" as const } });
			const started = await byVariable.createWorkflow({ name: "Json", origin: { kind: "script", text: ONE_ASK } });
			assert.ok(started.ok, `the environment variable starts the run: ${JSON.stringify(started)}`);
			await byVariable.waitFor(started.data.runId, 10_000);
		} finally {
			if (earlier === undefined) delete process.env.PI_SUBFLOW_AUTO_APPROVE;
			else process.env.PI_SUBFLOW_AUTO_APPROVE = earlier;
		}
	});

	it("says where no user can be asked that nobody was asked, and how a run starts there; where a user can be asked, a refusal is the user's", async () => {
		const made = await world();
		for (const mode of ["print", "json"] as const) {
			const elsewhere = engineOf(made, { context: { ...engineContextOf(made.ui, made.facts), mode } });
			const refused = await elsewhere.createWorkflow({ name: "Unasked", origin: { kind: "script", text: ONE_ASK } });
			assert.equal(refused.ok ? "ok" : refused.code, "rejected", mode);
			const message = refused.ok ? "" : refused.message;
			assert.match(
				message,
				new RegExp(`Nobody can be asked to approve the run "Unasked" in ${mode} mode, so it was not started; nothing ran\\.`),
			);
			assert.doesNotMatch(message, /did not approve/);
			assert.match(message, /set autoApprove to true in the subflow settings/);
			assert.match(message, /PI_SUBFLOW_AUTO_APPROVE=1/);
		}
		// A session with no way to ask at all is told so without naming a mode.
		const bare = engineOf(made, { context: undefined });
		const unasked = await bare.createWorkflow({ name: "Unasked", origin: { kind: "script", text: ONE_ASK } });
		assert.match(
			unasked.ok ? "" : unasked.message,
			/Nobody can be asked to approve the run "Unasked" in this session, so it was not started; nothing ran\./,
		);
		assert.equal(made.ui.customs, 0, "nobody was asked");
		assert.equal(made.ui.confirmations.length, 0, "nobody was asked");
		assert.deepEqual(filesUnder(made.storageDir), []);

		// Where a user can be asked, a refusal is the user's own.
		made.ui.answers.push(false);
		const rpc = engineOf(made, { context: { ...engineContextOf(made.ui, made.facts), mode: "rpc" } });
		const declined = await rpc.createWorkflow({ name: "Declined", origin: { kind: "script", text: ONE_ASK } });
		assert.match(declined.ok ? "" : declined.message, /^The user did not approve the run "Declined"; nothing ran\.$/);
	});

	it("asks with ctx.ui.confirm in RPC mode, with what the run will do", async () => {
		const made = await world();
		const rpc = { ...engineContextOf(made.ui, made.facts), mode: "rpc" as const };
		const engine = engineOf(made, { context: rpc });
		made.ui.answers.push(false);
		const refused = await engine.createWorkflow({ name: "Rpc run", origin: { kind: "script", text: ONE_ASK } });
		assert.equal((refused as { code: string }).code, "rejected");
		assert.equal(made.ui.customs, 0, "the dialog of the terminal is not used");
		assert.equal(made.ui.confirmations.length, 1);

		const started = await engine.createWorkflow({ name: "Rpc run", origin: { kind: "script", text: ONE_ASK } });
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		const asked = made.ui.confirmations[1];
		assert.match(asked.title, /Rpc run/);
		assert.match(asked.message, /Phases: Review\./);
		assert.match(asked.message, /Agents: 1; asks: 1; commands: 0\./);
		assert.match(asked.message, /Agent definitions: none\./);
		assert.match(asked.message, /concurrency: 5/);
		await engine.waitFor(started.data.runId, 10_000);
	});

	it("fails with its diagnostics before anything runs", async () => {
		const made = await world();
		const engine = engineOf(made);
		const result = await engine.createWorkflow({
			name: "Broken",
			origin: {
				kind: "script",
				text: `phase("Count")\nconst count: number = "two";\nawait world.run(\`echo \${count}\`);\nreturn count;`,
			},
		});
		assert.equal(result.ok, false);
		assert.equal((result as { code: string }).code, "diagnostics");
		const diagnostics = (result as { data: unknown }).data as Array<{ message: string; line: number }>;
		assert.ok(
			diagnostics.some((diagnostic) => /number/.test(diagnostic.message)),
			JSON.stringify(diagnostics),
		);
		assert.equal(diagnostics[0].line, 2, "the diagnostic names where the script went wrong");
		assert.equal(made.ui.customs, 0, "nothing is asked for a script that does not typecheck");
		assert.deepEqual(filesUnder(made.storageDir), []);
	});

	it("names the unknown field and a concurrency that is not a whole number as invalid params", async () => {
		const made = await world();
		const engine = engineOf(made);
		const wide = await engine.createWorkflow({
			name: "Wide",
			origin: { kind: "script", text: ONE_ASK },
			options: { maxConcurrency: 2.5 },
		});
		assert.equal((wide as { code: string }).code, "invalid_params");
		const odd = await engine.createWorkflow({
			name: "Odd",
			origin: { kind: "script", text: ONE_ASK },
			// A field a run has no use for is refused rather than ignored.
			options: { maxConcurrency: 2, ...({ colour: "red" } as Record<string, unknown>) },
		});
		assert.equal((odd as { code: string }).code, "invalid_params");
		assert.equal(made.ui.customs, 0);
	});
});

describe("an agent the script names", () => {
	const BY_NAME = ['phase("Review")', 'const reviewer = agent("reviewer");', 'return await reviewer.ask("Review it.");'].join(
		"\n",
	);

	it("fails with AgentDefinitionNotFound when no file defines it, before anything is asked", async () => {
		const made = await world();
		const engine = engineOf(made);
		const result = await engine.createWorkflow({ name: "By name", origin: { kind: "script", text: BY_NAME } });
		assert.equal(result.ok, false);
		assert.equal((result as { code: string }).code, "AgentDefinitionNotFound");
		assert.match((result as { message: string }).message, /No agent named "reviewer" is defined/);
		assert.equal(made.ui.customs, 0);
		assert.deepEqual(filesUnder(made.storageDir), []);
	});

	it("is named in the confirmation of RPC mode, and the dialog of the terminal is not used", async () => {
		const made = await world();
		await mkdir(join(made.agentDir, "agents"), { recursive: true });
		await writeFile(
			join(made.agentDir, "agents", "reviewer.md"),
			"---\nversion: 1\nname: reviewer\ndescription: Reviews\n---\nYou review.\n",
		);
		const rpc = { ...engineContextOf(made.ui, made.facts), mode: "rpc" as const };
		const engine = engineOf(made, { context: rpc });
		const started = await engine.createWorkflow({ name: "By name", origin: { kind: "script", text: BY_NAME } });
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		assert.match(made.ui.confirmations[0]?.message ?? "", /Agent definitions: reviewer\./);
		assert.equal(made.ui.customs, 0);
		await engine.waitFor(dataOf(started).runId, 10_000);
	});

	it("starts when the user defines it, and lists it", async () => {
		const made = await world();
		await mkdir(join(made.agentDir, "agents"), { recursive: true });
		await writeFile(
			join(made.agentDir, "agents", "reviewer.md"),
			"---\nversion: 1\nname: reviewer\ndescription: Reviews a diff for defects\n---\nYou review diffs.\n",
		);
		const engine = engineOf(made);
		const started = await engine.createWorkflow({ name: "By name", origin: { kind: "script", text: BY_NAME } });
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		const settled = dataOf(await engine.waitFor(started.data.runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(made.runner.requests[0].persona, "You review diffs.");
		assert.equal((engine.run(started.data.runId) as RunRecord).agents[0].definition?.endsWith("reviewer.md"), true);
		assert.deepEqual(
			engine.agentDefinitions().map((entry) => entry.name),
			["reviewer"],
		);
	});
});

describe("a run from a saved workflow", () => {
	const SAVED = [
		"/* pi-subflow",
		'{ "name": "greet", "description": "Greets someone", "args": { "who": { "type": "string", "required": true }, "times": { "type": "number", "default": 1 } } }',
		"*/",
		'phase("Greet")',
		'const greeter = agent("greeter", "You greet.");',
		`return await greeter.ask(\`Greet \${args.who} \${args.times} times\`);`,
	].join("\n");

	async function withSaved(settings: Record<string, unknown> = {}): Promise<World> {
		const made = await world(settings);
		const directory = join(made.cwd, ".pi", "subflows");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "greet.workflow.ts"), SAVED);
		return made;
	}

	it("checks the arguments before the run, fills the defaults in, and names the workflow as the source", async () => {
		const made = await withSaved();
		const engine = engineOf(made);
		const missing = await engine.createWorkflow({ name: "Greet", origin: { kind: "saved", name: "greet", args: {} } });
		assert.equal((missing as { code: string }).code, "invalid_params");
		assert.match(String((missing as { data: unknown[] }).data[0]), /"who" of "greet" is required/);
		assert.equal(made.ui.customs, 0);

		const started = await engine.createWorkflow({
			name: "Greet",
			origin: { kind: "saved", name: "greet", args: { who: "world" } },
		});
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		assert.equal(started.data.draftPath, undefined, "a saved workflow is not a draft");
		const settled = dataOf(await engine.waitFor(started.data.runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.run.source.kind, "saved");
		assert.equal(made.runner.requests[0].instructions, "Greet world 1 times");
		await untilThat(() => engine.listSaved().workflows.length === 1, "the listing of the saved workflows");
		assert.equal(engine.listSaved().workflows[0].name, "greet");
	});

	it("refuses a saved workflow that is not there", async () => {
		const made = await withSaved();
		const engine = engineOf(made);
		const result = await engine.createWorkflow({ name: "Greet", origin: { kind: "saved", name: "nope" } });
		assert.equal((result as { code: string }).code, "invalid_params");
		assert.match((result as { message: string }).message, /No saved workflow is named "nope"/);
	});
});

describe("a run from a script file", () => {
	it("reads the script where the path names it, starts from it, and keeps the file as the script of the run", async () => {
		const made = await world({ autoApprove: true });
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("from the file");
		const missing = await engine.createWorkflow({
			name: "Missing",
			origin: { kind: "path", path: join(made.cwd, "nope.workflow.ts") },
		});
		assert.equal((missing as { code: string }).code, "invalid_params");
		assert.match((missing as { message: string }).message, /There is no script file at/);
		assert.deepEqual(filesUnder(made.storageDir), [], "nothing was written for a path that is not there");

		const file = join(made.cwd, "review.workflow.ts");
		await writeFile(file, ONE_ASK);
		const started = await engine.createWorkflow({ name: "From a file", origin: { kind: "path", path: "review.workflow.ts" } });
		assert.ok(started.ok, `the run starts: ${JSON.stringify(started)}`);
		assert.equal(started.data.draftPath, undefined, "a script file is no draft of the session");
		const settled = dataOf(await engine.waitFor(started.data.runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.returnValue, "from the file");
		assert.equal(settled.run.source.kind, "path");
		assert.ok(settled.run.source.label?.endsWith("review.workflow.ts"), "the view names the file the run came from");
		const record = await readRun(runsDirectoryOf(made), started.data.runId);
		assert.ok(record);
		assert.deepEqual(record.source, { kind: "path" });
		assert.equal(record.scriptPath, file, "the record names the file the script was read from, resolved in the workspace");
		assert.equal(await readFile(record.originalPath, "utf8"), ONE_ASK, "the run keeps the text of the file as its original");
	});
});

describe("the arguments of a run", () => {
	/** A saved workflow that reads its arguments in two asks one after the other. */
	const GREET = [
		"/* pi-subflow",
		'{ "name": "greet", "description": "Greets someone", "args": { "who": { "type": "string", "required": true }, "times": { "type": "number", "default": 1 } } }',
		"*/",
		'phase("Greet")',
		'const greeter = agent("greeter", "You greet.");',
		`await greeter.ask(\`first \${args.who} \${args.times}\`);`,
		`return await greeter.ask(\`second \${JSON.stringify(args)}\`);`,
	].join("\n");
	const SECOND = 'second {"who":"world","times":1}';

	async function withGreet(): Promise<World> {
		const made = await world({ autoApprove: true });
		const directory = join(made.cwd, ".pi", "subflows");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "greet.workflow.ts"), GREET);
		return made;
	}

	/** Starts the saved workflow with an argument, and stops it while its second ask goes on. */
	async function stoppedGreet(made: World, engine: ReturnType<typeof engineOf>): Promise<string> {
		made.runner.onAsk = (ask) => {
			if (ask.request.instructions.startsWith("first")) ask.say("ok");
		};
		const runId = dataOf(
			await engine.createWorkflow({ name: "Greet", origin: { kind: "saved", name: "greet", args: { who: "world" } } }),
		).runId;
		await untilThat(() => made.runner.asks.length === 2, "the second ask to start");
		const settled = settledWithoutWaiting(engine, runId);
		await engine.stop({ runId });
		await settled;
		return runId;
	}

	it("are written into the record, and a stopped run that is resumed reads them again", async () => {
		const made = await withGreet();
		const engine = engineOf(made);
		const runId = await stoppedGreet(made, engine);
		assert.deepEqual(made.runner.asked, ["first world 1", SECOND]);
		assert.deepEqual(
			(await readRun(runsDirectoryOf(made), runId))?.args,
			{ who: "world", times: 1 },
			"the record holds what the run was given",
		);

		made.runner.onAsk = (ask) => ask.say("again");
		assert.ok((await engine.resume({ runId }, { card: false })).ok);
		// The first ask is replayed from the journal, whose key is made from the instructions the
		// arguments are in: the resumed run asks the same, and goes on to its second ask.
		const done = dataOf(await engine.waitFor(runId, 10_000));
		assert.equal(done.run.status, "completed");
		assert.equal(done.returnValue, "again");
		assert.deepEqual(made.runner.asked, ["first world 1", SECOND, SECOND]);
		assert.deepEqual(
			made.runner.asks.slice(0, 2).map((ask) => ask.isDone),
			[true, true],
		);
		assert.deepEqual(
			engine.run(runId)?.steps.map((step) => step.state),
			["replayed", "done"],
		);
	});

	it("are read by the successor of an amend that changes only the limits, the documented way out of a stop on a budget", async () => {
		const made = await withGreet();
		const engine = engineOf(made);
		const runId = await stoppedGreet(made, engine);
		made.runner.onAsk = (ask) => ask.say("again");

		const retuned = dataOf(await engine.amendRun({ runId, limits: { maxCost: 5 } }));
		assert.notEqual(retuned.runId, runId);
		await untilThat(() => made.runner.asks.length >= 3, "the successor to ask");
		assert.deepEqual(made.runner.asked, ["first world 1", SECOND, SECOND], "the successor reads what its predecessor was given");
		assert.deepEqual(engine.run(retuned.runId)?.args, { who: "world", times: 1 });
		assert.deepEqual((await readRun(runsDirectoryOf(made), retuned.runId))?.args, { who: "world", times: 1 });
		const finished = dataOf(await engine.waitFor(retuned.runId, 10_000));
		assert.equal(finished.run.status, "completed");
	});

	it("are inherited by the successor of an amend with a new script, unless the call gives others", async () => {
		const made = await withGreet();
		const engine = engineOf(made);
		const runId = await stoppedGreet(made, engine);
		// A second ask stays in the ask, so a run that reaches it goes on until something stops it.
		made.runner.onAsk = (ask) => {
			if (ask.request.instructions.startsWith("second")) return;
			ask.say("again");
		};
		const other = `${GREET}\n// once more`;
		await writeFile(join(made.cwd, "again.workflow.ts"), `${GREET}\n// and again`);

		const inherited = dataOf(await engine.amendRun({ runId, origin: { kind: "script", text: other } }));
		await untilThat(() => made.runner.asks.length >= 3, "the successor to ask");
		assert.equal(made.runner.asked[2], SECOND);
		assert.deepEqual((await readRun(runsDirectoryOf(made), inherited.runId))?.args, { who: "world", times: 1 });

		// The predecessor goes on in its second ask: the arguments of a new script are checked before it is stopped.
		const wrong = await engine.amendRun({
			runId: inherited.runId,
			origin: { kind: "path", path: "again.workflow.ts", args: { who: 7 } },
		});
		assert.equal((wrong as { code: string }).code, "invalid_params");
		assert.equal(engine.run(inherited.runId)?.status, "running", "a refused amend stops nothing");

		const given = dataOf(
			await engine.amendRun({ runId: inherited.runId, origin: { kind: "saved", name: "greet", args: { who: "mars" } } }),
		);
		await untilThat(() => made.runner.asks.length >= 5, "the two asks of the successor");
		assert.deepEqual(made.runner.asked.slice(3), ["first mars 1", 'second {"who":"mars","times":1}']);
		assert.deepEqual((await readRun(runsDirectoryOf(made), given.runId))?.args, { who: "mars", times: 1 });
		await engine.stop({ runId: given.runId });
	});
});

describe("an amend", () => {
	it("makes the worktree of each subagent of its predecessor again from its patch, and removes the old one", async () => {
		const made = await world();
		makeRepository(made);
		buildInWorktree(made);
		const engine = engineOf(made);
		const first = dataOf(await engine.createWorkflow({ name: "Amendable", origin: { kind: "script", text: IN_A_WORKTREE } }));
		await untilThat(() => made.runner.asks.length === 2, "the second ask, which stays in the ask");
		const key = agentKey({ name: "builder" });
		const predecessor = engine.run(first.runId) as RunRecord;
		const before = predecessor.agents[0]?.worktree;
		assert.ok(before !== undefined, "the subagent has its worktree");
		const patch = await readFile(join(directoryOf(predecessor), before.patchPath), "utf8");
		assert.match(patch, /\+made/);
		await engine.stop({ runId: first.runId });

		const amended = await engine.amendRun({
			runId: first.runId,
			origin: { kind: "script", text: `${IN_A_WORKTREE}\n// once more` },
			options: { maxConcurrency: 3 },
		});
		assert.ok(amended.ok, `the amend starts: ${JSON.stringify(amended)}`);
		assert.notEqual(amended.data.runId, first.runId);
		const successor = engine.run(amended.data.runId) as RunRecord;
		assert.deepEqual(successor.agents[0]?.worktree, { ...before, branch: `wf/${successor.id}/${key}` });
		assert.equal(
			await readFile(join(directoryOf(successor), before.patchPath), "utf8"),
			patch,
			"the patch is kept in the new run too",
		);
		assert.equal(
			await readFile(join(directoryOf(successor), before.path, "made.txt"), "utf8"),
			"made\n",
			"the new worktree holds the patch of the old one",
		);
		await assert.rejects(access(join(directoryOf(predecessor), before.path)), "the old worktree is removed");
		assert.equal(gitIn(made.cwd, "branch", "--list", before.branch), "", "and so is its branch");
		const registered = gitIn(made.cwd, "worktree", "list", "--porcelain");
		assert.equal(
			registered.split("\n\n").filter((block) => block.includes(key)).length,
			1,
			"one worktree of the subagent is left",
		);

		await untilThat(() => made.runner.asks.length === 3, "the ask that stayed, asked again");
		assert.equal(
			made.runner.asks[2]?.request.cwd,
			join(directoryOf(successor), before.path),
			"the subagent works in the new worktree",
		);
		await engine.stop({ runId: successor.id });
	});

	it("supersedes its predecessor, copies its sessions, imports its finished work, and asks nothing", async () => {
		const made = await world();
		const engine = engineOf(made);
		const first = await engine.createWorkflow({ name: "Amendable", origin: { kind: "script", text: ONE_ASK } });
		assert.ok(first.ok);
		const askedBefore = made.ui.customs;
		const before = dataOf(await engine.waitFor(first.data.runId, 10_000)).run.id;
		const key = agentKey({ name: "reviewer" });
		const predecessor = engine.run(before) as RunRecord;
		await mkdir(join(directoryOf(predecessor), "sessions"), { recursive: true });
		const session = `2026-11-24T10-00-00_0_${key}.jsonl`;
		await writeFile(join(directoryOf(predecessor), "sessions", session), '{"type":"session"}\n');
		// A subagent of the fork context keeps its copy beside it, which an amend carries over whole.
		const fork = `2026-11-24T10-00-00-000Z_${key}.fork.jsonl`;
		await writeFile(join(directoryOf(predecessor), "sessions", fork), '{"type":"session"}\n');

		const amended = await engine.amendRun({
			runId: before,
			origin: { kind: "script", text: `${ONE_ASK}\n// one more line` },
			options: { maxConcurrency: 3 },
		});
		assert.ok(amended.ok, `the amend starts: ${JSON.stringify(amended)}`);
		assert.notEqual(amended.data.runId, before);
		assert.equal(made.ui.customs, askedBefore, "an amend of a run this session started asks nothing");

		const successor = engine.run(amended.data.runId) as RunRecord;
		assert.equal(successor.importedFrom, before);
		assert.equal(successor.options.maxConcurrency, 3);
		assert.equal(await readFile(join(directoryOf(successor), "sessions", session), "utf8"), '{"type":"session"}\n');
		assert.equal(
			await readFile(join(directoryOf(successor), "sessions", fork), "utf8"),
			'{"type":"session"}\n',
			"the fork session of the agent is copied too",
		);
		assert.equal(await readFile(originalPath(directoryOf(successor)), "utf8"), `${ONE_ASK}\n// one more line`);
		assert.equal((await readRun(runsDirectoryOf(made), before))?.status, "superseded");
		assert.equal((engine.run(before) as RunRecord).status, "superseded");

		const settled = dataOf(await engine.waitFor(amended.data.runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.steps[0].state, "cached", "the finished ask is imported by key");
		assert.equal(made.runner.asks.length, 1, "nothing runs again");
	});

	it("stops a running predecessor first", async () => {
		const made = await world();
		const engine = engineOf(made);
		const before = await hangingRun(made, engine);
		const amended = await engine.amendRun({ runId: before, options: { mcp: true } });
		assert.ok(amended.ok, `the amend starts: ${JSON.stringify(amended)}`);
		const predecessor = engine.run(before) as RunRecord;
		assert.equal(predecessor.status, "superseded");
		assert.equal(predecessor.stopReason, "model");
		await untilThat(() => made.runner.asks.length === 2, "the successor to ask its own subagent");
		await engine.stop({ runId: amended.data.runId });
	});

	it("is refused as script_unchanged when the script is the one the predecessor ran", async () => {
		const made = await world();
		const engine = engineOf(made);
		const first = await engine.createWorkflow({ name: "Same", origin: { kind: "script", text: ONE_ASK } });
		assert.ok(first.ok);
		await engine.waitFor(first.data.runId, 10_000);
		const again = await engine.amendRun({ runId: first.data.runId, origin: { kind: "script", text: ONE_ASK } });
		assert.equal((again as { code: string }).code, "script_unchanged");
	});

	it("without a script copies the three files of the predecessor and changes only the settings", async () => {
		const made = await world();
		const engine = engineOf(made);
		const first = await engine.createWorkflow({
			name: "Settings",
			origin: { kind: "script", text: ONE_ASK },
			limits: { timeoutMs: 60_000 },
		});
		assert.ok(first.ok);
		await engine.waitFor(first.data.runId, 10_000);
		const amended = await engine.amendRun({
			runId: first.data.runId,
			options: { maxConcurrency: 2, subagentModel: "openai/gpt-5" },
		});
		assert.ok(amended.ok, `the amend starts: ${JSON.stringify(amended)}`);
		const predecessor = engine.run(first.data.runId) as RunRecord;
		const successor = engine.run(amended.data.runId) as RunRecord;
		assert.equal(successor.name, "Settings");
		assert.equal(successor.options.subagentModel, "openai/gpt-5");
		assert.equal(successor.options.maxConcurrency, 2);
		assert.equal(successor.limits.timeoutMs, 60_000, "an omitted limit keeps the predecessor's value");
		for (const file of [originalPath, effectivePath, compiledPath]) {
			assert.equal(await readFile(file(directoryOf(successor)), "utf8"), await readFile(file(directoryOf(predecessor)), "utf8"));
		}
		assert.notEqual(successor.effectivePath, predecessor.effectivePath);
		await engine.waitFor(amended.data.runId, 10_000);
		// The finished ask is imported, so nothing runs again; the model of the run is what the record holds.
		assert.equal(made.runner.requests.length, 1);
	});

	it("with only a concurrency retunes a running run in place", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		const retuned = await engine.amendRun({ runId, options: { maxConcurrency: 4 } });
		assert.ok(retuned.ok);
		assert.equal(retuned.data.runId, runId);
		assert.equal(retuned.data.status, "running");
		assert.equal((engine.run(runId) as RunRecord).options.maxConcurrency, 4);
		assert.equal(made.runner.asks.length, 1, "nothing is stopped and nothing runs again");
		await engine.stop({ runId });
	});

	it("retunes a running run in place when an RPC update gives only a concurrency", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		const retuned = await engine.update({ runId, settings: { max_concurrency: 4 } });
		assert.ok(retuned.ok, `the update takes: ${JSON.stringify(retuned)}`);
		assert.equal(retuned.data.runId, runId);
		assert.equal(retuned.data.status, "running");
		assert.equal((engine.run(runId) as RunRecord).options.maxConcurrency, 4);
		assert.equal(made.runner.asks.length, 1, "nothing is stopped and nothing runs again");
		await engine.stop({ runId });
	});

	it("resets the model of a run to the session's when an update gives null", async () => {
		const made = await world();
		const engine = engineOf(made, { context: engineContextOf(made.ui, { ...made.facts, model: "anthropic/claude-sonnet-5" }) });
		made.runner.onAsk = () => undefined;
		const first = await engine.createWorkflow({
			name: "Model",
			origin: { kind: "script", text: ONE_ASK },
			options: { subagentModel: "openai/gpt-5" },
		});
		assert.ok(first.ok, `the run starts: ${JSON.stringify(first)}`);
		await untilThat(() => made.runner.asks.length > 0, "the ask to start");
		const amended = await engine.update({ runId: first.data.runId, settings: { subagent_model: null } });
		assert.ok(amended.ok, `the update takes: ${JSON.stringify(amended)}`);
		assert.equal((engine.run(amended.data.runId) as RunRecord).options.subagentModel, "anthropic/claude-sonnet-5");
		await engine.stop({ runId: amended.data.runId });
	});

	it("reads a null model of a spawn as the session's, not as the default of the settings", async () => {
		const made = await world({ subagentModel: "google/gemini-3-pro" });
		const engine = engineOf(made, { context: engineContextOf(made.ui, { ...made.facts, model: "anthropic/claude-sonnet-5" }) });
		const started = await engine.spawn({ kind: "script", script: ONE_ASK, subagent_model: null });
		assert.ok(started.ok, `the spawn starts: ${JSON.stringify(started)}`);
		assert.equal((engine.run(started.data.runId) as RunRecord).options.subagentModel, "anthropic/claude-sonnet-5");
		await engine.waitFor(started.data.runId, 10_000);
	});

	it("approves a confirm that retunes in place without asking, and answers invalid params as a refusal", async () => {
		const made = await world();
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine);
		assert.equal(await engine.confirm({ method: "update", params: { runId, settings: { max_concurrency: 4 } } }), true);
		assert.deepEqual(made.ui.open, [], "a retune changes nothing the user is asked about");
		assert.deepEqual(await engine.confirm({ method: "update", params: { runId, settings: { max_concurrency: 0 } } }), {
			code: "invalid_params",
			message:
				"The concurrency of a run must be a whole number from 1 to 5, the session's maxConcurrentSubagentsPerSession; 0 was given.",
		});
		assert.deepEqual(made.ui.open, [], "invalid params open no dialog");
		await engine.stop({ runId });
	});

	it("leaves no draft behind when the directory of the run cannot be made", async () => {
		const made = await world();
		const engine = engineOf(made);
		const project = projectDir(made.storageDir, projectKey(made.cwd));
		await mkdir(runsDir(project), { recursive: true });
		await chmod(runsDir(project), 0o500);
		try {
			const failed = await engine.createWorkflow({ name: "Unmade", origin: { kind: "script", text: ONE_ASK } });
			assert.equal((failed as { code: string }).code, "invalid_params");
			assert.match((failed as { message: string }).message, /could not be made/);
			assert.deepEqual(filesUnder(draftsDir(project)), [], "the draft of a run that never was leaves nothing");
		} finally {
			await chmod(runsDir(project), 0o700).catch(() => {});
		}
	});

	it("is refused before the predecessor is stopped when the tree of the workspace is not clean and a subagent has a worktree", async () => {
		const made = await world();
		makeRepository(made);
		buildInWorktree(made);
		const engine = engineOf(made);
		const first = dataOf(await engine.createWorkflow({ name: "Amendable", origin: { kind: "script", text: IN_A_WORKTREE } }));
		await untilThat(() => made.runner.asks.length === 2, "the second ask, which stays in the ask");
		const predecessor = engine.run(first.runId) as RunRecord;
		const worktree = predecessor.agents[0]?.worktree;
		assert.ok(worktree !== undefined, "the subagent has its worktree");
		// A later step of the script applied the patch in the workspace, as the worktree rules say: the tree is not clean.
		gitIn(made.cwd, "apply", join(directoryOf(predecessor), worktree.patchPath));
		const origin = { kind: "script" as const, text: `${IN_A_WORKTREE}\n// once more` };

		const refused = await engine.amendRun({ runId: first.runId, origin });
		assert.equal((refused as { code: string }).code, "WorktreeUnavailable");
		assert.match((refused as { message: string }).message, /not clean/);
		assert.equal(engine.run(first.runId)?.status, "running", "the predecessor goes on");
		assert.equal(made.runner.inFlight, 1, "nothing was stopped");
		assert.deepEqual(runIdsOf(made), [first.runId], "no successor was made");
		// The same is found before anything is asked over RPC.
		const overRpc = await engine.confirm({ method: "update", params: { runId: first.runId, script: origin.text } });
		assert.deepEqual(overRpc, { code: "WorktreeUnavailable", message: (refused as { message: string }).message });
		assert.equal(made.ui.customs, 1, "the run was started with one confirmation, and the amend asked nothing");

		// The change is taken back: the amend goes through.
		gitIn(made.cwd, "apply", "-R", join(directoryOf(predecessor), worktree.patchPath));
		const amended = await engine.amendRun({ runId: first.runId, origin });
		assert.ok(amended.ok, `the amend starts: ${JSON.stringify(amended)}`);
		await untilThat(() => made.runner.asks.length === 3, "the ask that stayed, asked again");
		await engine.stop({ runId: amended.data.runId });
	});

	it("puts its predecessor back as stopped when the successor cannot be made, and says so", async () => {
		const made = await world();
		makeRepository(made);
		buildInWorktree(made);
		const engine = engineOf(made);
		const first = dataOf(await engine.createWorkflow({ name: "Broken", origin: { kind: "script", text: IN_A_WORKTREE } }));
		await untilThat(() => made.runner.asks.length === 2, "the second ask, which stays in the ask");
		const predecessor = engine.run(first.runId) as RunRecord;
		const worktree = predecessor.agents[0]?.worktree;
		assert.ok(worktree !== undefined, "the subagent has its worktree");
		// The patch of the worktree is there and is no patch: nothing that can be told before the predecessor
		// is stopped is wrong, and the worktree of the successor cannot be made from it.
		const patch = join(directoryOf(predecessor), worktree.patchPath);
		await writeFile(patch, "this is no patch\n");

		const failed = await engine.amendRun({
			runId: first.runId,
			origin: { kind: "script", text: `${IN_A_WORKTREE}\n// once more` },
		});
		assert.equal((failed as { code: string }).code, "invalid_params");
		const message = (failed as { message: string }).message;
		assert.match(message, /could not be made/i);
		assert.match(message, new RegExp(first.runId), "the message names the predecessor");
		assert.match(message, /stopped/, "and says that it is stopped");
		assert.match(message, /resume/i, "and what can be done with it");
		const after = engine.run(first.runId) as RunRecord;
		assert.equal(after.status, "stopped", "the predecessor is no longer superseded");
		assert.equal(after.stopReason, "model", "it was stopped for the amend, and that is what it is");
		assert.equal((await readRun(runsDirectoryOf(made), first.runId))?.status, "stopped", "as the disk holds it");
		assert.deepEqual(runIdsOf(made), [first.runId], "the successor that could not be made left nothing");

		// So the user can resume it, in the worktree it kept.
		assert.ok((await engine.resume({ runId: first.runId }, { card: false })).ok);
		await untilThat(() => made.runner.asks.length === 3, "the ask that stayed, asked again");
		assert.equal(made.runner.asks[2]?.request.cwd, join(directoryOf(after), worktree.path), "in its own worktree");
		await engine.stop({ runId: first.runId });
	});

	it("asks no hole again that its predecessor filled when it keeps the script: the run goes on as it stood", async () => {
		/** A script with a hole the main agent fills before its one ask. */
		const WITH_HOLE = [
			'phase("Plan")',
			'const worker = agent("worker", "You do the work.");',
			'const plan = await hole<string>("how", "how the work is done");',
			"return await worker.ask(plan);",
		].join("\n");
		const made = await world({ autoApprove: true });
		const engine = engineOf(made);
		const first = dataOf(await engine.createWorkflow({ name: "Holed", origin: { kind: "script", text: WITH_HOLE } }));
		const waiting = dataOf(await engine.waitFor(first.runId, 10_000));
		const holeId = waiting.holes[0]?.id as string;
		assert.ok((await engine.fillHole(first.runId, holeId, { text: 'return "chosen";', path: "fill.ts" })).ok);
		assert.equal(dataOf(await engine.waitFor(first.runId, 10_000)).returnValue, "done: chosen");

		const amended = dataOf(await engine.amendRun({ runId: first.runId, options: { mcp: true } }));
		const done = dataOf(await engine.waitFor(amended.runId, 10_000));
		assert.equal(done.run.status, "completed");
		assert.equal(done.returnValue, "done: chosen", "the run came to what it came to, with its hole filled");
		const successor = engine.run(amended.runId) as RunRecord;
		assert.deepEqual(
			successor.holes.map((hole) => [hole.id, hole.status]),
			[[holeId, "filled"]],
			"the hole of the predecessor is filled in the successor too",
		);
		assert.deepEqual(
			successor.steps.map((step) => step.state),
			["cached"],
			"the ask is imported by key",
		);
		assert.equal(made.runner.asks.length, 1, "nothing runs again");
		assert.equal(
			made.pi.messages.filter((message) => message.details?.kind === "hole").length,
			1,
			"the hole is not announced again",
		);
		const directory = directoryOf(successor);
		assert.match(
			await readFile(effectivePath(directory), "utf8"),
			/return "chosen";/,
			"the script of the successor has the fill",
		);
		assert.deepEqual(
			filesUnder(directory)
				.filter((file) => file.startsWith("fills/"))
				.sort(),
			[`fills/${holeId}.json`, `fills/${holeId}.ts`].sort(),
			"and its fills are carried over",
		);
	});

	it("reads what the predecessor finished once it is stopped, so that an ask it finished meanwhile runs no more", async () => {
		/** A script of two subagents that ask at the same time. */
		const TWO_ASKS = [
			'phase("Both")',
			'const first = agent("first", "You answer.");',
			'const second = agent("second", "You answer.");',
			"const [one, two] = await Promise.all([first.ask('one'), second.ask('two')]);",
			"return [one, two];",
		].join("\n");
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => {
			if (ask.request.instructions === "one") ask.say("one");
		};
		const runId = dataOf(await engine.createWorkflow({ name: "Late", origin: { kind: "script", text: TWO_ASKS } })).runId;
		await untilThat(() => made.runner.asks.length === 2, "both asks");

		// The confirmation of the amend stays open: the user thinks it over while the second ask finishes.
		made.ui.hold = true;
		const amend = { runId, settings: { mcp: true } };
		const confirming = engine.confirm({ method: "update", params: amend });
		await untilThat(() => made.ui.open.length === 1, "the confirmation");
		made.runner.asks[1]?.say("two");
		await untilThat(
			() => (engine.run(runId)?.steps ?? []).every((step) => step.state === "done"),
			"the second ask to finish meanwhile",
		);
		made.ui.close("approved");
		assert.equal(await confirming, true);

		const updated = await engine.update(amend);
		assert.ok(updated.ok, JSON.stringify(updated));
		const done = dataOf(await engine.waitFor(updated.data.runId, 10_000));
		assert.equal(done.run.status, "completed");
		assert.deepEqual(
			done.steps.map((step) => step.state),
			["cached", "cached"],
			"both asks are imported, the one that finished while the user thought too",
		);
		assert.equal(made.runner.asks.length, 2, "nothing runs again");
	});
});

describe("a delegation", () => {
	/** The end of an answer the notice cuts, and the length of what it carries of it. */
	function cutIn(runId: string): { end: string; carried: (line: string, head: string) => string } {
		const end = `… (cut after 2000 characters; workflow_run {"action": "get", "run_id": "${runId}"} returns all of it)`;
		return { end, carried: (line, head) => line.slice(head.length, -end.length) };
	}

	it("tells the model of each answer in the notice of a completed delegation, each cut where it is long, instead of the return value", async () => {
		const made = await world();
		const engine = engineOf(made);
		const summary = `summary ${"y".repeat(2_500)}`;
		made.runner.onAsk = (ask) => ask.say(ask.request.name === "tester" ? "12 passed" : summary);
		const started = dataOf(
			await engine.createDelegation({ tasks: [{ task: "Summarize the repository" }, { name: "tester", task: "Run the tests" }] }),
		);
		const runId = started.runId;
		assert.equal((await settledWithoutWaiting(engine, runId)).status, "completed");

		const notice = made.pi.messages.find((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.ok(notice, "the settle is told to the model");
		const lines = notice.content.split("\n");
		const { end, carried } = cutIn(runId);
		assert.equal(lines[0], `Run "Delegate: 2 tasks" (${runId}) completed.`);
		assert.equal(lines[1], "Tasks: 2 answered · 0 failed · 0 without an answer.");
		assert.equal(lines[2], `  task1 (agent-1): ${JSON.stringify(summary).slice(0, 2_000)}${end}`);
		assert.equal(carried(lines[2] ?? "", "  task1 (agent-1): ").length, 2_000, "no more than 2,000 characters of the answer");
		assert.equal(lines[3], '  task2 (tester): "12 passed"');
		assert.equal(
			lines[4],
			`Next: no call is needed; tell the user what the run produced. For its steps, log, and artifacts call workflow_run {"action": "get", "run_id": "${runId}"}.`,
		);
		assert.equal(lines.length, 5, `the return value, which says the same, is left out: ${JSON.stringify(lines)}`);
		// What reads the details besides the model has the whole of every answer.
		assert.deepEqual(notice.details, {
			kind: "completed",
			runId,
			name: "Delegate: 2 tasks",
			value: { task1: summary, task2: "12 passed" },
			reported: 0,
		});
	});

	it("tells the model of each task in the notice of a delegation that errored: the answers that came, and the failure with its error", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => {
			if (ask.request.name === "tester") ask.fail("AgentFailed", "the tests timed out");
			else ask.say(`${ask.request.name} done ${"x".repeat(2_500)}`);
		};
		const started = dataOf(
			await engine.createDelegation({
				tasks: [
					{ task: "Summarize the repository" },
					{ name: "tester", task: "Run the tests" },
					{ name: "shipper", task: "Ship it" },
				],
			}),
		);
		const runId = started.runId;
		const record = await settledWithoutWaiting(engine, runId);
		assert.equal(record.status, "errored");
		assert.equal(record.result, undefined, "an errored run keeps no return value");

		const notice = made.pi.messages.find((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.ok(notice, "the settle is told to the model");
		const lines = notice.content.split("\n");
		const { end, carried } = cutIn(runId);
		assert.equal(lines[0], `Run "Delegate: 3 tasks" (${runId}) errored.`);
		assert.equal(
			lines[1],
			`Error: TaskFailed at ${record.error?.location}: Task task2 ("tester") failed with AgentFailed: the tests timed out. The answers of task1, task3 are reported.`,
		);
		assert.equal(lines[2], `Script: ${record.scriptPath}`);
		assert.equal(lines[3], "Tasks: 2 answered · 1 failed · 0 without an answer.");
		assert.equal(lines[4], `  task1 (agent-1): ${JSON.stringify(`agent-1 done ${"x".repeat(2_500)}`).slice(0, 2_000)}${end}`);
		assert.equal(carried(lines[4] ?? "", "  task1 (agent-1): ").length, 2_000, "no more than 2,000 characters of the answer");
		assert.equal(lines[5], "  task2 (tester): failed: the tests timed out");
		assert.equal(lines[6], `  task3 (shipper): ${JSON.stringify(`shipper done ${"x".repeat(2_500)}`).slice(0, 2_000)}${end}`);
		assert.equal(
			lines.length,
			8,
			`the answers the script reported are not listed a second time: ${JSON.stringify(lines.slice(7))}`,
		);
		assert.match(
			lines[7] ?? "",
			/^Next: call workflow_run \{"action": "get", "run_id": "wf-[a-z0-9]+"\} to see which step failed/,
		);
	});

	it("asks for no confirmation and runs like any other run", async () => {
		const made = await world();
		const engine = engineOf(made);
		const started = await engine.createDelegation({
			tasks: [{ task: "Summarize the repository" }, { name: "tester", task: "Run the tests" }],
		});
		assert.ok(started.ok, `the delegation starts: ${JSON.stringify(started)}`);
		assert.equal(made.ui.customs, 0);
		assert.equal(made.ui.confirmations.length, 0);
		const settled = dataOf(await engine.waitFor(started.data.runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.run.source.kind, "delegate");
		const record = engine.run(started.data.runId) as RunRecord;
		assert.equal(record.scriptPath, record.effectivePath);
		assert.ok(record.scriptPath.endsWith("effective.ts"));
		assert.equal(record.name, "Delegate: 2 tasks");
		assert.deepEqual(
			made.runner.requests.map((request) => request.name),
			["agent-1", "tester"],
		);
		assert.equal(made.runner.requests[1].model, undefined, "a task of a delegation names no model of its own");
		assert.deepEqual(
			record.phases.map((phase) => phase.name),
			["Task 1: Summarize the repository", "Task 2: Run the tests"],
		);
	});

	it("asks with the confirmation when confirmDelegate is set", async () => {
		const made = await world({ confirmDelegate: true });
		const engine = engineOf(made);
		made.ui.hold = true;
		const starting = engine.createDelegation({ tasks: [{ task: "Summarize the repository" }] });
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		made.ui.close("rejected");
		const refused = await starting;
		assert.equal((refused as { code: string }).code, "rejected");
		assert.deepEqual(filesUnder(made.storageDir), []);

		made.ui.hold = false;
		const started = await engine.createDelegation({ tasks: [{ task: "Summarize the repository" }] });
		assert.ok(started.ok, `the delegation starts: ${JSON.stringify(started)}`);
		assert.equal(started.data.plan?.phases[0].name, "Task 1: Summarize the repository");
		await engine.waitFor(started.data.runId, 10_000);
	});

	it("fails before the run when a task names a definition that is not there", async () => {
		const made = await world();
		const engine = engineOf(made);
		const result = await engine.createDelegation({ tasks: [{ agent: "reviewer", task: "Review it" }] });
		assert.equal((result as { code: string }).code, "AgentDefinitionNotFound");
		const invalid = await engine.createDelegation({ tasks: [] });
		assert.equal((invalid as { code: string }).code, "invalid_params");
	});
});

describe("the caps of the session", () => {
	it("refuses a run beyond maxActiveRuns with limit_reached", async () => {
		const made = await world({ maxActiveRuns: 1 });
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine, "first");
		const second = await engine.createWorkflow({ name: "second", origin: { kind: "script", text: ONE_ASK } });
		assert.equal((second as { code: string }).code, "limit_reached");
		assert.equal(made.ui.customs, 1, "the cap is read before anything is asked");
		assert.equal(engine.limits().activeRuns, 1);
		await engine.stop({ runId });
		made.runner.onAsk = (ask) => ask.say("ok");
		const third = await engine.createWorkflow({ name: "third", origin: { kind: "script", text: ONE_ASK } });
		assert.ok(third.ok, `a settled run frees the cap: ${JSON.stringify(third)}`);
		await engine.waitFor(third.data.runId, 10_000);
	});

	it("refuses a run when the spawn cap of the session is reached, and counts the spawns", async () => {
		const made = await world({ maxSpawnsPerSession: 1 });
		const engine = engineOf(made);
		const first = await engine.createWorkflow({ name: "first", origin: { kind: "script", text: ONE_ASK } });
		assert.ok(first.ok);
		await engine.waitFor(first.data.runId, 10_000);
		assert.equal(engine.run(first.data.runId)?.spawns, 1);
		const second = await engine.createWorkflow({ name: "second", origin: { kind: "script", text: ONE_ASK } });
		assert.equal((second as { code: string }).code, "limit_reached");
		assert.match((second as { message: string }).message, /maxSpawnsPerSession \(1\)/);
		const limits = engine.limits();
		assert.equal(limits.usedSpawns, 1);
		assert.equal(limits.remainingSpawns, 0);
		assert.equal(limits.maxSpawnsPerSession, 1);
	});

	/** What two calls answered, as `ok` or as the code of their refusal. */
	function codesOf(both: ReadonlyArray<EngineResult<unknown>>): string[] {
		return both.map((answer) => (answer.ok ? "ok" : answer.code));
	}

	it("keeps a place of one for two runs asked for at once: the second is refused before anything is asked", {
		timeout: 30_000,
	}, async () => {
		const made = await world({ maxActiveRuns: 1 });
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const both = await Promise.all([
			engine.createDelegation({ tasks: [{ task: "one" }] }),
			engine.createDelegation({ tasks: [{ task: "two" }] }),
		]);
		assert.deepEqual(codesOf(both), ["ok", "limit_reached"], JSON.stringify(both));
		const started = both[0];
		assert.ok(started.ok);
		const runId = started.data.runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask of the one run to start");
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(made.runner.asks.length, 1, "one run goes on, not two");
		assert.equal(engine.limits().activeRuns, 1);
		assert.equal(made.ui.widgets.filter((widget) => widget.key === "pi-subflow" && !widget.removed).length, 1);

		// The refused call kept no place: once the run is stopped another starts.
		await engine.stop({ runId });
		const third = await engine.createDelegation({ tasks: [{ task: "three" }] });
		assert.ok(third.ok, `the place of a refused call is nobody's: ${JSON.stringify(third)}`);
		await engine.stop({ runId: third.data.runId });
	});

	it("counts a place a call holds while the user is asked, and gives it back when nothing starts", {
		timeout: 30_000,
	}, async () => {
		const made = await world({ maxActiveRuns: 1 });
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		made.ui.hold = true;
		const asking = engine.createWorkflow({ name: "At the dialog", origin: { kind: "script", text: ONE_ASK } });
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		const beside = await engine.createWorkflow({ name: "Beside it", origin: { kind: "script", text: ONE_ASK } });
		assert.equal(beside.ok ? "ok" : beside.code, "limit_reached", "a run that waits for the user holds its place");
		assert.equal(made.ui.customs, 1, "the second is refused before anything is asked");

		// The user says no: the place is free again, and a call that fails gives its place back too.
		made.ui.close("rejected");
		assert.equal((await asking).ok, false);
		const broken = await engine.createWorkflow({
			name: "Broken",
			origin: { kind: "script", text: 'const count: number = "two";\nreturn count;' },
		});
		assert.equal(broken.ok ? "ok" : broken.code, "diagnostics");
		made.ui.hold = false;
		const next = await engine.createWorkflow({ name: "After", origin: { kind: "script", text: ONE_ASK } });
		assert.ok(next.ok, `nothing of what came before holds a place: ${JSON.stringify(next)}`);
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		made.runner.asks[0].say("done");
		await engine.waitFor(next.data.runId, 10_000);
	});

	it("resumes one of two stopped runs asked for at once", { timeout: 30_000 }, async () => {
		const made = await world({ maxActiveRuns: 1 });
		const engine = engineOf(made);
		const stopped: string[] = [];
		for (const name of ["first", "second"]) {
			// Each is stopped while its own ask goes on, so that each has an ask to replay.
			const asked = made.runner.asks.length;
			const runId = await hangingRun(made, engine, name);
			await untilThat(() => made.runner.asks.length === asked + 1, `the ask of ${name} to start`);
			await engine.stop({ runId });
			stopped.push(runId);
		}
		const cancelled = made.runner.asks.length;
		made.runner.onAsk = () => undefined;
		const both = await Promise.all(stopped.map((runId) => engine.resume({ runId })));
		assert.deepEqual(codesOf(both), ["ok", "LIMIT_REACHED"]);
		await untilThat(() => made.runner.asks.length === cancelled + 1, "the ask of the one run that resumed");
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(made.runner.asks.length, cancelled + 1, "one run goes on, not two");
		assert.equal(engine.limits().activeRuns, 1);
		for (const ask of made.runner.asks) {
			if (!ask.isDone) ask.say("done");
		}
	});
});

describe("a run of another session", () => {
	it("is answered with unknown_run by every method that names it", async () => {
		const made = await world();
		const owner = engineOf(made);
		const started = await owner.createWorkflow({ name: "Owned", origin: { kind: "script", text: ONE_ASK } });
		assert.ok(started.ok);
		const runId = started.data.runId;
		const other = engineOf(made, { sessionId: "session-2" });
		const codeOf = (result: unknown): string => (result as { code: string }).code;
		assert.equal(codeOf(other.snapshot(runId)), "unknown_run");
		assert.equal(codeOf(await other.waitFor(runId, 10)), "unknown_run");
		// The methods of the RPC surface answer with the codes of the server.
		assert.equal(codeOf(await other.stop({ runId })), "UNKNOWN_RUN");
		assert.equal(codeOf(await other.pause({ runId })), "UNKNOWN_RUN");
		assert.equal(codeOf(await other.resume({ runId })), "UNKNOWN_RUN");
		assert.equal(codeOf(await other.steer({ runId, agent: "reviewer", message: "hi" })), "UNKNOWN_RUN");
		assert.equal(codeOf(await other.answer(runId, "q-1", "yes")), "unknown_run");
		assert.equal(codeOf(await other.fillHole(runId, "hole#00000000", { text: "return 1;", path: "x.ts" })), "unknown_run");
		assert.equal(codeOf(await other.amendRun({ runId })), "unknown_run");
		assert.equal(other.run(runId)?.id, runId, "the record stays known, for a consumer to see it is another session's");
		assert.deepEqual(other.runs(), []);
		await owner.waitFor(runId, 10_000);
	});
});

describe("a workflow saved by the engine, and a delegation that continues", () => {
	it("saves a workflow without running anything, lists it, and starts a run from it", async () => {
		const made = await world();
		const engine = engineOf(made);
		const saved = await engine.save({
			name: "review",
			scope: "project",
			description: "Reviews a change",
			script: ONE_ASK,
			args: { who: { type: "string", default: "you" } },
		});
		assert.ok(saved.ok, JSON.stringify(saved));
		assert.equal(saved.data.name, "review");
		assert.equal(saved.data.scope, "project");
		assert.ok(existsSync(saved.data.path), "the file is where the scope puts it");
		assert.equal(saved.data.path, join(made.cwd, ".pi", "subflows", "review.workflow.ts"));
		assert.equal(made.runner.asks.length, 0, "save never runs anything");
		assert.equal(made.ui.customs, 0);
		await untilThat(() => engine.listSaved().workflows.length === 1, "the listing to know the workflow");
		assert.equal(engine.listSaved().damaged.length, 0);
		const again = await engine.save({ name: "review", scope: "project", script: ONE_ASK });
		assert.equal((again as { code: string }).code, "invalid_params", "a saved workflow is not written over");
		const started = await engine.createWorkflow({
			name: "From saved",
			origin: { kind: "saved", name: "review", args: { who: "me" } },
		});
		const settled = dataOf(await engine.waitFor(dataOf(started).runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(settled.run.source.label, "review");
		// The refusal names how to ask, and asking stores over the file.
		const refusal = await engine.save({ name: "review", scope: "project", description: "Again", script: ONE_ASK });
		assert.match(refusal.ok ? "" : refusal.message, /overwrite: true/);
		const over = await engine.save({ name: "review", scope: "project", description: "Again", script: ONE_ASK, overwrite: true });
		assert.ok(over.ok, JSON.stringify(over));
		assert.equal(over.data.description, "Again");
		assert.deepEqual(
			engine.listSaved().workflows.map((workflow) => workflow.description),
			["Again"],
		);
	});

	it("refuses a script that does not typecheck with its diagnostics, and stores nothing", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("done");
		const broken = await engine.save({
			name: "broken",
			scope: "project",
			description: "Broken.",
			script: ['phase("Count")', 'const count: number = "two";', 'await world.run("echo", ["done"]);', "return count;"].join(
				"\n",
			),
		});
		assert.equal(broken.ok ? "ok" : broken.code, "diagnostics", JSON.stringify(broken));
		const diagnostics = (broken as { data: unknown }).data as Array<{ message: string; line: number; path?: string }>;
		assert.ok(
			diagnostics.some((diagnostic) => /number/.test(diagnostic.message)),
			JSON.stringify(diagnostics),
		);
		assert.equal(
			diagnostics[0]?.path,
			join(made.cwd, ".pi", "subflows", "broken.workflow.ts"),
			"a diagnostic names the file of the script",
		);
		assert.ok(!existsSync(join(made.cwd, ".pi")), "nothing is stored, not even the directory");
		assert.deepEqual(engine.listSaved(), { workflows: [], damaged: [] });
		assert.equal(made.runner.asks.length, 0, "save never runs anything");

		// The script corrected is stored, and is what a run from it compiles.
		const fixed = await engine.save({
			name: "fixed",
			scope: "project",
			script: ['phase("Count")', "const count: number = 2;", 'await world.run("echo", ["done"]);', "return count;"].join("\n"),
		});
		assert.ok(fixed.ok, JSON.stringify(fixed));
		assert.deepEqual(
			engine.listSaved().workflows.map((workflow) => workflow.name),
			["fixed"],
		);
		const started = await engine.createWorkflow({ name: "From the fixed", origin: { kind: "saved", name: "fixed" } });
		assert.equal(dataOf(await engine.waitFor(dataOf(started).runId, 10_000)).returnValue, 2);
	});

	it("refuses with its diagnostics also a script stored over another, and leaves the file as it is", async () => {
		const made = await world();
		const engine = engineOf(made);
		const first = dataOf(await engine.save({ name: "audit", scope: "global", script: ONE_ASK }));
		const before = await readFile(first.path, "utf8");
		const broken = await engine.save({
			name: "audit",
			scope: "global",
			script: 'const count: number = "two";\nreturn count;',
			overwrite: true,
		});
		assert.equal(broken.ok ? "ok" : broken.code, "diagnostics");
		assert.equal(await readFile(first.path, "utf8"), before);
		assert.deepEqual(
			engine.listSaved().workflows.map((workflow) => [workflow.name, workflow.scope]),
			[["audit", "global"]],
		);
	});

	it("lists the saved workflows as they stand on every call, not as they stood when the session started", async () => {
		const made = await world();
		const engine = engineOf(made);
		assert.deepEqual(engine.listSaved(), { workflows: [], damaged: [] });
		const project = join(made.cwd, ".pi", "subflows");
		// A file written by hand after the session started.
		const byHand = `/* pi-subflow\n${JSON.stringify({ name: "by-hand", description: "Written by hand." }, null, "\t")}\n*/\n\nreturn "hand";\n`;
		await mkdir(project, { recursive: true });
		await writeFile(join(project, "by-hand.workflow.ts"), byHand);
		assert.deepEqual(
			engine.listSaved().workflows.map((workflow) => [workflow.name, workflow.description]),
			[["by-hand", "Written by hand."]],
		);

		// One another engine of the project stored, one that is damaged, and one that is gone.
		const other = engineOf(made);
		dataOf(await other.save({ name: "elsewhere", scope: "project", script: ONE_ASK }));
		await writeFile(join(project, "damaged.workflow.ts"), "/* pi-subflow\nnot json\n*/\nreturn 1;\n");
		const listing = engine.listSaved();
		assert.deepEqual(
			listing.workflows.map((workflow) => workflow.name),
			["by-hand", "elsewhere"],
		);
		assert.deepEqual(
			listing.damaged.map((damaged) => [damaged.name, damaged.scope]),
			[["damaged", "project"]],
		);
		await rm(join(project, "by-hand.workflow.ts"));
		assert.deepEqual(
			engine.listSaved().workflows.map((workflow) => workflow.name),
			["elsewhere"],
		);
	});

	it("continues the subagent of a run with a new task, on the session it copies", async () => {
		const made = await world();
		const engine = engineOf(made);
		const first = dataOf(await engine.createDelegation({ tasks: [{ task: "Summarize the repository" }] }));
		await engine.waitFor(first.runId, 10_000);
		const predecessor = engine.run(first.runId) as RunRecord;
		const agent = predecessor.agents[0] as AgentRecord;
		await mkdir(join(directoryOf(predecessor), "sessions"), { recursive: true });
		const session = `2026-11-24T10-00-00_0_${agent.key}.jsonl`;
		await writeFile(join(directoryOf(predecessor), "sessions", session), '{"type":"session"}\n');

		const resumed = dataOf(
			await engine.resumeDelegation({
				runId: first.runId,
				task: "Now list the risks",
				timeout_ms: 60_000,
			}),
		);
		const successor = engine.run(resumed.runId) as RunRecord;
		assert.equal(successor.resumedFrom, first.runId);
		assert.equal(successor.agents[0]?.name, agent.name, "the subagent keeps its name");
		assert.equal(await readFile(join(directoryOf(successor), "sessions", session), "utf8"), '{"type":"session"}\n');
		assert.equal(made.ui.customs, 0, "a delegation asks nothing without confirmDelegate");
		const settled = dataOf(await engine.waitFor(resumed.runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.equal(made.runner.requests[1].instructions, "Now list the risks");
		assert.equal(made.runner.requests[1].agentKey, agent.key, "the same subagent continues its conversation");
		// The time a task may take is the time of its subagent. The ask pays the
		// stretch between its start and the request out of its limit, so what is left of the 60 s the
		// call gives can be a millisecond or two short; it never goes above what the call gave.
		const left = made.runner.requests[1].timeoutMs;
		assert.ok(
			left !== undefined && left <= 60_000 && left > 59_000,
			`the resumed task keeps the 60 s of the call: ${left} ms left`,
		);
		assert.equal((engine.run(first.runId) as RunRecord).status, "completed", "the run it continues is not superseded");
		const unknown = await engine.resumeDelegation({ runId: "wf-unknown00000", task: "x" });
		assert.equal((unknown as { code: string }).code, "unknown_run");
	});

	it("carries the fork session of a subagent into the run that continues it, and does not fork again", async () => {
		const made = await world();
		// The fork reads the host session out of pi's agent directory, which the environment names.
		const variable = "PI_CODING_AGENT_DIR";
		const savedAgentDir = process.env[variable];
		process.env[variable] = made.agentDir;
		try {
			await carriesForkSession(made);
		} finally {
			if (savedAgentDir === undefined) delete process.env[variable];
			else process.env[variable] = savedAgentDir;
		}
	});
});

describe("the transcript of a subagent's session", () => {
	/** One entry of a session file of pi, which the transcript draws as one message. */
	const entry = (role: string, text: string): string =>
		`${JSON.stringify({ type: "message", message: { role, content: text } })}\n`;

	it("reads the session file again only when it grew, and shows a line that is being written once it is done", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Watched", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const record = engine.run(runId) as RunRecord;
		const sessions = join(directoryOf(record), "sessions");
		await mkdir(sessions, { recursive: true });
		const file = join(sessions, `0001_${record.agents[0]?.key ?? ""}.jsonl`);
		const first = entry("user", "first") + entry("assistant", "second");
		await writeFile(file, first);
		// The stamp of the file is put on a whole millisecond first, so a stamp that is set again is one the engine has seen.
		const stamp = await stat(file);
		await utimes(file, stamp.atime, stamp.mtime);
		const read = engine.transcript?.bind(engine);
		assert.ok(read);

		assert.deepEqual(read(runId, undefined, 20), [
			{ role: "user", text: "first" },
			{ role: "assistant", text: "second" },
		]);

		// The file is written over under a stamp that does not change: the transcript stays what it was, so it was not read again.
		await writeFile(file, entry("user", "third") + entry("assistant", "fourth"));
		await utimes(file, stamp.atime, stamp.mtime);
		assert.deepEqual(read(runId, undefined, 20), [
			{ role: "user", text: "first" },
			{ role: "assistant", text: "second" },
		]);

		// A file that grew is read from where the last read stopped: what was read before stays, and the new message joins it.
		await appendFile(file, entry("user", "fifth"));
		assert.deepEqual(read(runId, undefined, 20), [
			{ role: "user", text: "first" },
			{ role: "assistant", text: "second" },
			{ role: "user", text: "fifth" },
		]);

		// A last line the writer has not finished is left out, and shows once it is done.
		await appendFile(file, '{"type":"message","message":{"role":"assi');
		assert.deepEqual(read(runId, undefined, 20).at(-1), { role: "user", text: "fifth" });
		await appendFile(file, 'stant","content":"sixth"}}\n');
		assert.deepEqual(read(runId, undefined, 20).at(-1), { role: "assistant", text: "sixth" });
	});

	it("looks for the session of an agent again only when the file it found is gone", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Looked for", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const record = engine.run(runId) as RunRecord;
		const sessions = join(directoryOf(record), "sessions");
		const file = join(sessions, `0001_${record.agents[0]?.key ?? ""}.jsonl`);
		const read = engine.transcript?.bind(engine);
		assert.ok(read);

		// The same seam the pin tests reach: the map that pins the session file of a run to its agent.
		const pins = engine as unknown as { sessionFiles: Map<string, unknown> };
		const at = `${runId}\n${record.agents[0]?.key ?? ""}`;

		assert.deepEqual(read(runId, undefined, 20), [], "no session file, no messages");
		assert.ok(!pins.sessionFiles.has(at), "nothing is pinned while no file is found");

		await mkdir(sessions, { recursive: true });
		await writeFile(file, entry("user", "found"));
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "found" }]);
		assert.ok(pins.sessionFiles.has(at), "the pin holds the file it found while the file is there");

		// The sessions are listed again only when the file that was found is gone.
		await rm(file);
		assert.deepEqual(read(runId, undefined, 20), []);
		assert.ok(!pins.sessionFiles.has(at), "the pin drops the file once it is gone");
		await writeFile(file, entry("user", "found again"));
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "found again" }]);
	});

	it("refreshes the fallback pin once a second, and moves it to a strictly newer session the run wrote", async () => {
		// The clock is the engine's, so the test can put a second between the frames a monitor would draw.
		let now = 1_000_000;
		const made = await world();
		const engine = engineOf(made, { now: () => now });
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Refreshed", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const record = engine.run(runId) as RunRecord;
		const sessions = join(directoryOf(record), "sessions");
		const key = record.agents[0]?.key ?? "";
		const older = join(sessions, `0001_${key}.jsonl`);
		const newer = join(sessions, `0002_${key}.jsonl`);
		const read = engine.transcript?.bind(engine);
		assert.ok(read);

		// A run whose record names no session file (a resumed run before its first write) is the one the pin is for.
		assert.deepEqual(read(runId, undefined, 20), [], "no session file, no messages");
		await mkdir(sessions, { recursive: true });
		await writeFile(older, entry("user", "older"));
		// The stamp of the first file is put back a minute, so the second file is strictly newer however fast the writes land.
		const stamp = await stat(older);
		await utimes(older, stamp.atime, new Date(stamp.mtimeMs - 60_000));
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "older" }]);

		// The run writes a session of its own now (a resumed run does). A frame that comes before a second has passed stays on the pin.
		await writeFile(newer, entry("assistant", "newer"));
		now += 500;
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "older" }]);

		// The next frame after a second lists the sessions once, and the pin moves to the newer file.
		now += 500;
		assert.deepEqual(read(runId, undefined, 20), [{ role: "assistant", text: "newer" }]);
		// The moved pin holds: the following frame reads the newer file again without listing the directory.
		assert.deepEqual(read(runId, undefined, 20), [{ role: "assistant", text: "newer" }]);
	});

	it("moves the pin to a session the run wrote in the same millisecond as the pin's last write", async () => {
		// The clock is the engine's, so the test can put a second between the frames a monitor would draw.
		let now = 3_000_000;
		const made = await world();
		const engine = engineOf(made, { now: () => now });
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Same stamp", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const record = engine.run(runId) as RunRecord;
		const sessions = join(directoryOf(record), "sessions");
		const key = record.agents[0]?.key ?? "";
		const held = join(sessions, `0002_${key}.jsonl`);
		const written = join(sessions, `0001_${key}.jsonl`);
		const read = engine.transcript?.bind(engine);
		assert.ok(read);
		const pins = (engine as unknown as { sessionFiles: Map<string, { path: string }> }).sessionFiles;
		const at = `${runId}\n${key}`;

		// A run in the fallback pins what it finds.
		await mkdir(sessions, { recursive: true });
		await writeFile(held, entry("user", "held"));
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "held" }]);
		assert.equal(pins.get(at)?.path, held);

		// The run writes a session in the same millisecond the pinned file was last written: the
		// stamps are set to one whole millisecond they share. The new file is named so the listing
		// finds it first, since the scan keeps the first of two files with the same stamp and only
		// the file it names can take the pin over.
		await writeFile(written, entry("assistant", "written once"));
		const stamp = await stat(held);
		const same = new Date(Math.floor(stamp.mtimeMs));
		await utimes(held, stamp.atime, same);
		await utimes(written, stamp.atime, same);

		// The next frame past the throttle hands the pin over: the file is not older than the pin,
		// and it is not the pinned inode.
		now += 1_000;
		assert.deepEqual(read(runId, undefined, 20), [{ role: "assistant", text: "written once" }]);
		assert.equal(pins.get(at)?.path, written);
		// The moved pin holds: the following frame reads it again.
		now += 1_000;
		assert.deepEqual(read(runId, undefined, 20), [{ role: "assistant", text: "written once" }]);
		assert.equal(pins.get(at)?.path, written);
	});

	it("keeps the pin when the listing names another path for the same inode, so an identical stat does not flap it", async () => {
		// The clock is the engine's, so the test can put a second between the frames a monitor would draw.
		let now = 4_000_000;
		const made = await world();
		const engine = engineOf(made, { now: () => now });
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Linked", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const record = engine.run(runId) as RunRecord;
		const sessions = join(directoryOf(record), "sessions");
		const key = record.agents[0]?.key ?? "";
		const held = join(sessions, `0002_${key}.jsonl`);
		const linked = join(sessions, `0001_${key}.jsonl`);
		const read = engine.transcript?.bind(engine);
		assert.ok(read);
		const pins = (engine as unknown as { sessionFiles: Map<string, { path: string }> }).sessionFiles;
		const at = `${runId}\n${key}`;

		await mkdir(sessions, { recursive: true });
		await writeFile(held, entry("user", "held"));
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "held" }]);
		assert.equal(pins.get(at)?.path, held);

		// A second name for the same inode, named so the listing finds it first: the scan names a
		// different path, but what it stats is the pin itself, down to its stamp and its inode.
		linkSync(held, linked);

		// Frame after frame the pin stays where it was: the pin does not switch between the names.
		now += 1_000;
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "held" }]);
		assert.equal(pins.get(at)?.path, held);
		now += 1_000;
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "held" }]);
		assert.equal(pins.get(at)?.path, held);
	});

	it("keeps the session file the record names, and never lists the sessions for it", async () => {
		let now = 2_000_000;
		const made = await world();
		const engine = engineOf(made, { now: () => now });
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Recorded", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const record = engine.run(runId) as RunRecord;
		const sessions = join(directoryOf(record), "sessions");
		const key = record.agents[0]?.key ?? "";
		const read = engine.transcript?.bind(engine);
		assert.ok(read);

		// A run that got past its first write has the file in its record, the way the driver writes it.
		const agent = record.agents[0];
		assert.ok(agent);
		agent.sessionFile = `sessions/0001_${key}.jsonl`;
		await mkdir(sessions, { recursive: true });
		const recorded = join(sessions, `0001_${key}.jsonl`);
		await writeFile(recorded, entry("user", "recorded"));
		// The stamp is put back a minute, so a second file written next is strictly newer.
		const stamp = await stat(recorded);
		await utimes(recorded, stamp.atime, new Date(stamp.mtimeMs - 60_000));
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "recorded" }]);

		// A newer session appears in the directory, and frame after frame past the second stays on the file the record names.
		await writeFile(join(sessions, `0002_${key}.jsonl`), entry("assistant", "not looked at"));
		now += 5_000;
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "recorded" }]);
		now += 5_000;
		assert.deepEqual(read(runId, undefined, 20), [{ role: "user", text: "recorded" }]);

		// Not one frame listed the directory: a pin would have been made for a run in the fallback alone.
		const pins = (engine as unknown as { sessionFiles: Map<string, unknown> }).sessionFiles;
		assert.equal(pins.size, 0);
	});

	it("drops the transcript pin and the monitor snapshot of a run when it settles, and keeps them while it only pauses", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Cached", origin: { kind: "script", text: ONE_ASK } })).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		const record = engine.run(runId) as RunRecord;
		const key = record.agents[0]?.key ?? "";
		const sessions = join(directoryOf(record), "sessions");
		const file = join(sessions, `0001_${key}.jsonl`);
		await mkdir(sessions, { recursive: true });
		await writeFile(file, entry("user", "seen"));
		assert.deepEqual(engine.transcript?.(runId, undefined, 20), [{ role: "user", text: "seen" }]);

		// The same seam that reads the pins reaches the caches of the engine.
		const caches = engine as unknown as {
			sessionFiles: Map<string, unknown>;
			monitorSnapshots: Map<string, unknown>;
			monitorViewOf(runId: string): unknown;
		};
		caches.monitorViewOf(runId);
		const at = `${runId}\n${key}`;
		assert.ok(caches.sessionFiles.has(at), "the pin of the run is held while it goes");
		assert.ok(caches.monitorSnapshots.has(runId), "the monitor snapshot of the run is held while it goes");

		// A run that is merely paused is not settled: what it holds stays.
		const paused = await engine.pause({ runId });
		assert.ok(paused.ok, `the run pauses: ${JSON.stringify(paused)}`);
		assert.ok(caches.sessionFiles.has(at));
		assert.ok(caches.monitorSnapshots.has(runId));

		// The settle drops both, and the next view of the settled run resolves them again on its own.
		await engine.stop({ runId });
		assert.ok(!caches.sessionFiles.has(at), "the pin of the run is gone once it settles");
		assert.ok(!caches.monitorSnapshots.has(runId), "the monitor snapshot of the run is gone once it settles");
		assert.deepEqual(engine.transcript?.(runId, undefined, 20), [{ role: "user", text: "seen" }]);
		assert.ok(caches.sessionFiles.has(at), "the view re-pins the session on its own");
	});
});

describe("a resume that names an agent", () => {
	/** A script of two subagents that ask at the same time. */
	const TWO_AGENTS = [
		'phase("Both")',
		'const first = agent("first", "You answer.");',
		'const second = agent("second", "You answer.");',
		'const [one, two] = await Promise.all([first.ask("one"), second.ask("two")]);',
		"return [one, two];",
	].join("\n");

	it("lifts every pause of the run all the same, and routes only a message as a follow-up steer", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(await engine.createWorkflow({ name: "Lifted", origin: { kind: "script", text: TWO_AGENTS } })).runId;
		await untilThat(() => made.runner.asks.length === 2, "both asks to start");

		// Each agent is paused on its own: the run stays running, and both asks are held.
		assert.deepEqual(await engine.pause({ runId, agent: "first" }), { ok: true, data: { runId, status: "running" } });
		assert.deepEqual(await engine.pause({ runId, agent: "second" }), { ok: true, data: { runId, status: "running" } });
		assert.deepEqual(
			dataOf(engine.snapshot(runId)).steps.map((step) => step.state),
			["paused", "paused"],
		);

		// The pauses hold the two asks as they are: nothing starts again under a pause. The count is
		// read once the pause has had time to do any harm it could, so a pause that re-asks shows here.
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(made.runner.asks.length, 2, "no ask starts again while the pauses hold");

		// The resume names one agent and lifts both pauses all the same: only a pause scopes, never a resume.
		assert.deepEqual(await engine.resume({ runId, agent: "first" }), { ok: true, data: { runId, status: "running" } });
		await untilThat(
			() => dataOf(engine.snapshot(runId)).steps.every((step) => step.state === "running"),
			"both asks to run again",
		);
		assert.equal(made.runner.asks.length, 4, "the ask of the agent the resume did not name starts again too");
		assert.deepEqual(made.runner.steers, [], "an agent without a message has nothing routed to it");

		// A resume without an agent lifts what is held the same way.
		assert.deepEqual(await engine.pause({ runId, agent: "first" }), { ok: true, data: { runId, status: "running" } });
		assert.equal(dataOf(engine.snapshot(runId)).steps[0].state, "paused");
		assert.deepEqual(await engine.resume({ runId }), { ok: true, data: { runId, status: "running" } });
		await untilThat(() => dataOf(engine.snapshot(runId)).steps[0].state === "running", "the held ask to run again");
		assert.equal(made.runner.asks.length, 5, "the held ask of first starts once more");

		// The run goes on to settle: the ask of second answers where it stood, the one of first where it restarted.
		for (const ask of made.runner.asks) {
			if (!ask.isDone) ask.say(ask.request.name === "first" ? "first went on" : "second went on");
		}
		const settled = dataOf(await engine.waitFor(runId, 10_000));
		assert.equal(settled.run.status, "completed");
		assert.deepEqual(settled.returnValue, ["first went on", "second went on"]);
	});
});

describe("a usage ledger that cannot be written", () => {
	it("tells the user once that rows are lost, and keeps settling asks without telling again", async () => {
		const made = await world();
		const engine = engineOf(made);
		// A directory stands where the ledger belongs: every append fails with the error a disk
		// that cannot take writes would give, and no row of the session reaches the file.
		const ledger = join(made.storageDir, "usage.jsonl");
		await mkdir(ledger, { recursive: true });
		made.runner.onAsk = () => undefined;

		const first = dataOf(await engine.createWorkflow({ name: "First", origin: { kind: "script", text: ONE_ASK } }));
		await untilThat(() => made.runner.asks.length > 0, "the first ask to start");
		made.runner.asks[0].say("done", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 1 });
		await settledWithoutWaiting(engine, first.runId);

		const told = made.ui.notes.filter((note) => note.message.includes("usage ledger"));
		assert.equal(told.length, 1, `the failed append is told: ${JSON.stringify(made.ui.notes)}`);
		assert.equal(told[0].type, "warning");
		assert.ok(told[0].message.includes(ledger), `${told[0].message} names ${ledger}`);
		assert.match(told[0].message, /missing from the ledger/);

		// The next ask settles against the same broken ledger: the run is not held up by it, and
		// one broken disk does not put a warning on every settle of the session.
		const second = dataOf(await engine.createWorkflow({ name: "Second", origin: { kind: "script", text: ONE_ASK } }));
		await untilThat(() => made.runner.asks.length > 1, "the second ask to start");
		made.runner.asks[1].say("done too");
		await settledWithoutWaiting(engine, second.runId);
		assert.equal(made.ui.notes.filter((note) => note.message.includes("usage ledger")).length, 1);
	});
});

describe("the signal of the tool call", () => {
	/** What a call answers within `ms`; a call that hangs fails the test instead of holding it. */
	async function within<T>(call: Promise<T>, ms = 5000): Promise<T> {
		let timer: NodeJS.Timeout | undefined;
		const guard = new Promise<"still waiting">((resolve) => {
			timer = setTimeout(() => resolve("still waiting"), ms);
		});
		try {
			const answer = await Promise.race([call, guard]);
			if (answer === "still waiting") throw new Error(`the call did not end within ${ms} ms`);
			return answer;
		} finally {
			clearTimeout(timer);
		}
	}

	/** The code and the message of a call that did not start what it asked for. */
	function refusalOf(answer: EngineResult<unknown>): { ok: boolean; code: string; message: string } {
		return answer.ok ? { ok: true, code: "", message: "" } : { ok: false, code: answer.code, message: answer.message };
	}

	it("closes the confirmation dialog when the signal fires, starts nothing, and answers that the user cancelled", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		made.ui.hold = true;
		const controller = new AbortController();
		const starting = engine.createWorkflow(
			{ name: "Cancelled", origin: { kind: "script", text: ONE_ASK } },
			{ signal: controller.signal },
		);
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");

		controller.abort();
		const refusal = refusalOf(await within(starting));
		assert.deepEqual([refusal.ok, refusal.code], [false, "rejected"], "it is the result a rejection returns");
		assert.match(refusal.message, /user cancelled/);
		assert.equal(made.ui.open.length, 0, "the dialog is closed by the same signal");
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(filesUnder(made.storageDir), [], "nothing is written");
		assert.equal(made.runner.asks.length, 0, "no subagent is started");
		assert.equal(engine.limits().activeRuns, 0);
		assert.deepEqual(made.pi.messages, [], "nothing is told to the model");
		assert.equal(made.ui.widgets.length, 0, "no panel is set");
	});

	it("asks nothing for a signal that is aborted already, and starts nothing", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const controller = new AbortController();
		controller.abort();
		const answer = refusalOf(
			await engine.createWorkflow({ name: "Gone", origin: { kind: "script", text: ONE_ASK } }, { signal: controller.signal }),
		);
		assert.deepEqual([answer.ok, answer.code], [false, "rejected"]);
		assert.match(answer.message, /user cancelled/);
		assert.match(answer.message, /"Gone"/, "the message names the run that was not started");
		assert.equal(made.ui.customs, 0, "the user is asked for nothing");
		assert.deepEqual(filesUnder(made.storageDir), []);
		assert.equal(made.runner.asks.length, 0);
	});

	it("asks nothing when the signal fires while the script is compiled", async () => {
		const made = await world();
		const engine = engineOf(made);
		const controller = new AbortController();
		const starting = engine.createWorkflow(
			{ name: "Early", origin: { kind: "script", text: ONE_ASK } },
			{ signal: controller.signal },
		);
		controller.abort();
		const answer = refusalOf(await starting);
		assert.deepEqual([answer.ok, answer.code], [false, "rejected"]);
		assert.match(answer.message, /user cancelled/);
		assert.equal(made.ui.customs, 0, "a dialog opens for a call nobody waits for");
		assert.deepEqual(filesUnder(made.storageDir), []);
	});

	it("leaves a confirm that waits in RPC mode when the signal fires", async () => {
		const made = await world();
		let reached: () => void = () => undefined;
		const confirming = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const rpc = {
			...engineContextOf(made.ui, made.facts),
			mode: "rpc" as const,
			ui: {
				...engineUiOf(made.ui),
				confirm: (): Promise<boolean> => {
					reached();
					return new Promise<boolean>(() => undefined);
				},
			},
		};
		const engine = engineOf(made, { context: rpc });
		made.runner.onAsk = () => undefined;
		const controller = new AbortController();
		const starting = engine.createWorkflow(
			{ name: "Rpc gone", origin: { kind: "script", text: ONE_ASK } },
			{ signal: controller.signal },
		);
		await confirming;
		controller.abort();
		const answer = refusalOf(await within(starting));
		assert.deepEqual([answer.ok, answer.code], [false, "rejected"]);
		assert.match(answer.message, /user cancelled/);
		assert.equal(made.runner.asks.length, 0);
		assert.deepEqual(filesUnder(made.storageDir), []);
	});

	it("starts the run as before when the signal never fires, and gives its place back when the run settles", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		const controller = new AbortController();
		const started = await engine.createWorkflow(
			{ name: "Kept", origin: { kind: "script", text: ONE_ASK } },
			{ signal: controller.signal },
		);
		assert.ok(started.ok, `a call that is not aborted starts its run: ${JSON.stringify(started)}`);
		const runId = started.data.runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		made.runner.asks[0].say("kept");
		assert.equal(dataOf(await engine.waitFor(runId, 10_000)).run.status, "completed");
		assert.equal(engine.limits().activeRuns, 0, "the place of the run is given back when it settles");
	});

	it("starts nothing when the signal fires after the user approved and before the driver starts", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = () => undefined;
		made.ui.hold = true;
		const controller = new AbortController();
		const starting = engine.createWorkflow(
			{ name: "Too late", origin: { kind: "script", text: ONE_ASK } },
			{ signal: controller.signal },
		);
		await untilThat(() => made.ui.open.length === 1, "the confirmation dialog");
		made.ui.close("approved");
		controller.abort();
		const answer = refusalOf(await within(starting));
		assert.deepEqual([answer.ok, answer.code], [false, "rejected"]);
		assert.match(answer.message, /user cancelled/);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(filesUnder(made.storageDir), [], "the run that was approved is unmade again");
		assert.equal(made.runner.asks.length, 0);
		assert.equal(engine.limits().activeRuns, 0, "the place it took while it was made is given back");
	});
});

describe("what the engine counts and lists of the project", () => {
	/** The id no process has, as the owner of a run that a crash left going. */
	function deadPid(): number {
		const pid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
		assert.ok(pid !== undefined && pid > 0 && !isAlive(pid), `no process has the pid ${pid}`);
		return pid;
	}

	/** A record on the disk that reads as a run whose owner is gone: going on, with its ask in flight, as a crash leaves one. */
	async function lostRun(made: World, sessionId: string, name: string): Promise<RunRecord> {
		const engine = engineOf(made);
		const runId = await hangingRun(made, engine, name);
		await untilThat(() => dataOf(engine.snapshot(runId)).steps[0]?.state === "running", "the ask of the run to be in flight");
		const record = (await readRun(runsDirectoryOf(made), runId)) as RunRecord;
		await engine.stop({ runId });
		const id = `wf-${randomBytes(6).toString("hex")}`;
		const directory = join(runsDirectoryOf(made), id);
		await mkdir(directory, { recursive: true });
		const lost: RunRecord = {
			...structuredClone(record),
			id,
			sessionId,
			ownerPid: deadPid(),
			status: "running",
			originalPath: join(directory, "original.ts"),
			effectivePath: join(directory, "effective.ts"),
		};
		delete lost.stopReason;
		delete lost.endedAt;
		await writeRun(runsDirectoryOf(made), lost);
		return lost;
	}

	/** What a listing of the runs does: reads every run of the project from the disk again. */
	function readAgain(engine: ReturnType<typeof engineOf>): void {
		engine.runs();
	}

	it("counts in the fleet only the asks of the runs it drives: none of another session, and none of a run whose owner is gone", async () => {
		const made = await world();
		const first = engineOf(made);
		made.runner.onAsk = () => undefined;
		const runId = dataOf(
			await first.createWorkflow({ name: "Live in session-1", origin: { kind: "script", text: ONE_ASK } }),
		).runId;
		await untilThat(() => made.runner.asks.length === 1, "the ask to start");
		assert.equal(first.fleet().totalActive, 1, "the engine that drives the run counts its ask");
		assert.equal(first.fleet().entries[0]?.agent, "reviewer");

		const second = engineOf(made, { sessionId: "session-2" });
		// What the handler of `session_start` does for the engine of another session on the same project.
		await (second as unknown as { start(reason: string, context: EngineContext): Promise<void> }).start(
			"startup",
			engineContextOf(made.ui, { ...made.facts, sessionId: "session-2" }),
		);
		assert.equal(second.fleet().totalActive, 0, "the ask of another session is not in the fleet");
		assert.deepEqual(second.fleet().entries, []);
		assert.equal(second.status().fleet.totalActive, 0);
		assert.equal(second.limits().activeAsks, 0);

		// A run of its own session that reads as going on, although the process that drove it is gone.
		const lost = await lostRun(made, "session-2", "Lost");
		readAgain(second);
		assert.deepEqual(
			second.runs().map((run) => run.id),
			[lost.id],
			"the run is listed, as what it is on the disk",
		);
		assert.equal(second.fleet().totalActive, 0, "a run nothing drives has no ask in flight");
		assert.deepEqual(second.fleet().entries, []);

		// The engine that drives a run counts its ask until the run settles.
		made.runner.asks[0].say("done");
		await first.waitFor(runId, 10_000);
		assert.equal(first.fleet().totalActive, 0);
	});

	it("lists a run another engine of the session started after it read the runs of the project: a listing reads the directory again", async () => {
		const made = await world();
		const earlier = engineOf(made);
		assert.deepEqual(earlier.runs(), []);
		made.runner.onAsk = (ask) => ask.say("done");
		const later = engineOf(made);
		const started = dataOf(await later.createWorkflow({ name: "Started later", origin: { kind: "script", text: ONE_ASK } }));
		assert.equal((await later.waitFor(started.runId, 10_000)).ok, true);

		assert.deepEqual(
			earlier.runs().map((run) => run.id),
			[started.runId],
			"the list reads the directory again",
		);
		assert.deepEqual(
			earlier.status().runs.map((run) => run.runId),
			[started.runId],
		);
		assert.equal(earlier.run(started.runId)?.status, "completed", "the run is known from its listing on");
		assert.equal(dataOf(earlier.snapshot(started.runId)).run.status, "completed", "and as it stands on the disk");
		assert.equal(earlier.fleet().totalActive, 0, "a run another engine drove is not driven here");
	});

	it("shows in the monitor a run another session started after the monitor was opened, and how it stands since", {
		timeout: 40_000,
	}, async () => {
		const made = await world();
		const watcher = engineOf(made);
		made.ui.hold = true;
		const opening = watcher.openMonitor();
		await untilThat(() => made.ui.open.length === 1, "the monitor");
		const shown = (): string => stripTerminalSequences(made.ui.renderTop(160).join("\n"));
		const row = (): string =>
			shown()
				.split("\n")
				.find((line) => line.includes("From elsewhere")) ?? "";
		try {
			assert.doesNotMatch(shown(), /From elsewhere/);

			// A delegation asks for no confirmation, so nothing is held open beside the monitor.
			const other = engineOf(made, { sessionId: "session-2" });
			made.runner.onAsk = () => undefined;
			const started = dataOf(await other.createDelegation({ tasks: [{ task: "From elsewhere" }] }));
			await untilThat(() => made.runner.asks.length === 1, "the ask to start");
			// The monitor reads the directory again for a frame, at most once a second.
			await untilThat(() => row() !== "", "the monitor to list the run of the other session");
			assert.match(row(), /0\/1/, "the run is shown with its ask in flight");

			made.runner.asks[0].say("done");
			await other.waitFor(started.runId, 10_000);
			await untilThat(() => /1\/1/.test(row()), "the monitor to show the run as it stands since");
			assert.match(row(), /From elsewhere/);
		} finally {
			made.ui.close(undefined);
			await opening;
		}
	});

	it("lists from the disk what the store reads back of a record, and nothing else: a field left out or of another kind, field by field", async () => {
		const made = await world();
		const engine = engineOf(made);
		made.runner.onAsk = (ask) => ask.say("done");
		const runId = dataOf(await engine.createWorkflow({ name: "Stored", origin: { kind: "script", text: ONE_ASK } })).runId;
		await engine.waitFor(runId, 10_000);
		const good = (await readRun(runsDirectoryOf(made), runId)) as RunRecord;
		const path = join(runsDirectoryOf(made), runId, "run.json");
		let later = Date.now();

		/** What the store says of a record on the disk, and what a listing of an engine that knows nothing makes of it. */
		const verdicts = async (record: unknown): Promise<{ stored: boolean; listed: boolean }> => {
			await writeFile(path, `${JSON.stringify(record)}\n`);
			// A listing reads a record again only when its file changed: it is dated further every time.
			later += 10_000;
			await utimes(path, new Date(later), new Date(later));
			const stored = await readRun(runsDirectoryOf(made), runId).then(
				() => true,
				() => false,
			);
			const stranger = engineOf(made, { sessionId: `stranger-${later}` });
			stranger.runs();
			return { stored, listed: stranger.run(runId) !== undefined };
		};
		const without = (key: string): Record<string, unknown> => {
			const rest: Record<string, unknown> = { ...good };
			delete rest[key];
			return rest;
		};
		/** A value of another kind than the one a field holds. */
		const otherKind = (value: unknown): unknown => {
			if (typeof value === "string") return Number.isFinite(Date.parse(value)) ? "not a date" : 7;
			if (Array.isArray(value)) return {};
			if (typeof value === "object") return [];
			return "seven";
		};

		assert.deepEqual(await verdicts(good), { stored: true, listed: true }, "the record as the engine wrote it");
		for (const key of Object.keys(good)) {
			const omitted = await verdicts(without(key));
			assert.equal(omitted.listed, omitted.stored, `"${key}" left out: the listing and the store agree`);
			const replaced = await verdicts({ ...good, [key]: otherKind(good[key as keyof RunRecord]) });
			assert.equal(replaced.listed, replaced.stored, `"${key}" of another kind: the listing and the store agree`);
		}
		const cases: Array<[string, unknown]> = [
			["another version", { ...good, version: 2 }],
			["an unknown status", { ...good, status: "archived" }],
			["another stop reason", { ...good, stopReason: "budget" }],
			["an unknown stop reason", { ...good, stopReason: "whim" }],
			["a source that is not an object", { ...good, source: [] }],
			["an unknown kind of source", { ...good, source: { kind: "nope" } }],
			["a source whose name is not a text", { ...good, source: { kind: "script", name: 5 } }],
			["the id of another run", { ...good, id: "wf-000000000000" }],
			["a text where the record should be", "not a record"],
		];
		for (const [what, record] of cases) {
			const verdict = await verdicts(record);
			assert.equal(verdict.listed, verdict.stored, `${what}: the listing and the store agree`);
		}
	});
});

describe("a record of a run that cannot be written", () => {
	/**
	 * Makes every write of the record of a run fail from now on: a directory stands where `run.json`
	 * is, and no file is renamed over a directory. A write of the engine may land in the window
	 * between the removal and the making of the directory; the record it wrote there is removed and
	 * the making tried again, until one stands. The writes of a run come at the most once per
	 * 100 ms, and a run whose ask stays writes only a few, so two seconds of tries outlast every
	 * burst of them; past that the helper fails the test instead of hanging.
	 */
	async function unwritable(made: World, runId: string): Promise<string> {
		const path = join(runsDirectoryOf(made), runId, "run.json");
		await untilThat(() => existsSync(path), "the record of the run to be made");
		const deadline = Date.now() + 2_000;
		for (;;) {
			await rm(path);
			try {
				await mkdir(path, { recursive: true });
				return path;
			} catch (error) {
				// A record written again in the window is removed by the next try; anything else is not
				// the race this helper knows, and is thrown as it is.
				if (Date.now() > deadline || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	}

	/** Starts a run whose ask stays, makes its record unwritable, and waits until the runner has its ask. */
	async function unkeptRun(
		made: World,
		engine: ReturnType<typeof engineOf>,
		name: string,
		asked: number,
	): Promise<{ runId: string; file: string }> {
		const runId = await hangingRun(made, engine, name);
		await untilThat(() => made.runner.asks.length === asked, "the ask of the run to start");
		return { runId, file: await unwritable(made, runId) };
	}

	/** The notes that tell the user that a record could not be written. */
	function toldOf(made: World): Array<{ message: string; type: string }> {
		return made.ui.notes.filter((note) => note.message.includes("could not write the record"));
	}

	/** A path as a regular expression that matches it. */
	function escaped(path: string): RegExp {
		return new RegExp(path.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	}

	/** The code and the message of an answer that is a refusal; the assertion says what was answered instead. */
	function refusalOf(answer: { ok: boolean; code?: string; message?: string }): { code: string; message: string } {
		assert.equal(answer.ok, false, JSON.stringify(answer));
		return { code: answer.code ?? "", message: answer.message ?? "" };
	}

	it("is told to the user once, naming the file, and a run that settles is not answered as kept", {
		timeout: 30_000,
	}, async () => {
		const made = await world();
		const engine = engineOf(made);
		const first = await unkeptRun(made, engine, "unkept", 1);

		const waiting = engine.waitFor(first.runId, 10_000);
		made.runner.asks[0].say("kept in memory");
		const answer = refusalOf(await waiting);
		assert.equal(answer.code, "record_not_kept");
		assert.match(answer.message, escaped(first.file), "the answer names the file");
		assert.match(answer.message, /completed and returned "kept in memory"/, "the answer says what became of the run");
		assert.match(answer.message, /Nothing on the disk says the run ended/);
		// What the session holds is still the truth of the run, and is read.
		assert.equal(dataOf(engine.snapshot(first.runId)).run.status, "completed");
		assert.equal(dataOf(engine.snapshot(first.runId)).returnValue, "kept in memory");
		assert.equal(engine.run(first.runId)?.status, "completed");
		// The disk does not say the run ended.
		assert.equal(await readRun(runsDirectoryOf(made), first.runId).catch(() => undefined), undefined);
		// A wait that comes later is answered the same way.
		assert.equal(refusalOf(await engine.waitFor(first.runId, 10)).code, "record_not_kept");

		const told = toldOf(made);
		assert.equal(told.length, 1, `the user is told once: ${JSON.stringify(made.ui.notes)}`);
		assert.equal(told[0].type, "error");
		assert.ok(told[0].message.includes(first.file), `${told[0].message} names the file`);
		assert.match(told[0].message, /run "unkept"/);

		// A second run whose record cannot be written is answered the same way, and is not told again.
		const second = await unkeptRun(made, engine, "unkept too", 2);
		const waitingToo = engine.waitFor(second.runId, 10_000);
		made.runner.asks[1].say("also in memory");
		const answerToo = refusalOf(await waitingToo);
		assert.equal(answerToo.code, "record_not_kept");
		assert.match(answerToo.message, escaped(second.file));
		assert.equal(toldOf(made).length, 1, "one telling in a session");
	});

	it("wakes the model with a notice that says the record was not kept, when no call waits", async () => {
		const made = await world();
		const engine = engineOf(made);
		const { runId, file } = await unkeptRun(made, engine, "unnoticed", 1);
		made.runner.asks[0].say("done all the same");
		await settledWithoutWaiting(engine, runId);

		const notice = made.pi.messages.find((message) => message.customType === NOTICE_CUSTOM_TYPE);
		assert.ok(notice, "the settle wakes the model");
		const lines = notice.content.split("\n");
		assert.equal(lines[0]?.endsWith(" completed."), true);
		assert.match(
			lines[1] ?? "",
			/^Record: could not be written to .*run\.json: .+\. Nothing on the disk says the run ended; after a restart it is offered as interrupted\.$/,
		);
		assert.ok(lines[1]?.includes(file));
		assert.match(lines[2] ?? "", /^Return value: "done all the same"$/);
		assert.equal((notice.details?.unkept as { path: string } | undefined)?.path, file);
		assert.equal(toldOf(made).length, 1);
	});

	it("is said as well by the stop that ended the run", { timeout: 30_000 }, async () => {
		const made = await world();
		const engine = engineOf(made);
		const { runId, file } = await unkeptRun(made, engine, "stopped", 1);
		const stopped = refusalOf(await engine.stop({ runId }));
		assert.equal(stopped.code, "RECORD_NOT_KEPT");
		assert.match(stopped.message, escaped(file));
		assert.match(stopped.message, /was stopped, but its record could not be written/);
		assert.equal(engine.run(runId)?.status, "stopped", "the run is stopped all the same");
		assert.equal(toldOf(made).length, 1);
	});

	it("keeps a run as the session holds it once its record could not be written: a listing does not put the older record of the disk in its place", async () => {
		const made = await world();
		const engine = engineOf(made);
		const { runId } = await unkeptRun(made, engine, "held", 1);
		made.runner.asks[0].say("held");
		await settledWithoutWaiting(engine, runId);
		assert.equal(engine.run(runId)?.status, "completed");
		// The directory says the run goes on still: the engine holds what truly became of it.
		assert.deepEqual(
			engine.runs().map((run) => run.id),
			[runId],
		);
		assert.equal(
			engine.run(runId)?.status,
			"completed",
			"a listing reads the directory again and keeps the run as the session holds it",
		);
		assert.equal(dataOf(engine.snapshot(runId)).returnValue, "held");
	});
});
