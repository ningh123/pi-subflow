import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	appendCard,
	buildNotice,
	CARD_ENTRY_TYPE,
	type CardData,
	commandOutput,
	commandOutputFor,
	holeCard,
	NOTICE_CUSTOM_TYPE,
	type Notice,
	type NoticeKind,
	noticeDelivery,
	OUTPUT_ENTRY_TYPE,
	questionCard,
	remindNotice,
	sendNotice,
	settledCard,
	shortSize,
	startedCard,
	type TranscriptApi,
} from "../notify.ts";
import type { HoleRecord, PhaseNode, QuestionRecord, RunRecord, StepRecord, StepState } from "../types.ts";

/** The `pi` object an extension receives is a `TranscriptApi`; the compiler checks the assignment. */
const asTranscript: (pi: ExtensionAPI) => TranscriptApi = (pi) => pi;

/** The time a run of the fixture takes, without the four seconds it was paused. */
const ELAPSED_MS = 240_000;

/** A hand-written stand-in for the `pi` object an extension receives, which records what it is given. */
function fakePi() {
	const sent: Array<{ message: Record<string, unknown>; options: { triggerTurn?: boolean; deliverAs?: string } | undefined }> =
		[];
	const entries: Array<{ customType: string; data: unknown }> = [];
	return {
		sent,
		entries,
		sendMessage(message: Record<string, unknown>, options?: { triggerTurn?: boolean; deliverAs?: string }): void {
			sent.push({ message, options });
		},
		appendEntry(customType: string, data?: unknown): void {
			entries.push({ customType, data });
		},
	};
}

/** One ask of the fixture, in the state given. */
function step(id: number, state: StepState): StepRecord {
	return {
		id,
		kind: "ask",
		phase: "调研每个改动文件",
		site: `L${id}C3`,
		agent: "fixer",
		label: "Make the coupon test pass",
		state,
	};
}

/** A question of the fixture, asked by `fixer` unless another agent is given. */
function questionOf(extra: Partial<QuestionRecord> = {}): QuestionRecord {
	return {
		id: "q-8f2c1a4b5c6",
		askId: "ask-11",
		agent: "fixer",
		question: "Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
		evidence: "config/retry.yaml sets attempts: 5",
		askedAt: 1_700_000_000_000,
		...extra,
	};
}

/** A hole of the fixture, waiting for a fill. */
function holeOf(extra: Partial<HoleRecord> = {}): HoleRecord {
	return {
		id: "hole#3d9a1b7c",
		site: "L27C10",
		name: "pickFixStrategy",
		typeName: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
		prompt: "Decide which failing test to fix next and fix it.",
		line: 27,
		column: 10,
		bindings: [
			{ name: "fix", type: "Fix" },
			{ name: "failures", type: "TestFailure[]" },
		],
		status: "waiting",
		reaches: 1,
		askedAt: 1_700_000_000_000,
		...extra,
	};
}

/** A run record: a completed workflow of two phases that asked three times, reported three items, and published two artifacts. */
function runOf(extra: Partial<RunRecord> = {}): RunRecord {
	return {
		version: 1,
		id: "wf-4c1a9b7e2d30",
		name: "修复 checkout 失败的测试",
		status: "completed",
		createdAt: "2026-11-24T08:00:00.000Z",
		startedAt: "2026-11-24T08:00:02.000Z",
		endedAt: "2026-11-24T08:04:06.000Z",
		cwd: "/workspace",
		sessionId: "session-1",
		ownerPid: 1,
		scriptPath: "/runs/wf-4c1a9b7e2d30/draft.ts",
		originalPath: "/runs/wf-4c1a9b7e2d30/original.ts",
		effectivePath: "/runs/wf-4c1a9b7e2d30/effective.ts",
		scriptHash: "hash",
		source: { kind: "script" },
		options: { maxConcurrency: 8, mcp: false },
		limits: {},
		worktreeAgents: [],
		spawns: 3,
		pausedMs: 4000,
		phases: [
			{ index: 0, name: "调研每个改动文件", successors: [1], asks: 2, commands: 0, loop: false },
			{ index: 1, name: "汇总并产出最终报告", successors: [], asks: 1, commands: 0, loop: false },
		],
		phaseStates: [
			{ index: 0, state: "done", entered: 1 },
			{ index: 1, state: "done", entered: 1 },
		],
		steps: [step(1, "done"), step(2, "cached"), step(3, "done")],
		agents: [],
		logs: [],
		reports: [
			{ at: 1, phase: "调研每个改动文件", tag: "risk", item: "src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml" },
			{ at: 2, phase: "调研每个改动文件", tag: "change", item: { file: "src/checkout.ts", added: 12 } },
			{ at: 3, phase: "汇总并产出最终报告", item: { note: "no blockers" } },
		],
		artifacts: [
			{ id: "report", kind: "markdown", title: "最终报告.md", version: 1, path: "artifacts/report.md", primary: true, items: [] },
			{ id: "report", kind: "markdown", title: "最终报告.md", version: 2, path: "artifacts/report.md", primary: true, items: [] },
			{
				id: "review-metrics",
				kind: "metrics",
				title: "review-metrics",
				version: 1,
				primary: false,
				spec: { metrics: [] },
				items: [],
			},
		],
		holes: [],
		questions: [],
		usage: { input: 1_200_000, output: 86_000, cacheRead: 0, cacheWrite: 0, cost: 0.61, turns: 14 },
		result: { value: { reviewed: 4, blockers: 0, report: "最终报告.md" } },
		notified: [],
		...extra,
	};
}

const HEAD = `Run "修复 checkout 失败的测试" (wf-4c1a9b7e2d30)`;
const VALUE = { reviewed: 4, blockers: 0, report: "最终报告.md" };
const SCRIPT = "/runs/wf-4c1a9b7e2d30/draft.ts";

/** What the three reported items of the fixture take in a notice. */
const REPORTS = [
	"Reported items (3):",
	`  [risk] "src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml"`,
	'  [change] {"file":"src/checkout.ts","added":12}',
	'  {"note":"no blockers"}',
];

/** The tool calls a notice of the fixture makes, as the notice writes them. */
const GET = `workflow_run {"action": "get", "run_id": "wf-4c1a9b7e2d30"}`;
const RESUME = `workflow_run {"action": "resume", "run_id": "wf-4c1a9b7e2d30"}`;
const AMEND = `workflow {"action": "amend", "run_id": "wf-4c1a9b7e2d30"}`;
const AMEND_SCRIPT = `workflow {"action": "amend", "run_id": "wf-4c1a9b7e2d30", "script": "<the corrected script>"}`;

const KINDS: readonly NoticeKind[] = ["completed", "errored", "stopped", "question", "hole", "stalled"];

/** One notice of every kind, each about the fixture. */
function oneOfEveryKind(): Notice[] {
	return [
		buildNotice("completed", runOf()),
		buildNotice("errored", runOf({ status: "errored", error: { name: "AgentFailed", message: "no final answer" } })),
		buildNotice("stopped", runOf({ status: "stopped", stopReason: "budget" })),
		buildNotice("question", runOf({ status: "running", questions: [questionOf()] })),
		buildNotice("hole", runOf({ status: "running", holes: [holeOf()] })),
		buildNotice("stalled", runOf({ status: "running" }), {
			stalled: { agent: "fixer", stepId: 11, silentMs: 724_000, activity: "bash npm test -- coupon" },
		}),
	];
}

/** A run that waits on the user, so that a question card and a hole card have something to be about. */
const WAITING = runOf({ status: "running", questions: [questionOf()], holes: [holeOf()] });

/** One card of every kind. */
function everyCard(): CardData[] {
	return [
		startedCard(WAITING),
		settledCard(runOf()),
		settledCard(runOf({ status: "errored", error: { name: "AgentFailed", message: "no final answer" } })),
		questionCard(WAITING, questionOf()),
		holeCard(WAITING, holeOf()),
	];
}

describe("buildNotice", () => {
	it("names the run, gives the return value and every reported item of a completed run, and ends with what to call", () => {
		const notice = buildNotice("completed", runOf());

		assert.equal(
			notice.text,
			[
				`${HEAD} completed.`,
				'Return value: {"reviewed":4,"blockers":0,"report":"最终报告.md"}',
				...REPORTS,
				`Next: no call is needed; tell the user what the run produced. For its steps, log, and artifacts call ${GET}.`,
			].join("\n"),
		);
		assert.equal(notice.kind, "completed");
		assert.equal(notice.key, "completed@2026-11-24T08:04:06.000Z");
		assert.deepEqual(notice.details, {
			kind: "completed",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			value: VALUE,
			reported: 3,
		});
	});

	it("leaves the reported items out when there are none, and says when a run returned nothing", () => {
		const bare = buildNotice("completed", runOf({ reports: [], result: undefined }));

		assert.equal(
			bare.text,
			[
				`${HEAD} completed.`,
				"Return value: none",
				`Next: no call is needed; tell the user what the run produced. For its steps, log, and artifacts call ${GET}.`,
			].join("\n"),
		);
		assert.deepEqual(bare.details, {
			kind: "completed",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			reported: 0,
		});
	});

	it("carries at most 2,000 characters of a long return value, and names the call that returns all of it", () => {
		// The JSON of the value starts with 11 characters of its own, so the cut falls inside the text of the report.
		const long = "x".repeat(5_000);
		const notice = buildNotice("completed", runOf({ reports: [], result: { value: { report: long } } }));
		const value = `{"report":"${"x".repeat(2_000 - '{"report":"'.length)}`;

		assert.equal(
			notice.text,
			[
				`${HEAD} completed.`,
				`Return value: ${value}… (cut after 2000 characters; ${GET} returns all of it)`,
				`Next: no call is needed; tell the user what the run produced. For its steps, log, and artifacts call ${GET}.`,
			].join("\n"),
		);
		assert.ok(notice.text.length < 2_400, `the notice stays short: ${notice.text.length} characters`);
		// The details are for whatever reads them besides the model: they keep the whole value.
		assert.deepEqual(notice.details.value, { report: long });

		// A value whose JSON is exactly 2,000 characters is written whole, with nothing about a cut.
		const exact = runOf({ reports: [], result: { value: "y".repeat(2_000 - 2) } });
		assert.equal(buildNotice("completed", exact).text.split("\n")[1], `Return value: ${JSON.stringify(exact.result?.value)}`);
		const oneMore = runOf({ reports: [], result: { value: "y".repeat(2_000 - 1) } });
		assert.match(buildNotice("completed", oneMore).text.split("\n")[1] ?? "", /cut after 2000 characters/);
	});

	it("never cuts a return value in the middle of a character that takes two units", () => {
		// Two characters before the emoji, so the 2,000th unit of the JSON is the first half of one.
		const notice = buildNotice("completed", runOf({ reports: [], result: { value: `ab${"😀".repeat(3_000)}` } }));

		const carried = (notice.text.split("\n")[1] ?? "").slice("Return value: ".length);
		assert.match(carried, /… \(cut after 2000 characters; /);
		assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(carried), "no half character is carried");
	});

	it("gives the error of an errored run with its place in the script and the draft path", () => {
		const notice = buildNotice(
			"errored",
			runOf({
				status: "errored",
				result: undefined,
				error: { name: "AgentFailed", message: "fixer: 200 tool calls without a final answer (ask #11)", location: "L18:C9" },
			}),
		);

		assert.equal(
			notice.text,
			[
				`${HEAD} errored.`,
				"Error: AgentFailed at L18:C9: fixer: 200 tool calls without a final answer (ask #11)",
				`Script: ${SCRIPT}`,
				...REPORTS,
				`Next: call ${GET} to see which step failed, then fix the cause and call ${AMEND_SCRIPT} with a script or a path, or start a new run.`,
			].join("\n"),
		);
		assert.equal(notice.key, "errored@2026-11-24T08:04:06.000Z");
		assert.deepEqual(notice.details, {
			kind: "errored",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			error: { name: "AgentFailed", message: "fixer: 200 tool calls without a final answer (ask #11)", location: "L18:C9" },
			reported: 3,
		});
	});

	it("writes an error that names no place without one, and none when the run has none", () => {
		const unplaced = buildNotice(
			"errored",
			runOf({ status: "errored", error: { name: "ScriptStalled", message: "computed without awaiting" } }),
		);
		assert.equal(unplaced.text.split("\n")[1], "Error: ScriptStalled: computed without awaiting");

		const silent = buildNotice("stopped", runOf({ status: "stopped", stopReason: "user" }));
		assert.deepEqual(silent.text.split("\n").slice(0, 3), [`${HEAD} stopped.`, "Stop reason: user", "Error: none"]);
	});

	it("gives the stop reason and the error of a stopped run, and what to call about each reason", () => {
		const budget = buildNotice(
			"stopped",
			runOf({
				status: "stopped",
				stopReason: "budget",
				result: undefined,
				error: { name: "BudgetExceeded", message: "max cost $2.00 reached" },
			}),
		);

		assert.equal(
			budget.text,
			[
				`${HEAD} stopped.`,
				"Stop reason: budget",
				"Error: BudgetExceeded: max cost $2.00 reached",
				...REPORTS,
				`Next: call ${GET} to read the cause; once it is lifted, call ${RESUME} to replay the run, or ${AMEND} with wider limits or another script.`,
			].join("\n"),
		);
		assert.equal(budget.key, "stopped@2026-11-24T08:04:06.000Z");
		assert.deepEqual(budget.details, {
			kind: "stopped",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			stopReason: "budget",
			error: { name: "BudgetExceeded", message: "max cost $2.00 reached" },
			reported: 3,
		});

		const next = (stopReason: RunRecord["stopReason"]): string =>
			buildNotice("stopped", runOf({ status: "stopped", stopReason }))
				.text.split("\n")
				.at(-1) ?? "";
		assert.equal(next("user"), `Next: no call is needed; the user stopped the run. Resume it only when asked, with ${RESUME}.`);
		assert.equal(
			next("model"),
			`Next: no call is needed; the run was stopped on purpose. Resume it with ${RESUME} when the user wants to go on.`,
		);
		assert.equal(next("discard"), "Next: no call is needed; the run was discarded.");
		assert.equal(
			next("interrupted"),
			`Next: ask the user whether to go on, then call ${RESUME} to replay it from where it was interrupted.`,
		);
		assert.equal(next("provider"), next("budget"));
		assert.equal(next(undefined), next("budget"));
		assert.equal(buildNotice("stopped", runOf({ status: "stopped" })).text.split("\n")[1], "Stop reason: unknown");
	});

	it("gives the agent, the question, its evidence, and the question id, and the call that answers it", () => {
		const notice = buildNotice("question", runOf({ status: "running", questions: [questionOf()] }));

		assert.equal(
			notice.text,
			[
				`${HEAD}: "fixer" asks a question and waits for the answer.`,
				"Agent: fixer",
				"Question: Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
				"Evidence: config/retry.yaml sets attempts: 5",
				"question_id: q-8f2c1a4b5c6",
				`Next: call workflow_reply {"action": "answer", "question_id": "q-8f2c1a4b5c6", "message": "<your answer>"}.`,
			].join("\n"),
		);
		assert.equal(notice.key, "question:q-8f2c1a4b5c6");
		assert.deepEqual(notice.details, {
			kind: "question",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			questionId: "q-8f2c1a4b5c6",
			agent: "fixer",
		});
	});

	it("takes the first question that waits, or the one it is given, and refuses to write about none", () => {
		const answered = questionOf({ id: "q-answered0000", answeredAt: 1, answer: "5" });
		const waiting = questionOf({ id: "q-waiting00000", evidence: "" });
		const run = runOf({ status: "running", questions: [answered, waiting] });

		assert.equal(buildNotice("question", run).key, "question:q-waiting00000");
		assert.equal(buildNotice("question", run).text.split("\n")[3], "Evidence: none");

		const given = questionOf({ id: "q-given0000000", agent: "reviewer" });
		const notice = buildNotice("question", runOf({ status: "running" }), { question: given });
		assert.equal(notice.key, "question:q-given0000000");
		assert.equal(notice.details.agent, "reviewer");

		assert.throws(
			() => buildNotice("question", runOf({ status: "running", questions: [answered] })),
			/wf-4c1a9b7e2d30 has no question that waits/,
		);
	});

	it("gives the hole id, name, type, prompt, and bindings, and the draft path with the line of the hole", () => {
		const notice = buildNotice("hole", runOf({ status: "running", holes: [holeOf()] }));

		assert.equal(
			notice.text,
			[
				`${HEAD} waits for a hole to be filled.`,
				'Hole: hole#3d9a1b7c "pickFixStrategy"',
				"Type: (fix: Fix, failures: TestFailure[]) => Promise<void>",
				"Prompt: Decide which failing test to fix next and fix it.",
				"Bindings: fix: Fix; failures: TestFailure[]",
				`Script: ${SCRIPT}:27`,
				`Next: call workflow_reply {"action": "fill_hole", "hole_id": "hole#3d9a1b7c", "script": "<the body of an async function that returns the type>"}, or give a path to a file that holds the body.`,
			].join("\n"),
		);
		assert.equal(notice.key, "hole:hole#3d9a1b7c");
		assert.deepEqual(notice.details, {
			kind: "hole",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			holeId: "hole#3d9a1b7c",
		});

		const filled = holeOf({ id: "hole#filled0000", status: "filled", bindings: [] });
		const bare = buildNotice("hole", runOf({ status: "running", holes: [filled] }), {
			hole: holeOf({ id: "hole#bare0000000", bindings: [] }),
		});
		assert.equal(bare.key, "hole:hole#bare0000000");
		assert.equal(bare.text.split("\n")[4], "Bindings: none");
		assert.throws(
			() => buildNotice("hole", runOf({ status: "running", holes: [filled] })),
			/wf-4c1a9b7e2d30 has no hole that waits/,
		);
	});

	it("gives the silent subagent, for how long, and its last activity, and the calls that steer or stop it", () => {
		const notice = buildNotice("stalled", runOf({ status: "running" }), {
			stalled: { agent: "fixer", stepId: 11, silentMs: 724_000, activity: "bash npm test -- coupon" },
		});

		assert.equal(
			notice.text,
			[
				`${HEAD}: "fixer" has been silent for 12m 04s.`,
				"Last activity: bash npm test -- coupon",
				`Next: call workflow_steer {"run_id": "wf-4c1a9b7e2d30", "agent": "fixer", "message": "<what it should do next>"} to steer it, workflow_run {"action": "pause", "run_id": "wf-4c1a9b7e2d30", "agent": "fixer"} to pause it, or workflow_run {"action": "stop", "run_id": "wf-4c1a9b7e2d30"} to stop the run.`,
			].join("\n"),
		);
		assert.equal(notice.key, "stalled:11");
		assert.deepEqual(notice.details, {
			kind: "stalled",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			agent: "fixer",
			stepId: 11,
			silentMs: 724_000,
		});
	});

	it("writes how long a subagent was silent as a duration, and says when it did nothing at all", () => {
		const stalled = (silentMs: number): string =>
			buildNotice("stalled", runOf({ status: "running" }), { stalled: { agent: "fixer", stepId: 11, silentMs } }).text.split(
				"\n",
			)[0] ?? "";
		assert.equal(stalled(999), `${HEAD}: "fixer" has been silent for 0s.`);
		assert.equal(stalled(42_000), `${HEAD}: "fixer" has been silent for 42s.`);
		assert.equal(stalled(3_725_000), `${HEAD}: "fixer" has been silent for 1h 02m.`);

		const silent = buildNotice("stalled", runOf({ status: "running" }), {
			stalled: { agent: "fixer", stepId: 11, silentMs: 1000 },
		});
		assert.equal(silent.text.split("\n")[1], "Last activity: none since the ask started");
		assert.throws(() => buildNotice("stalled", runOf({ status: "running" })), /needs the subagent it is about/);
	});

	it("says right after what happened that the record of a settled run could not be written, and says nothing when it could", () => {
		const unkept = { path: "/runs/wf-4c1a9b7e2d30/run.json", error: "EACCES: permission denied" };
		const line = `Record: could not be written to ${unkept.path}: ${unkept.error}. Nothing on the disk says the run ended; after a restart it is offered as interrupted.`;
		const settled = [
			["completed", runOf()],
			["errored", runOf({ status: "errored", error: { name: "AgentFailed", message: "no final answer" } })],
			["stopped", runOf({ status: "stopped", stopReason: "budget" })],
		] as const;
		for (const [kind, run] of settled) {
			const notice = buildNotice(kind, run, { unkept });
			assert.equal(notice.text.split("\n")[1], line, kind);
			assert.equal(notice.details.unkept, unkept, kind);
			assert.equal(buildNotice(kind, run).text.includes("Record: could not be written"), false, kind);
		}
	});

	it("keys an event so that it is announced once, and a run that is stopped again is announced again", () => {
		const running = runOf({ status: "running", holes: [holeOf()] });
		assert.equal(buildNotice("hole", running).key, buildNotice("hole", running, { hole: holeOf() }).key);
		assert.equal(buildNotice("question", runOf({ status: "running", questions: [questionOf()] })).key, "question:q-8f2c1a4b5c6");

		const first = buildNotice("stopped", runOf({ status: "stopped", stopReason: "user", endedAt: "2026-11-24T08:04:06.000Z" }));
		const again = buildNotice("stopped", runOf({ status: "stopped", stopReason: "user", endedAt: "2026-11-24T09:30:00.000Z" }));
		assert.notEqual(first.key, again.key);
		assert.equal(buildNotice("stopped", runOf({ status: "stopped", endedAt: undefined })).key, "stopped");

		const keys = oneOfEveryKind().map((notice) => notice.key);
		assert.equal(new Set(keys).size, KINDS.length);
	});
});

describe("a delegation in a notice", () => {
	const DELEGATION = "Delegate: 3 tasks";
	const DELEGATION_HEAD = `Run "${DELEGATION}" (wf-4c1a9b7e2d30)`;
	const EFFECTIVE = "/runs/wf-4c1a9b7e2d30/effective.ts";
	const CUT = `… (cut after 2000 characters; ${GET} returns all of it)`;
	/** What the script of a delegation names its tasks by: one phase per task, named with the first line of the task. */
	const TASKS = ["Summarize the repository", "Run the tests", "Ship it"] as const;

	/** One ask of a task of the fixture, in the state given; the subagent of the third task never started. */
	function taskStep(index: number, state: StepState, error?: string): StepRecord {
		return {
			id: index + 1,
			kind: "ask",
			phase: `Task ${index + 1}: ${TASKS[index]}`,
			site: `L${index + 3}C16`,
			...(index === 2 ? {} : { agent: ["agent-1", "tester"][index] }),
			label: TASKS[index],
			state,
			...(error === undefined ? {} : { error }),
		};
	}

	/** A delegation of three tasks as its record stands after the second failed: a serial delegation stops there, and the script reported the answer of the first. */
	function delegationOf(extra: Partial<RunRecord> = {}): RunRecord {
		const phases: PhaseNode[] = TASKS.map((task, index) => ({
			index,
			name: `Task ${index + 1}: ${task}`,
			successors: [],
			asks: 1,
			commands: 0,
			loop: false,
		}));
		return runOf({
			name: DELEGATION,
			status: "errored",
			scriptPath: EFFECTIVE,
			source: { kind: "delegate" },
			phases,
			phaseStates: [
				{ index: 0, state: "done", entered: 1 },
				{ index: 1, state: "failed", entered: 1 },
				{ index: 2, state: "pending", entered: 0 },
			],
			steps: [taskStep(0, "done"), taskStep(1, "failed", "the tests timed out")],
			reports: [{ at: 1, phase: phases[0]?.name ?? "", item: { task1: "The repository is small." } }],
			result: undefined,
			error: {
				name: "TaskFailed",
				message:
					'Task task2 ("tester") failed with AgentFailed: the tests timed out. 1 task after it did not run. The answer of task1 is reported.',
				location: "L4:C16",
			},
			...extra,
		});
	}

	it("lists a completed delegation task by task, each answer cut where it is long, instead of its return value", () => {
		const long = "x".repeat(3_000);
		const run = delegationOf({
			status: "completed",
			phaseStates: TASKS.map((_task, index) => ({ index, state: "done", entered: 1 })),
			steps: TASKS.map((_task, index) => taskStep(index, "done")),
			reports: [],
			error: undefined,
			result: { value: { task1: "The repository is small.", task2: { passed: 12 }, task3: long } },
		});
		const notice = buildNotice("completed", run);

		assert.equal(
			notice.text,
			[
				`${DELEGATION_HEAD} completed.`,
				"Tasks: 3 answered · 0 failed · 0 without an answer.",
				'  task1 (agent-1): "The repository is small."',
				'  task2 (tester): {"passed":12}',
				`  task3: "${"x".repeat(1_999)}${CUT}`,
				`Next: no call is needed; tell the user what the run produced. For its steps, log, and artifacts call ${GET}.`,
			].join("\n"),
		);
		assert.deepEqual(notice.details, {
			kind: "completed",
			runId: "wf-4c1a9b7e2d30",
			name: DELEGATION,
			value: { task1: "The repository is small.", task2: { passed: 12 }, task3: long },
			reported: 0,
		});
	});

	it("lists an errored delegation task by task: each answer that came, each task that failed with its error, and each that never ran", () => {
		const run = delegationOf();
		const notice = buildNotice("errored", run);

		assert.equal(
			notice.text,
			[
				`${DELEGATION_HEAD} errored.`,
				`Error: TaskFailed at L4:C16: ${run.error?.message}`,
				`Script: ${EFFECTIVE}`,
				"Tasks: 1 answered · 1 failed · 1 without an answer.",
				'  task1 (agent-1): "The repository is small."',
				"  task2 (tester): failed: the tests timed out",
				"  task3: no answer (the run ended before the task answered or before the script reported it)",
				`Next: call ${GET} to see which step failed, then fix the cause and call ${AMEND_SCRIPT} with a script or a path, or start a new run.`,
			].join("\n"),
		);
		assert.deepEqual(notice.details, {
			kind: "errored",
			runId: "wf-4c1a9b7e2d30",
			name: DELEGATION,
			error: run.error,
			reported: 1,
		});
	});

	it("leaves out only the reports the task lines carry, and keeps any other", () => {
		const run = delegationOf({
			reports: [
				{ at: 1, phase: "Task 1: Summarize the repository", item: { task1: "The repository is small." } },
				{ at: 2, phase: "Task 1: Summarize the repository", tag: "risk", item: { note: "one file is generated" } },
			],
		});

		assert.deepEqual(buildNotice("errored", run).text.split("\n").slice(-3), [
			"Reported items (1):",
			'  [risk] {"note":"one file is generated"}',
			`Next: call ${GET} to see which step failed, then fix the cause and call ${AMEND_SCRIPT} with a script or a path, or start a new run.`,
		]);
	});

	it("applies the cap after it leaves out the reports the task lines carry", () => {
		const reports = [
			...TASKS.map((task, index) => ({
				at: index + 1,
				phase: `Task ${index + 1}: ${task}`,
				item: { [`task${index + 1}`]: `answer ${index + 1}` },
			})),
			...Array.from({ length: 10 }, (_, index) => ({
				at: index + 4,
				phase: `Task 1: ${TASKS[0]}`,
				item: { n: index + 1 },
			})),
		];
		const notice = buildNotice("errored", delegationOf({ reports }));

		assert.equal(notice.text.includes("… +"), false);
		assert.equal((notice.text.match(/^ {2}\{"n":/gm) ?? []).length, 10);
		assert.equal(notice.details.reported, 13);
	});

	it("writes a delegation of one task as one task line", () => {
		const run = delegationOf({
			status: "completed",
			phases: [{ index: 0, name: "Task 1: Summarize the repository", successors: [], asks: 1, commands: 0, loop: false }],
			phaseStates: [{ index: 0, state: "done", entered: 1 }],
			steps: [taskStep(0, "done")],
			reports: [],
			error: undefined,
			result: { value: { task1: "The repository is small." } },
		});

		assert.deepEqual(buildNotice("completed", run).text.split("\n").slice(1, 3), [
			"Tasks: 1 answered · 0 failed · 0 without an answer.",
			'  task1 (agent-1): "The repository is small."',
		]);
	});

	it("keeps the notice of a stopped delegation as it was: nothing of it was reported", () => {
		const run = delegationOf({
			status: "stopped",
			stopReason: "user",
			reports: [],
			error: undefined,
			steps: [taskStep(0, "done"), taskStep(1, "cancelled")],
		});
		const notice = buildNotice("stopped", run);

		assert.deepEqual(notice.text.split("\n"), [
			`${DELEGATION_HEAD} stopped.`,
			"Stop reason: user",
			"Error: none",
			`Next: no call is needed; the user stopped the run. Resume it only when asked, with ${RESUME}.`,
		]);
	});
});

describe("a flood of reported items", () => {
	/** A run that reported `count` items, each carrying `size` characters of text besides its number. */
	function flooded(count: number, size: number): RunRecord {
		return runOf({
			result: undefined,
			reports: Array.from({ length: count }, (_, index) => ({
				at: index + 1,
				phase: "汇总并产出最终报告",
				item: size === 0 ? { n: index + 1 } : { n: index + 1, chunk: "x".repeat(size) },
			})),
		});
	}

	it("keeps the earliest reported items of a notice, and counts the ones it leaves out with their size", () => {
		const run = flooded(40, 0);
		const notice = buildNotice("completed", run);
		const lines = notice.text.split("\n");
		const leftOut = run.reports.slice(10).reduce((sum, report) => sum + JSON.stringify(report.item).length, 0);

		assert.deepEqual(lines.slice(0, 14), [
			`${HEAD} completed.`,
			"Return value: none",
			"Reported items (40):",
			...Array.from({ length: 10 }, (_, index) => `  {"n":${index + 1}}`),
			`… +30 more reported items (${leftOut} characters left out)`,
		]);
		assert.match(lines.at(-1) ?? "", /^Next: /);
		assert.equal(notice.details.reported, 40);
		assert.equal(
			lines.some((line) => line.includes('{"n":11}')),
			false,
			"the items left out are not carried",
		);
	});

	it("counts the tag of an item with the item it leaves out", () => {
		const notice = buildNotice(
			"completed",
			runOf({
				reports: [
					...Array.from({ length: 10 }, (_, index) => ({
						at: index + 1,
						phase: "汇总并产出最终报告",
						item: { n: index + 1 },
					})),
					{ at: 11, phase: "汇总并产出最终报告", tag: "risk", item: { n: 11 } },
				],
			}),
		);
		const chars = "risk".length + JSON.stringify({ n: 11 }).length;

		assert.ok(notice.text.includes(`… +1 more reported item (${chars} characters left out)`), notice.text);
	});

	it("writes the size of what it leaves out in the largest unit it fits, without a thousand kilobytes", () => {
		const noticeOf = (size: number): Notice =>
			buildNotice(
				"completed",
				runOf({
					reports: [
						...Array.from({ length: 10 }, (_, index) => ({
							at: index + 1,
							phase: "汇总并产出最终报告",
							item: { n: index + 1 },
						})),
						{ at: 11, phase: "汇总并产出最终报告", item: "x".repeat(size - 2) },
					],
				}),
			);

		for (const [size, shown] of [
			[999, "999 characters"],
			[1_000, "1.0 KB"],
			[999_949, "999.9 KB"],
			[999_950, "1.0 MB"],
			[1_000_000, "1.0 MB"],
		] as const) {
			assert.ok(noticeOf(size).text.includes(`… +1 more reported item (${shown} left out)`), `${size}: ${shown}`);
		}
	});

	it("writes a size in the largest unit that does not read as a thousand of the one below", () => {
		assert.equal(shortSize(999), "999 characters");
		assert.equal(shortSize(1_000), "1.0 KB");
		assert.equal(shortSize(999_949), "999.9 KB");
		assert.equal(shortSize(999_950), "1.0 MB");
		assert.equal(shortSize(999_949_999), "999.9 MB");
		assert.equal(shortSize(999_950_000), "1.0 GB");
		assert.equal(shortSize(68_719_476_736), "68.7 GB");
		assert.equal(shortSize(999_950_000_000), "1.0 TB");
	});

	it("keeps a notice of exactly the ceiling whole, and cuts the one character over it", () => {
		const runWith = (message: string): RunRecord =>
			runOf({
				status: "errored",
				result: undefined,
				reports: [],
				error: { name: "AgentFailed", message },
			});
		const base = buildNotice("errored", runWith("")).text.length;
		const exact = buildNotice("errored", runWith("e".repeat(16_000 - base))).text;
		const over = buildNotice("errored", runWith("e".repeat(16_001 - base))).text;

		assert.equal(exact.length, 16_000);
		assert.equal(exact.includes("… (cut after"), false);
		assert.equal(over.length, 16_000);
		assert.equal(over.includes(`… (cut after 16000 characters; ${GET} returns the full record of the run)`), true);
	});

	it("cuts the body of a notice without splitting a character that takes two units", () => {
		const runWith = (message: string): RunRecord =>
			runOf({
				status: "errored",
				result: undefined,
				reports: [],
				error: { name: "AgentFailed", message },
			});
		const cut = `… (cut after 16000 characters; ${GET} returns the full record of the run)`;
		const probe = buildNotice("errored", runWith("e".repeat(20_000))).text;
		const cutAt = probe.indexOf(cut);
		assert.ok(cutAt > 0, "the probe is cut");
		const headLength = cutAt - 1;
		const errorStart = `${HEAD} errored.`.length + 1 + "Error: AgentFailed: ".length;
		// Place the cut on the low half of an emoji, so a cut that did not respect whole characters would leave its high half behind.
		const pad = (headLength - errorStart) % 2 === 0 ? 1 : 0;
		const notice = buildNotice("errored", runWith(`${"a".repeat(pad)}${"😀".repeat(20_000)}`));

		assert.ok(notice.text.length <= 16_000, `the notice stays under its ceiling: ${notice.text.length} characters`);
		assert.equal(notice.text.length, probe.length - 1, "the cut drops the high half of the character it splits");
		assert.equal(notice.text.includes(cut), true, "the notice says it was cut");
		assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(notice.text), false, "no character is split");
	});

	it("carries the reported items of a stopped run, and keeps the call to make next last", () => {
		const reports = Array.from({ length: 12 }, (_, index) => ({
			at: index + 1,
			phase: "汇总并产出最终报告",
			item: { n: index + 1 },
		}));
		const notice = buildNotice("stopped", runOf({ status: "stopped", stopReason: "budget", reports }));
		const lines = notice.text.split("\n");

		assert.equal(lines[3], "Reported items (12):");
		assert.equal(lines.includes('  {"n":1}'), true);
		assert.equal(lines.includes('  {"n":11}'), false);
		assert.match(lines.at(-1) ?? "", /^Next: /);
		assert.equal(notice.details.reported, 12);
	});

	it("cuts one reported item that runs long, and names the call that returns all of it", () => {
		const run = runOf({
			reports: [{ at: 1, phase: "调研每个改动文件", tag: "risk", item: { file: "src/a.ts", note: "x".repeat(100_000) } }],
		});
		const notice = buildNotice("completed", run);
		const lines = notice.text.split("\n");

		assert.equal(lines[2], "Reported items (1):");
		const line = lines[3] ?? "";
		assert.ok(line.startsWith('  [risk] {"file":"src/a.ts","note":"xxx'), "the item is cut after its first characters");
		assert.equal(line.endsWith(`… (cut after 2000 characters; ${GET} returns all of it)`), true);
		assert.ok(line.length < 2_200, `the line stays short: ${line.length} characters`);
		assert.ok(notice.text.length < 4_000, `the notice stays short: ${notice.text.length} characters`);
	});

	it("keeps the ceiling when the body is cut and reported items are carried", () => {
		const reports = Array.from({ length: 20 }, (_, index) => ({
			at: index + 1,
			phase: "汇总并产出最终报告",
			item: { n: index + 1 },
		}));
		const run = runOf({
			status: "errored",
			result: undefined,
			reports,
			error: { name: "AgentFailed", message: `boom: ${"e".repeat(40_000)}` },
		});
		const notice = buildNotice("errored", run);
		const lines = notice.text.split("\n");

		assert.equal(notice.text.length, 16_000);
		assert.equal(notice.text.includes(`… (cut after 16000 characters; ${GET} returns the full record of the run)`), true);
		assert.equal(lines.includes("Reported items (20):"), true);
		assert.match(notice.text, /… 20 reported items left out \([\d.]+ characters\)/);
		assert.match(lines.at(-1) ?? "", /^Next: /);
	});

	it("stays under the ceiling of a notice when a run reports huge items", () => {
		// One hundred thousand characters are under the most one reported item may hold, and two hundred of them are what floods a notice.
		const notice = buildNotice("completed", flooded(200, 100_000));

		assert.ok(notice.text.length <= 16_000, `the notice stays under its ceiling: ${notice.text.length} characters`);
		assert.match(notice.text, /… \+\d+ more reported items \([\d.]+ MB left out\)/);
		assert.equal(notice.details.reported, 200);
		assert.ok(notice.text.includes(`  {"n":1,"chunk":"${"x".repeat(100)}`), "the earliest items come first");
		assert.match(notice.text.split("\n").at(-1) ?? "", /^Next: /);
	});

	it("cuts the body of a notice in the last resort, and still ends with the call to make next", () => {
		const run = runOf({
			status: "errored",
			result: undefined,
			reports: [],
			error: { name: "AgentFailed", message: `boom: ${"e".repeat(40_000)}` },
		});
		const notice = buildNotice("errored", run);

		assert.ok(notice.text.length <= 16_000, `the notice stays under its ceiling: ${notice.text.length} characters`);
		assert.ok(notice.text.startsWith(`${HEAD} errored.`), "the notice still says what happened");
		assert.equal(notice.text.includes(`… (cut after 16000 characters; ${GET} returns the full record of the run)`), true);
		assert.match(notice.text.split("\n").at(-1) ?? "", /^Next: /);
	});
});

describe("the notices that are not settled", () => {
	it("keeps a question notice under the ceiling and ends with the answer call", () => {
		const question = questionOf({ question: `q: ${"x".repeat(40_000)}`, evidence: "e".repeat(40_000) });
		const notice = buildNotice("question", runOf({ status: "running", questions: [question] }));
		const lines = notice.text.split("\n");

		assert.equal(notice.text.length, 16_000);
		assert.equal(notice.text.includes(`… (cut after 16000 characters; ${GET} returns the full record of the run)`), true);
		assert.match(lines.at(-1) ?? "", /^Next: call workflow_reply /);
		assert.ok((lines.at(-1) ?? "").includes(question.id), "the call names the question it answers");
	});

	it("keeps a hole notice under the ceiling and ends with the fill call", () => {
		const hole = holeOf({ prompt: "p".repeat(40_000) });
		const notice = buildNotice("hole", runOf({ status: "running", holes: [hole] }));
		const lines = notice.text.split("\n");

		assert.equal(notice.text.length, 16_000);
		assert.equal(notice.text.includes(`… (cut after 16000 characters; ${GET} returns the full record of the run)`), true);
		assert.match(lines.at(-1) ?? "", /^Next: call workflow_reply /);
		assert.ok((lines.at(-1) ?? "").includes(hole.id), "the call names the hole it fills");
	});

	it("keeps a stalled notice under the ceiling and ends with the steer call", () => {
		const notice = buildNotice("stalled", runOf({ status: "running" }), {
			stalled: { agent: "fixer", stepId: 11, silentMs: 60_000, activity: "a".repeat(40_000) },
		});
		const lines = notice.text.split("\n");

		assert.equal(notice.text.length, 16_000);
		assert.equal(notice.text.includes(`… (cut after 16000 characters; ${GET} returns the full record of the run)`), true);
		assert.match(lines.at(-1) ?? "", /^Next: call workflow_steer /);
	});
});

describe("noticeDelivery", () => {
	it("starts a turn for every notice that needs the model", () => {
		for (const notice of oneOfEveryKind()) {
			assert.deepEqual(noticeDelivery(notice), { triggerTurn: true, deliverAs: "followUp" }, notice.kind);
		}
	});

	it("holds nothing because the user aborted the main agent before: a run the abort left in the background and the question of a subagent are news", () => {
		// A notice carries no word of what came before, and the delivery asks for none: pi starts a turn
		// when none runs, and hands the notice over as a follow-up when one does.
		assert.equal(noticeDelivery.length, 1);
		const run = runOf({ status: "running", questions: [questionOf()], holes: [holeOf()] });
		for (const notice of [
			buildNotice("question", run),
			buildNotice("hole", run),
			buildNotice("stalled", run, { stalled: { agent: "fixer", stepId: 11, silentMs: 60_000 } }),
			buildNotice("completed", runOf({ status: "completed" })),
			buildNotice("errored", runOf({ status: "errored" })),
		]) {
			assert.deepEqual(noticeDelivery(notice), { triggerTurn: true, deliverAs: "followUp" }, notice.kind);
		}
	});

	it("holds a stop that was asked for, since it is no news to the agent it would wake", () => {
		const stopped = (stopReason: RunRecord["stopReason"]): Notice =>
			buildNotice("stopped", runOf({ status: "stopped", stopReason }));

		assert.deepEqual(noticeDelivery(stopped("user")), { triggerTurn: false, deliverAs: "nextTurn" });
		assert.deepEqual(noticeDelivery(stopped("model")), { triggerTurn: false, deliverAs: "nextTurn" });
		assert.deepEqual(noticeDelivery(stopped("budget")), { triggerTurn: true, deliverAs: "followUp" });
		assert.deepEqual(noticeDelivery(stopped("interrupted")), { triggerTurn: true, deliverAs: "followUp" });
	});
});

describe("sendNotice", () => {
	it("sends the notice as a custom message for the model, with its details, and writes no entry", () => {
		const pi = fakePi();
		const notice = buildNotice("question", runOf({ status: "running", questions: [questionOf()] }));

		sendNotice(pi, notice, { triggerTurn: true, deliverAs: "followUp" });

		assert.deepEqual(pi.sent, [
			{
				message: { customType: "pi-subflow-notify", content: notice.text, display: false, details: notice.details },
				options: { triggerTurn: true, deliverAs: "followUp" },
			},
		]);
		assert.deepEqual(pi.entries, []);
		assert.equal(NOTICE_CUSTOM_TYPE, "pi-subflow-notify");
	});

	it("never shows a notice in the transcript, whatever its kind and however it is delivered", () => {
		const pi = fakePi();
		const deliveries = [
			{ triggerTurn: true, deliverAs: "followUp" },
			{ triggerTurn: false, deliverAs: "nextTurn" },
		] as const;

		const notices = oneOfEveryKind();
		for (const notice of notices) {
			for (const delivery of deliveries) sendNotice(pi, notice, delivery);
		}

		assert.equal(pi.sent.length, KINDS.length * deliveries.length);
		for (const [index, sent] of pi.sent.entries()) {
			assert.equal(sent.message.display, false, `message ${index} is shown`);
			assert.equal(sent.message.customType, "pi-subflow-notify");
			assert.equal(sent.message.content, notices[Math.floor(index / deliveries.length)]?.text);
			assert.deepEqual(sent.options, deliveries[index % deliveries.length]);
		}
		assert.deepEqual(pi.entries, []);
	});

	it("is not sent again for an event that run.notified keeps, which is what its key is for", () => {
		const pi = fakePi();
		const run = runOf({ status: "running", holes: [holeOf()] });
		const announce = (): boolean => {
			const notice = buildNotice("hole", run);
			if (run.notified.includes(notice.key)) return false;
			sendNotice(pi, notice, noticeDelivery(notice));
			run.notified.push(notice.key);
			return true;
		};

		assert.equal(announce(), true);
		assert.equal(announce(), false);
		assert.equal(pi.sent.length, 1);
		assert.deepEqual(run.notified, ["hole:hole#3d9a1b7c"]);
	});

	it("takes the `pi` object an extension receives", () => {
		assert.equal(asTranscript(null as unknown as ExtensionAPI), null);
	});
});

describe("remindNotice", () => {
	it("puts a reminder line above the notice that went out, under a key of its own", () => {
		const notice = buildNotice("question", runOf({ status: "running", questions: [questionOf()] }));
		const again = remindNotice(notice, [notice.key]);

		assert.equal(again.key, "question:q-8f2c1a4b5c6:again1");
		assert.equal(again.kind, notice.kind);
		assert.equal(again.text, `Reminder: the session compacted after this was announced, and it still waits.\n${notice.text}`);
		assert.deepEqual(again.details, notice.details, "the reminder names the same question");
		assert.equal(notice.key, "question:q-8f2c1a4b5c6", "the announcement keeps the key it went out under");
	});

	it("counts the reminders the record keeps, so a resume says each one once", () => {
		const notice = buildNotice("hole", runOf({ status: "running", holes: [holeOf()] }));

		assert.equal(remindNotice(notice, [notice.key]).key, "hole:hole#3d9a1b7c:again1");
		assert.equal(remindNotice(notice, [notice.key, "hole:hole#3d9a1b7c:again1"]).key, "hole:hole#3d9a1b7c:again2");
	});
});

describe("cards", () => {
	it("gives a started card the run, its phases, and its asks", () => {
		assert.deepEqual(startedCard(runOf()), {
			kind: "started",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			delegation: false,
			phases: 2,
			asks: 3,
		});
		assert.equal(startedCard(runOf({ source: { kind: "delegate" } })).delegation, true);
	});

	it("gives a settled card what the display mockups list for a completed run", () => {
		const card = settledCard(runOf());

		assert.deepEqual(card, {
			kind: "settled",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			delegation: false,
			status: "completed",
			elapsedMs: ELAPSED_MS,
			asksDone: 3,
			asksTotal: 3,
			costUsd: 0.61,
			reported: 3,
			reports: [
				{ at: 1, phase: "调研每个改动文件", tag: "risk", item: "src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml" },
				{ at: 2, phase: "调研每个改动文件", tag: "change", item: { file: "src/checkout.ts", added: 12 } },
				{ at: 3, phase: "汇总并产出最终报告", item: { note: "no blockers" } },
			],
			artifactCount: 2,
			artifacts: [
				{ id: "report", kind: "markdown", title: "最终报告.md", path: "artifacts/report.md", primary: true },
				{ id: "review-metrics", kind: "metrics", title: "review-metrics", primary: false },
			],
			primaryArtifact: "最终报告.md",
			phases: [
				{ index: 0, name: "调研每个改动文件", state: "done", successors: [1] },
				{ index: 1, name: "汇总并产出最终报告", state: "done", successors: [] },
			],
			returnValue: VALUE,
		});
	});

	it("keeps the edges of each phase of a settled card, so that its graph can mark a phase that leads back", () => {
		const phases: PhaseNode[] = [
			{ index: 0, name: "实现修复", successors: [1], asks: 1, commands: 0, loop: false },
			{ index: 1, name: "修复剩余失败", successors: [0, 2], asks: 1, commands: 0, loop: true },
			{ index: 2, name: "汇总并产出最终报告", successors: [], asks: 1, commands: 0, loop: false },
		];
		const card = settledCard(
			runOf({
				phases,
				phaseStates: [
					{ index: 0, state: "done", entered: 2 },
					{ index: 1, state: "done", entered: 1 },
					{ index: 2, state: "pending", entered: 0 },
				],
			}),
		);

		assert.deepEqual(
			card.phases.map((phase) => [phase.name, phase.state, phase.successors]),
			[
				["实现修复", "done", [1]],
				["修复剩余失败", "done", [0, 2]],
				["汇总并产出最终报告", "pending", []],
			],
		);
	});

	it("carries the stop reason and the error of a stopped run, and the asks it did not make", () => {
		const card = settledCard(
			runOf({
				status: "stopped",
				stopReason: "budget",
				result: undefined,
				steps: [step(1, "done"), step(2, "cancelled"), step(3, "cancelled")],
				error: { name: "BudgetExceeded", message: "max cost $2.00 reached" },
			}),
		);

		assert.equal(card.status, "stopped");
		assert.equal(card.stopReason, "budget");
		assert.deepEqual(card.error, { name: "BudgetExceeded", message: "max cost $2.00 reached" });
		assert.equal(card.asksDone, 1);
		assert.equal(card.asksTotal, 3);
		assert.equal("returnValue" in card, false);
	});

	it("carries the error of an errored run with its place in the script, and the state of every phase", () => {
		const error = { name: "AgentFailed", message: "fixer: 200 tool calls without a final answer (ask #11)", location: "L18:C9" };
		const card = settledCard(
			runOf({
				status: "errored",
				error,
				phaseStates: [
					{ index: 0, state: "failed", entered: 1 },
					{ index: 1, state: "pending", entered: 0 },
				],
			}),
		);

		assert.equal(card.status, "errored");
		assert.deepEqual(card.error, error);
		assert.equal("stopReason" in card, false);
		assert.deepEqual(
			card.phases.map((phase) => [phase.name, phase.state]),
			[
				["调研每个改动文件", "failed"],
				["汇总并产出最终报告", "pending"],
			],
		);
	});

	it("keeps the last ten reports, newest last, and counts every one", () => {
		const reports = Array.from({ length: 12 }, (_, index) => ({
			at: index + 1,
			phase: "汇总并产出最终报告",
			item: { n: index + 1 },
		}));

		const card = settledCard(runOf({ reports }));

		assert.equal(card.reported, 12);
		assert.deepEqual(
			card.reports.map((report) => (report.item as { n: number }).n),
			[3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
		);
		assert.equal("tag" in (card.reports[0] ?? {}), false);
	});

	it("cuts a reported item of a settled card that runs long, and keeps the short ones as they are", () => {
		const reports = Array.from({ length: 12 }, (_, index) => ({
			at: index + 1,
			phase: "汇总并产出最终报告",
			item: index === 4 ? { note: "x".repeat(100_000) } : { n: index + 1 },
		}));
		const card = settledCard(runOf({ reports }));
		const carried = card.reports.find((report) => report.at === 5);
		const item = carried?.item as string;

		assert.equal(card.reported, 12);
		assert.ok(item.startsWith("note: xxx"), "the item keeps the flattened form of the short ones");
		assert.equal(item.endsWith(`… (cut after 2000 characters; ${GET} returns all of it)`), true);
		assert.ok(JSON.stringify(card).length < 30_000, `the card stays small: ${JSON.stringify(card).length} characters`);
		assert.deepEqual(
			card.reports.filter((report) => report.at !== 5).map((report) => (report.item as { n: number }).n),
			[3, 4, 6, 7, 8, 9, 10, 11, 12],
		);
	});

	it("keeps a settled card small when every report it carries runs long", () => {
		const reports = Array.from({ length: 10 }, (_, index) => ({
			at: index + 1,
			phase: "汇总并产出最终报告",
			item: { chunk: "x".repeat(100_000) },
		}));

		const card = settledCard(runOf({ reports }));

		assert.ok(JSON.stringify(card).length < 30_000, `the card stays small: ${JSON.stringify(card).length} characters`);
		assert.equal(
			card.reports.every((report) => typeof report.item === "string"),
			true,
		);
	});

	it("cuts a return value of a settled card that runs long, and keeps a short one as it is", () => {
		const short = settledCard(runOf({ result: { value: { n: 1 } } }));
		assert.deepEqual(short.returnValue, { n: 1 });
		assert.equal("returnValueText" in short, false);

		const card = settledCard(runOf({ result: { value: { doc: "x".repeat(100_000) } } }));
		assert.equal("returnValue" in card, false);
		assert.equal((card.returnValueText ?? "").endsWith(`… (cut after 2000 characters; ${GET} returns all of it)`), true);
		assert.ok(JSON.stringify(card).length < 30_000, `the card stays small: ${JSON.stringify(card).length} characters`);
	});

	it("cuts an error message of a settled card that runs long", () => {
		const card = settledCard(
			runOf({
				status: "errored",
				error: { name: "AgentFailed", message: `e${"x".repeat(100_000)}` },
			}),
		);

		assert.equal((card.error?.message ?? "").endsWith(`… (cut after 2000 characters; ${GET} returns all of it)`), true);
		assert.ok(JSON.stringify(card).length < 30_000, `the card stays small: ${JSON.stringify(card).length} characters`);
	});

	it("cuts a long phase name and artifact title of a settled card", () => {
		const card = settledCard(
			runOf({
				phases: [{ index: 0, name: "p".repeat(10_000), successors: [], asks: 1, commands: 0, loop: false }],
				phaseStates: [{ index: 0, state: "done", entered: 1 }],
				artifacts: [{ id: "a", kind: "markdown", title: "t".repeat(10_000), version: 1, primary: true, items: [] }],
			}),
		);

		assert.equal((card.phases[0]?.name ?? "").endsWith(`… (cut after 2000 characters; ${GET} returns all of it)`), true);
		assert.equal((card.artifacts[0]?.title ?? "").endsWith(`… (cut after 2000 characters; ${GET} returns all of it)`), true);
		assert.ok(JSON.stringify(card).length < 30_000, `the card stays small: ${JSON.stringify(card).length} characters`);
	});

	it("needs a run that settled", () => {
		for (const status of ["running", "paused", "superseded"] as const) {
			assert.throws(
				() => settledCard(runOf({ status })),
				new RegExp(`needs a run that settled, and wf-4c1a9b7e2d30 is ${status}\\.`),
			);
		}
	});

	it("gives a question card the agent, the question, its evidence, and when it was asked", () => {
		assert.deepEqual(questionCard(WAITING, questionOf()), {
			kind: "question",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			delegation: false,
			id: "q-8f2c1a4b5c6",
			agent: "fixer",
			question: "Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
			evidence: "config/retry.yaml sets attempts: 5",
			askedAt: 1_700_000_000_000,
		});
	});

	it("gives a hole card the hole, its bindings, and the draft path with its line", () => {
		assert.deepEqual(holeCard(WAITING, holeOf()), {
			kind: "hole",
			runId: "wf-4c1a9b7e2d30",
			name: "修复 checkout 失败的测试",
			delegation: false,
			id: "hole#3d9a1b7c",
			holeName: "pickFixStrategy",
			type: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
			prompt: "Decide which failing test to fix next and fix it.",
			line: 27,
			column: 10,
			bindings: [
				{ name: "fix", type: "Fix" },
				{ name: "failures", type: "TestFailure[]" },
			],
			scriptPath: SCRIPT,
		});
	});

	it("keeps every card plain JSON, so it survives the session file", () => {
		for (const card of everyCard()) {
			assert.deepEqual(JSON.parse(JSON.stringify(card)), card, card.kind);
		}
	});

	it("never carries text for the model", () => {
		for (const card of everyCard()) {
			const text = JSON.stringify(card);
			assert.equal(text.includes("Next:"), false, card.kind);
			for (const notice of oneOfEveryKind()) {
				assert.equal(text.includes(notice.text), false, card.kind);
			}
		}
	});
});

describe("appendCard and commandOutput", () => {
	it("appends a card once, as it is, and sends nothing to the model", () => {
		const pi = fakePi();
		const card = startedCard(runOf());

		appendCard(pi, card);

		assert.deepEqual(pi.entries, [{ customType: "pi-subflow-card", data: card }]);
		assert.deepEqual(pi.sent, []);
		assert.equal(CARD_ENTRY_TYPE, "pi-subflow-card");
	});

	it("appends what a command printed under the output type, as a copy of its lines", () => {
		const pi = fakePi();
		const lines = ["reviewer  project  Reviews a diff for defects", "✓ pi child 1.6.0"];

		commandOutput(pi, lines);

		assert.deepEqual(pi.entries, [{ customType: "pi-subflow-output", data: { lines } }]);
		assert.notEqual((pi.entries[0]?.data as { lines: string[] } | undefined)?.lines, lines);
		assert.deepEqual(pi.sent, []);
		assert.equal(OUTPUT_ENTRY_TYPE, "pi-subflow-output");
	});

	it("gives what a command prints as the mode allows: an entry in the terminal UI, in RPC mode, and in json mode; the lines on the standard output of pi in print mode", () => {
		for (const mode of ["tui", "rpc", "json"] as const) {
			const pi = fakePi();
			const written: string[] = [];
			commandOutputFor(pi, ["a line", "another"], mode, (text) => written.push(text));
			assert.deepEqual(pi.entries, [{ customType: OUTPUT_ENTRY_TYPE, data: { lines: ["a line", "another"] } }], mode);
			assert.deepEqual(
				written,
				[],
				`${mode} writes nothing to the standard output: an entry is drawn there, or is a line of a JSON stream`,
			);
		}

		const pi = fakePi();
		const written: string[] = [];
		commandOutputFor(pi, ["a line", "another"], "print", (text) => written.push(text));
		assert.deepEqual(pi.entries, [], "nothing handles an entry in print mode, so none is appended");
		assert.deepEqual(written, ["a line\nanother\n"], "the lines are written as one text, each on its own line");
	});

	it("uses no entry type but the two, and sends no message that is shown", () => {
		const pi = fakePi();

		for (const notice of oneOfEveryKind()) sendNotice(pi, notice, noticeDelivery(notice));
		for (const card of everyCard()) appendCard(pi, card);
		commandOutput(pi, ["✓ sandbox ok"]);

		assert.deepEqual([...new Set(pi.entries.map((entry) => entry.customType))].sort(), ["pi-subflow-card", "pi-subflow-output"]);
		assert.deepEqual(
			pi.entries.filter((entry) => entry.customType === "pi-subflow-card").map((entry) => (entry.data as CardData).kind),
			["started", "settled", "settled", "question", "hole"],
		);
		assert.deepEqual([...new Set(pi.sent.map((sent) => sent.message.customType))], ["pi-subflow-notify"]);
		assert.equal(
			pi.sent.every((sent) => sent.message.display === false),
			true,
		);
	});
});
