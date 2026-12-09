import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ExtensionAPI, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

import type { Engine, WorkflowToolDetails } from "../tools.ts";
import { registerTools } from "../tools.ts";
import { type Span, spanText } from "../tui/format.ts";
import { callRow, type ResultOptions, renderCall, renderResult, resultRows, type ToolName } from "../tui/tool-rows.ts";
import type { PhaseView, PlanView, RunSnapshot, RunStatus, RunSummary, RunView } from "../tui/view.ts";

/** The name of the run of the display mockups, with wide characters. */
const NAME = "修复 checkout 失败的测试";

/** A name with an emoji and a sequence joined by zero-width characters. */
const EMOJI_NAME = "fix checkout 🧭 👨‍👩‍👧";

/** The id of the run of the mockups. */
const RUN_ID = "wf-4c1a9b7e2d30";

/** The moment every duration is measured at. */
const NOW = Date.UTC(2026, 10, 24, 3, 0, 0);

/** Where the draft of the run is kept. */
const DRAFT =
	"/Users/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/fix-checkout-7f3a.workflow.ts";

/** The widths every row is drawn at. */
const WIDTHS = [120, 80, 60] as const;

/** What the host binds to expanding a result. */
const HINT = "ctrl+o to expand";

/** A theme written by hand that marks every token, to see how a row is painted. */
const THEME = {
	fg: (token: string, value: string) => `<${token}>${value}</>`,
	bold: (value: string) => `<b>${value}</b>`,
} as unknown as Theme;

/** A theme written by hand that writes real escape codes, one color per token, so a width can be measured with them in. */
const CODED = {
	fg: (token: string, value: string) =>
		`\x1b[38;5;${[...token].reduce((sum, sign) => sum + sign.charCodeAt(0), 0) % 200}m${value}\x1b[39m`,
	bold: (value: string) => `\x1b[1m${value}\x1b[22m`,
} as unknown as Theme;

/** What pi hands a renderer of a tool, as far as the rows read it. */
type Context = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

/** What pi hands a renderer of a tool: the arguments of the call, and the keys of the host, styled as pi styles them. */
function contextOf(args: object, key: string): Context {
	return {
		args,
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent: undefined,
		keyText: (binding: string) => (binding === "app.tools.expand" ? key : ""),
		keyHint: (binding: string, description: string) =>
			`\x1b[2m${binding === "app.tools.expand" ? key : "?"} ${description}\x1b[22m`,
	} as unknown as Context;
}

/** One phase of a graph. `asks` is what is done and what there is in all. */
function phase(index: number, name: string, state: PhaseView["state"], asks: [number, number], successors: number[]): PhaseView {
	return {
		index,
		name,
		state,
		asks: { done: asks[0], total: asks[1] },
		commands: { done: state === "done" ? 1 : 0, total: 1 },
		failed: 0,
		rounds: 0,
		successors,
	};
}

/** The phases of the run as it is planned: every one pending, with the asks of one round. */
const PLANNED: PhaseView[] = [
	phase(0, "调研每个改动文件", "pending", [0, 6], [1]),
	phase(1, "实现修复", "pending", [0, 3], [2]),
	phase(2, "Check that the tests still pass", "pending", [0, 2], [3]),
	phase(3, "修复剩余失败", "pending", [0, 2], [2, 4]),
	phase(4, "汇总并产出最终报告", "pending", [0, 1], []),
];

/** The plan of a run that was just started. */
const PLAN: PlanView = {
	name: NAME,
	source: { kind: "script", label: "inline" },
	script: { text: 'await phase("调研每个改动文件");', path: "" },
	phases: PLANNED,
	agents: 4,
	asks: 14,
	commands: 4,
	commandSet: [],
	model: "zai-coding-cn/glm-5.3",
	models: [],
	thinking: "high",
	maxConcurrency: 8,
	tools: ["read", "bash"],
	mcp: false,
	budgets: { timeout: { used: 0, limit: 1_800_000 }, toolCalls: { used: 0, limit: undefined }, cost: { used: 0, limit: 2 } },
	definitions: [],
	warnings: [],
};

/** A run as a view of it reads it. */
function run(status: RunStatus, extra: Partial<RunView> = {}): RunView {
	return {
		id: RUN_ID,
		name: NAME,
		status,
		startedAt: NOW - 192_000,
		elapsedMs: 192_000,
		model: "glm-5.3",
		maxConcurrency: 8,
		source: { kind: "script", label: DRAFT },
		waiting: "none",
		usage: { input: 1_236_000, output: 86_200, costUsd: 0.42 },
		budgets: PLAN.budgets,
		...extra,
	};
}

/** The run of the mockups three phases in, waiting for the answer to one question. */
const SNAPSHOT: RunSnapshot = {
	run: run("running", { waiting: "answer" }),
	phases: [
		phase(0, "调研每个改动文件", "done", [6, 6], [1]),
		phase(1, "实现修复", "done", [3, 3], [2]),
		phase(2, "Check that the tests still pass", "done", [2, 2], [3]),
		phase(3, "修复剩余失败", "active", [0, 2], [2, 4]),
		phase(4, "汇总并产出最终报告", "pending", [0, 1], []),
	],
	steps: [],
	agents: [],
	logs: [],
	reports: [],
	artifacts: [],
	questions: [
		{
			id: "q-8f2c1a",
			agent: "fixer",
			question: "Keep the old 3-attempt limit?",
			evidence: "config/retry.yaml",
			askedAt: NOW - 30_000,
		},
	],
	holes: [],
};

/** One run of the list of `workflow_run list`. */
const summary = (id: string, status: RunStatus): RunSummary => ({
	run: run(status, { id }),
	phasesFinished: 3,
	phasesTotal: 5,
	asks: { done: 11, total: 14 },
});

/** The options of a result row for a width. */
const options = (width: number, extra: Partial<ResultOptions> = {}): ResultOptions => ({
	width,
	expanded: false,
	expandHint: HINT,
	...extra,
});

/** The text of each line of a row. */
const texts = (lines: readonly (readonly Span[])[]): string[] => lines.map((line) => spanText(line));

/** Every span of one line, as `token:text`, with a star for a bold span. */
const marked = (line: readonly Span[]): string[] => line.map((piece) => `${piece.token}:${piece.text}${piece.bold ? "*" : ""}`);

/** The arguments of the calls of the display mockups. */
const CALLS: Record<ToolName, object> = {
	workflow: { action: "create", name: NAME, script: "const n = 1;" },
	workflow_run: { action: "get", run_id: RUN_ID },
	workflow_steer: { run_id: RUN_ID, agent: "reviewer", message: "Skip the coupon test, look at the lock leak first" },
	workflow_reply: { action: "answer", run_id: RUN_ID, question_id: "q-8f2c1a", message: "Keep the old limit." },
	workflow_delegate: {
		action: "run",
		tasks: [
			{ agent: "reviewer", task: "Review" },
			{ agent: "judge", task: "Judge" },
		],
	},
};

/** What the call row of each mockup reads. */
const CALL_TEXTS: Record<ToolName, string> = {
	workflow: `workflow create name="${NAME}" script 12 chars`,
	workflow_run: `workflow_run get run_id="${RUN_ID}"`,
	workflow_steer: 'workflow_steer agent="reviewer" message="Skip the coupon test, look at the lock leak first"',
	workflow_reply: 'workflow_reply answer question_id="q-8f2c1a"',
	workflow_delegate: "workflow_delegate run tasks=2",
};

/** A script that does not compile, as the `workflow` result carries it. */
const COMPILE_ERROR: WorkflowToolDetails = {
	kind: "error",
	code: "compile_failed",
	message: "The script does not compile.",
	diagnostics: [
		{ line: 12, column: 5, message: "Cannot find name 'wrld'.", code: "TS2552" },
		{ line: 18, column: 9, message: "Expected ';'.", code: "TS1005" },
	],
};

describe("callRow", () => {
	it("reads as the mockups of the document: the name, the action, and up to two arguments that say what the call is about", () => {
		for (const tool of Object.keys(CALLS) as ToolName[]) {
			assert.equal(spanText(callRow(tool, CALLS[tool], 120)), CALL_TEXTS[tool], tool);
		}
	});

	it("draws the name bold in toolTitle, the action in accent, and the arguments in muted", () => {
		assert.deepEqual(marked(callRow("workflow", CALLS.workflow, 120)), [
			"toolTitle:workflow*",
			"text: ",
			"accent:create",
			"text: ",
			`muted:name="${NAME}"`,
			"text: ",
			"muted:script 12 chars",
		]);
		assert.deepEqual(marked(callRow("workflow_steer", CALLS.workflow_steer, 120)).slice(0, 3), [
			"toolTitle:workflow_steer*",
			"text: ",
			'muted:agent="reviewer"',
		]);
	});

	it("names no more than two arguments, the first of those an action has, and none for an action that has none", () => {
		assert.equal(
			spanText(
				callRow("workflow", { action: "create", name: "a", script: "x", path: "/p.ts", saved: "s", max_concurrency: 4 }, 120),
			),
			'workflow create name="a" script 1 chars',
		);
		assert.equal(
			spanText(callRow("workflow", { action: "create", path: "/p.ts", saved: "fix" }, 120)),
			'workflow create path="/p.ts" saved="fix"',
		);
		assert.equal(
			spanText(callRow("workflow", { action: "save", name: "fix-checkout", scope: "project", description: "d" }, 120)),
			'workflow save name="fix-checkout" scope="project"',
		);
		assert.equal(spanText(callRow("workflow", { action: "list_saved" }, 120)), "workflow list_saved");
		assert.equal(spanText(callRow("workflow", { action: "eval", script: "return 1;" }, 120)), "workflow eval script 9 chars");
		assert.equal(
			spanText(callRow("workflow_run", { action: "wait", run_id: "wf-1", timeout_ms: 5000 }, 120)),
			'workflow_run wait run_id="wf-1" timeout_ms=5000',
		);
		assert.equal(
			spanText(callRow("workflow_run", { action: "transcript", run_id: "wf-1", agent: "fixer", lines: 20 }, 120)),
			'workflow_run transcript run_id="wf-1" agent="fixer"',
		);
		assert.equal(
			spanText(callRow("workflow_run", { action: "discard", run_id: "wf-1" }, 120)),
			'workflow_run discard run_id="wf-1"',
		);
		assert.equal(
			spanText(callRow("workflow_reply", { action: "fill_hole", run_id: "wf-1", hole_id: "hole-3d9a1b7c" }, 120)),
			'workflow_reply fill_hole hole_id="hole-3d9a1b7c"',
		);
		assert.equal(spanText(callRow("workflow_delegate", { tasks: [1, 2, 3] }, 120)), "workflow_delegate run tasks=3");
		assert.equal(
			spanText(callRow("workflow_delegate", { action: "resume", run_id: "wf-1", agent: "fixer", task: "t" }, 120)),
			'workflow_delegate resume run_id="wf-1" agent="fixer"',
		);
	});

	it("keeps a name with wide characters, and one with an emoji, and makes any text one clean line", () => {
		assert.equal(
			spanText(callRow("workflow", { action: "create", name: EMOJI_NAME }, 120)),
			`workflow create name="${EMOJI_NAME}"`,
		);
		assert.equal(
			spanText(callRow("workflow", { action: "create", name: "  two\nlines\tand \x1b[31mcolor\x1b[39m " }, 120)),
			'workflow create name="two lines and color"',
		);
	});

	it("is never wider than 120, 80, or 60 columns, and ends with the mark of what was cut", () => {
		const long = `fix ${"修复 ".repeat(40)}${"🧭".repeat(10)}`;
		for (const width of WIDTHS) {
			for (const tool of Object.keys(CALLS) as ToolName[]) {
				for (const args of [CALLS[tool], { action: "create", name: long }, { run_id: RUN_ID, agent: "fixer", message: long }]) {
					const [line] = callRow(tool, args, width);

					assert.ok(visibleWidth(spanText([line])) <= width, `${tool} at ${width}`);
				}
			}
		}
		const cut = callRow("workflow_steer", { agent: "fixer", message: long }, 60);
		assert.ok(cut.at(-1)?.text.endsWith("…"), "a row that was cut ends with the mark");
	});
});

describe("resultRows", () => {
	it("reads as the mockups of the document: one line for each tool", () => {
		assert.deepEqual(
			texts(
				resultRows("workflow", { kind: "started", runId: RUN_ID, status: "running", draftPath: DRAFT, plan: PLAN }, options(120)),
			),
			[`✓ Run started · 5 phases · 14 asks · 4 subagents (${HINT})`],
		);
		assert.deepEqual(texts(resultRows("workflow_run", { kind: "snapshot", snapshot: SNAPSHOT }, options(120))), [
			"◉ running · phase 3/5 · asks 11/14 · 3m 12s · 1 question waiting",
		]);
		assert.deepEqual(
			texts(
				resultRows(
					"workflow_steer",
					{ kind: "steered", runId: RUN_ID, state: "delivered" },
					options(120, { args: CALLS.workflow_steer }),
				),
			),
			["✓ delivered to reviewer"],
		);
		assert.deepEqual(
			texts(resultRows("workflow_reply", { kind: "answered", questionId: "q-8f2c1a", delivered: true }, options(120))),
			["✓ answer sent · q-8f2c1a"],
		);
		assert.deepEqual(
			texts(
				resultRows(
					"workflow_delegate",
					{ kind: "started", runId: "wf-9b0d2e4f61aa", status: "running" },
					options(120, { args: CALLS.workflow_delegate }),
				),
			),
			["✓ 2 tasks started in the background · wf-9b0d2e4f61aa"],
		);
	});

	it("draws the outcome glyph in the token of the outcome and the line in toolOutput", () => {
		assert.deepEqual(
			marked(
				resultRows(
					"workflow_steer",
					{ kind: "steered", runId: RUN_ID, state: "queued" },
					options(120, { args: CALLS.workflow_steer }),
				)[0] ?? [],
			),
			["success:✓", "text: ", "toolOutput:queued for reviewer", "dim: · ", "muted:it gets the message with its next ask"],
		);
		assert.deepEqual(
			marked(
				resultRows(
					"workflow_steer",
					{ kind: "steered", runId: RUN_ID, state: "missed" },
					options(120, { args: CALLS.workflow_steer }),
				)[0] ?? [],
			).slice(0, 3),
			["error:✗", "text: ", "toolOutput:reviewer could not be reached"],
		);
		const started = resultRows(
			"workflow",
			{ kind: "started", runId: RUN_ID, status: "running", plan: PLAN },
			options(120, { expanded: true }),
		);
		assert.deepEqual(marked(started[0] ?? []), [
			"success:✓",
			"text: ",
			"text:Run started",
			"dim: · ",
			"muted:5 phases",
			"dim: · ",
			"muted:14 asks",
			"dim: · ",
			"muted:4 subagents",
		]);
	});

	it("adds the plan of the workflow when the result is expanded: the graph, the settings, and the draft", () => {
		const details: WorkflowToolDetails = { kind: "started", runId: RUN_ID, status: "running", draftPath: DRAFT, plan: PLAN };

		assert.deepEqual(texts(resultRows("workflow", details, options(120, { expanded: true }))), [
			"✓ Run started · 5 phases · 14 asks · 4 subagents",
			"  ○ 调研每个改动文件 → ○ 实现修复 → ○ Check that the tests still pass → ○ 修复剩余失败 ↺ → ○ 汇总并产出最终报告",
			"  concurrency 8 · zai-coding-cn/glm-5.3 · thinking high · MCP off · budgets 30m · tool calls unlimited · $2.00",
			`  draft …${DRAFT.slice(DRAFT.indexOf("/ning/.pi"))}`,
		]);
		assert.deepEqual(marked(resultRows("workflow", details, options(120))[0] ?? []).slice(-1), ["dim: (ctrl+o to expand)"]);
		// A model the user picked in the confirmation dialog is the model of the run, and the row says so.
		const chosen: WorkflowToolDetails = {
			...details,
			plan: { ...PLAN, modelOverride: "openai/gpt-5" },
		};
		const settings = texts(resultRows("workflow", chosen, options(120, { expanded: true })))[2] ?? "";
		assert.match(
			settings,
			/^ {2}concurrency 8 · openai\/gpt-5 for every subagent, as the user chose · thinking high · MCP off · budgets 30m/,
		);
		// A thinking level the user picked is said as the level in effect, which is the one the model supports.
		const level =
			texts(
				resultRows(
					"workflow",
					{ ...chosen, plan: { ...PLAN, modelOverride: "openai/gpt-5", thinking: "high", thinkingOverride: "max" } },
					options(120, { expanded: true }),
				),
			)[2] ?? "";
		assert.match(level, /· thinking high, as the user chose · MCP off/);
		// A run that names no level says default, as pi leaves it to the model.
		const none =
			texts(resultRows("workflow", { ...details, plan: { ...PLAN, thinking: "" } }, options(120, { expanded: true })))[2] ?? "";
		assert.match(none, /· thinking default · MCP off/);
		// Without the hint of the key there is nothing to say, and the line stays as it is.
		assert.deepEqual(texts(resultRows("workflow", details, options(120, { expandHint: "" }))), [
			"✓ Run started · 5 phases · 14 asks · 4 subagents",
		]);
		assert.deepEqual(texts(resultRows("workflow", details, options(120, { expandHint: undefined }))), [
			"✓ Run started · 5 phases · 14 asks · 4 subagents",
		]);
	});

	it("says of an amend that the run was amended, and of a run without a plan only that it started", () => {
		assert.equal(
			texts(
				resultRows(
					"workflow",
					{ kind: "started", runId: RUN_ID, status: "running", plan: PLAN },
					options(120, { args: { action: "amend", run_id: RUN_ID } }),
				),
			)[0],
			`✓ Run amended · 5 phases · 14 asks · 4 subagents (${HINT})`,
		);
		assert.deepEqual(texts(resultRows("workflow", { kind: "started", runId: RUN_ID, status: "running" }, options(120))), [
			`✓ Run started · ${RUN_ID}`,
		]);
	});

	it("reads the plan of a result kept before the thinking level was written with it: the level says default, and no pick is claimed", () => {
		// pi keeps the details of a result with the session, and a session is drawn again each time it is opened: a result of the
		// 0.2.1 version has no thinking level and no picks, and its row took the session down on every load.
		const kept: PlanView = { ...PLAN };
		delete (kept as Partial<PlanView>).thinking;
		const details: WorkflowToolDetails = { kind: "started", runId: RUN_ID, status: "running", plan: kept };
		assert.deepEqual(texts(resultRows("workflow", details, options(120, { expanded: true }))), [
			"✓ Run started · 5 phases · 14 asks · 4 subagents",
			"  ○ 调研每个改动文件 → ○ 实现修复 → ○ Check that the tests still pass → ○ 修复剩余失败 ↺ → ○ 汇总并产出最终报告",
			"  concurrency 8 · zai-coding-cn/glm-5.3 · thinking default · MCP off · budgets 30m · tool calls unlimited · $2.00",
		]);
		// A level kept without the pick that chose it is the level of the run, as before.
		const chosen: PlanView = { ...kept, modelOverride: "openai/gpt-5" };
		assert.match(
			texts(resultRows("workflow", { ...details, plan: chosen }, options(120, { expanded: true })))[2] ?? "",
			/openai\/gpt-5 for every subagent, as the user chose · thinking default ·/,
		);
	});

	it("reads a result that carries no kind, as after pi turned the call away, as what its text says in error, and as every line of it when expanded", () => {
		const said = [
			'Validation failed for tool "workflow_delegate":',
			"  - tasks.0.system: unknown field",
			"",
			"Received arguments:",
			"{",
			'  "action": "run"',
			"}",
		].join("\n");
		// pi keeps no details of a call it turned away: an empty object with the session, and nothing while the row is drawn.
		for (const details of [{}, undefined] as const) {
			const kept = details as WorkflowToolDetails | undefined;
			const rows = resultRows("workflow_delegate", kept, options(120, { text: said }));
			assert.deepEqual(
				texts(rows),
				['✗ Validation failed for tool "workflow_delegate": (ctrl+o to expand)'],
				JSON.stringify(details),
			);
			assert.deepEqual(marked(rows[0] ?? []), [
				"error:✗",
				"text: ",
				'error:Validation failed for tool "workflow_delegate":',
				"dim: (ctrl+o to expand)",
			]);
			assert.deepEqual(
				texts(resultRows("workflow_delegate", kept, options(120, { text: said, expanded: true }))),
				[
					'✗ Validation failed for tool "workflow_delegate":',
					"  - tasks.0.system: unknown field",
					"  Received arguments:",
					"  {",
					'  "action": "run"',
					"  }",
				],
				JSON.stringify(details),
			);
		}
		// A result that says nothing at all is said to have come to nothing, and a long text is clipped like any line.
		assert.deepEqual(texts(resultRows("workflow", undefined, options(120))), ["✗ Nothing came of the call"]);
		const long = resultRows("workflow", undefined, options(40, { text: "x".repeat(80) }));
		assert.equal(visibleWidth(spanText(long[0] ?? [])), 40);
	});

	it("reads a script that does not compile as N diagnostics and nothing ran, with one line per diagnostic when expanded", () => {
		assert.deepEqual(texts(resultRows("workflow", COMPILE_ERROR, options(120))), [`✗ 2 diagnostics · nothing ran (${HINT})`]);
		assert.deepEqual(marked(resultRows("workflow", COMPILE_ERROR, options(120))[0] ?? []), [
			"error:✗",
			"text: ",
			"error:2 diagnostics · nothing ran",
			"dim: (ctrl+o to expand)",
		]);
		assert.deepEqual(texts(resultRows("workflow", COMPILE_ERROR, options(120, { expanded: true }))), [
			"✗ 2 diagnostics · nothing ran",
			"  12:5  Cannot find name 'wrld'.",
			"  18:9  Expected ';'.",
		]);
		assert.deepEqual(marked(resultRows("workflow", COMPILE_ERROR, options(120, { expanded: true }))[1] ?? []), [
			"text:  ",
			"muted:12:5  ",
			"text:Cannot find name 'wrld'.",
		]);
	});

	it("draws the glyph of a stopped run in warning, unless the user or the model asked for the stop", () => {
		const glyph = (extra: Partial<RunView>): string =>
			marked(
				resultRows(
					"workflow_run",
					{ kind: "snapshot", snapshot: { ...SNAPSHOT, run: run("stopped", extra) } },
					options(120),
				)[0] ?? [],
			)[0] ?? "";

		assert.equal(glyph({ stopReason: "budget" }), "warning:!");
		assert.equal(glyph({ stopReason: "interrupted" }), "warning:!");
		assert.equal(glyph({ stopReason: "user" }), "muted:!");
		assert.equal(glyph({ stopReason: "model" }), "muted:!");
		assert.equal(
			marked(resultRows("workflow_run", { kind: "controlled", runId: RUN_ID, status: "stopped" }, options(120))[0] ?? [])[0],
			"warning:!",
		);
	});

	it("reads a failure without diagnostics as its code and its message, in error", () => {
		assert.deepEqual(
			marked(
				resultRows(
					"workflow_run",
					{ kind: "error", code: "unknown_run", message: `This session knows no run ${RUN_ID}.` },
					options(120),
				)[0] ?? [],
			),
			["error:✗", "text: ", `error:unknown_run: This session knows no run ${RUN_ID}.`],
		);
	});

	it("reads the other results of workflow_run in one line each", () => {
		const row = (details: WorkflowToolDetails): string => texts(resultRows("workflow_run", details, options(120)))[0] ?? "";

		assert.equal(
			row({ kind: "wait", snapshot: SNAPSHOT, reason: "waiting" }),
			"? running · phase 3/5 · asks 11/14 · 3m 12s · 1 question waiting · waiting for your answer",
		);
		assert.equal(
			row({ kind: "wait", snapshot: SNAPSHOT, reason: "timeout" }),
			"… running · phase 3/5 · asks 11/14 · 3m 12s · 1 question waiting · still going",
		);
		assert.equal(
			row({ kind: "wait", snapshot: SNAPSHOT, reason: "aborted" }),
			"! running · phase 3/5 · asks 11/14 · 3m 12s · 1 question waiting · wait aborted",
		);
		assert.equal(
			row({ kind: "wait", snapshot: { ...SNAPSHOT, run: run("completed"), questions: [] }, reason: "settled" }),
			"✓ completed · phase 3/5 · asks 11/14 · 3m 12s",
		);
		assert.equal(row({ kind: "runs", runs: [] }), "› No run of this workspace yet");
		assert.equal(
			row({ kind: "runs", runs: [summary("wf-1", "running"), summary("wf-2", "completed"), summary("wf-3", "errored")] }),
			"◉ 3 runs · 1 going · 2 settled",
		);
		assert.equal(row({ kind: "controlled", runId: RUN_ID, status: "stopped" }), `! stopped · ${RUN_ID}`);
		assert.equal(row({ kind: "controlled", runId: RUN_ID, status: "running" }), `◉ running · ${RUN_ID}`);
		assert.equal(
			row({
				kind: "transcript",
				runId: RUN_ID,
				agent: "fixer",
				lines: [
					{ role: "user", text: "a" },
					{ role: "assistant", text: "b" },
				],
			}),
			`✓ 2 messages of fixer · ${RUN_ID}`,
		);
		assert.equal(row({ kind: "transcript", runId: RUN_ID, lines: [] }), `✓ No message yet · ${RUN_ID}`);
	});

	it("reads the other results of workflow, of workflow_reply, and of workflow_delegate in one line each", () => {
		const one = (tool: ToolName, details: WorkflowToolDetails, extra: Partial<ResultOptions> = {}): string =>
			texts(resultRows(tool, details, options(120, extra)))[0] ?? "";
		const saved = {
			name: "fix-checkout",
			path: "/w/.pi/subflows/fix-checkout.workflow.ts",
			scope: "project" as const,
			description: "Fixes",
		};

		assert.equal(one("workflow", { kind: "saved", workflow: saved }), "✓ Saved fix-checkout · project");
		assert.equal(
			one("workflow", {
				kind: "savedList",
				workflows: [saved],
				damaged: [{ name: "broken", path: "/p", scope: "global", reason: "no version" }],
			}),
			"✓ 1 saved workflow · 1 cannot be used",
		);
		assert.equal(one("workflow", { kind: "savedList", workflows: [], damaged: [] }), "✓ No saved workflow yet");
		assert.equal(one("workflow", { kind: "eval", value: { ok: true, n: 2 } }), '✓ {"ok":true,"n":2}');
		assert.equal(
			one("workflow_reply", { kind: "answered", questionId: "q-8f2c1a", delivered: false }),
			"✗ nothing sent · q-8f2c1a waits for no answer",
		);
		assert.equal(
			one("workflow_reply", { kind: "filled", holeId: "hole-3d9a1b7c", effectivePath: "/p/effective.ts" }),
			"✓ hole-3d9a1b7c filled · /p/effective.ts",
		);
		assert.equal(
			one(
				"workflow_delegate",
				{ kind: "started", runId: "wf-1", status: "running" },
				{ args: { action: "run", tasks: [1], async: false } },
			),
			"✓ 1 task started · wf-1",
		);
		assert.equal(
			one(
				"workflow_delegate",
				{
					kind: "started",
					runId: "wf-1",
					status: "completed",
					wait: { snapshot: { ...SNAPSHOT, run: run("completed"), questions: [] }, reason: "settled" },
				},
				{ args: { tasks: [1, 2] } },
			),
			"✓ 2 tasks started · completed · 3m 12s · wf-1",
		);
		assert.equal(
			one("workflow_delegate", {
				kind: "definitions",
				definitions: [
					{ name: "judge", path: "/j", scope: "user", description: "Judges", systemPrompt: "Judge." },
					{ name: "bad", path: "/b", scope: "project", reason: "no description" },
				],
			}),
			"✓ 1 agent definition · 1 cannot be used",
		);
		assert.equal(one("workflow_delegate", { kind: "definitions", definitions: [] }), "› No agent definition is defined here");
	});

	it("is never wider than 120, 80, or 60 columns, with a name of wide characters and with one of an emoji", () => {
		const long = `${"修复".repeat(40)} ${"🧭".repeat(12)} ${EMOJI_NAME}`;
		const samples: [ToolName, WorkflowToolDetails][] = [
			[
				"workflow",
				{
					kind: "started",
					runId: RUN_ID,
					status: "running",
					draftPath: DRAFT,
					plan: { ...PLAN, name: long, phases: PLANNED.map((p) => ({ ...p, name: `${p.name} ${long}` })) },
				},
			],
			[
				"workflow",
				{
					kind: "error",
					code: "compile_failed",
					message: long,
					diagnostics: Array.from({ length: 40 }, (_, i) => ({ line: i + 1, column: 3, message: long, code: "TS1" })),
				},
			],
			[
				"workflow",
				{
					kind: "started",
					runId: RUN_ID,
					status: "running",
					draftPath: `/very/long/path/${long}/${long}/draft.workflow.ts`,
					plan: PLAN,
				},
			],
			[
				"workflow",
				{
					kind: "started",
					runId: RUN_ID,
					status: "running",
					plan: {
						...PLAN,
						maxConcurrency: 1,
						model: long,
						mcp: true,
						budgets: { timeout: { used: 0 }, toolCalls: { used: 0, limit: 40 }, cost: { used: 0 } },
					},
				},
			],
			["workflow_run", { kind: "snapshot", snapshot: { ...SNAPSHOT, run: run("errored", { name: long }) } }],
			[
				"workflow_run",
				{ kind: "runs", runs: [summary("wf-1", "running"), summary("wf-2", "paused"), summary("wf-3", "stopped")] },
			],
			["workflow_run", { kind: "error", code: "unknown_run", message: long }],
			["workflow_steer", { kind: "steered", runId: RUN_ID, state: "delivered" }],
			["workflow_reply", { kind: "filled", holeId: "hole-3d9a1b7c", effectivePath: `/a/long/path/${long}/x.ts` }],
			["workflow_delegate", { kind: "started", runId: "wf-9b0d2e4f61aa", status: "running" }],
			["workflow_delegate", { kind: "definitions", definitions: [] }],
		];
		for (const width of WIDTHS) {
			for (const [tool, details] of samples) {
				for (const expanded of [false, true]) {
					const lines = resultRows(
						tool,
						details,
						options(width, { expanded, args: { ...CALLS[tool], agent: long, tasks: [1, 2, 3] } }),
					);

					assert.ok(lines.length >= 1, `${tool} ${details.kind} draws a line`);
					for (const line of lines) {
						const text = spanText(line);

						assert.ok(visibleWidth(text) <= width, `${tool} ${details.kind} at ${width}: ${visibleWidth(text)}`);
					}
				}
			}
		}
	});
});

describe("renderCall and renderResult", () => {
	it("paint the call row with the theme pi hands in, and lay it out for the width pi asks for", () => {
		const component = renderCall("workflow")(CALLS.workflow, THEME, contextOf(CALLS.workflow, "ctrl+o"));

		assert.equal(
			component.render(120)[0],
			`<b><toolTitle>workflow</></b><text> </><accent>create</><text> </><muted>name="${NAME}"</><text> </><muted>script 12 chars</>`,
		);
		const narrow = component.render(60);
		assert.equal(narrow.length, 1);
		assert.ok((narrow[0] ?? "").endsWith("…</>"), narrow[0]);
		// With the escape codes of a theme in it, a line is still no wider than the width.
		for (const width of WIDTHS) {
			for (const details of [
				COMPILE_ERROR,
				{ kind: "started" as const, runId: RUN_ID, status: "running" as const, draftPath: DRAFT, plan: PLAN },
			]) {
				const call = renderCall("workflow_steer")(CALLS.workflow_steer, CODED, contextOf(CALLS.workflow_steer, "ctrl+o")).render(
					width,
				);
				const rows = renderResult("workflow")(
					{ content: [], details },
					{ expanded: true, isPartial: false },
					CODED,
					contextOf(CALLS.workflow, "ctrl+o"),
				).render(width);

				assert.equal(call.length, 1);
				assert.ok(rows.length >= 1);
				for (const line of [...call, ...rows]) {
					assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)}`);
				}
			}
		}
	});

	it("paint the result row, add what it expands to when pi says it is expanded, and end it with the key of the host", () => {
		const details: WorkflowToolDetails = { kind: "started", runId: RUN_ID, status: "running", draftPath: DRAFT, plan: PLAN };
		const result = (expanded: boolean, key: string): readonly string[] =>
			renderResult("workflow")(
				{ content: [], details },
				{ expanded, isPartial: false },
				THEME,
				contextOf(CALLS.workflow, key),
			).render(120);

		assert.equal(
			result(false, "ctrl+o")[0],
			"<success>✓</><text> </><text>Run started</><dim> · </><muted>5 phases</><dim> · </><muted>14 asks</><dim> · </><muted>4 subagents</><dim> (ctrl+o to expand)</>",
		);
		assert.equal(result(false, "ctrl+o").length, 1);
		assert.equal(
			result(true, "ctrl+o")[1],
			"<text>  </><dim>○</><text> </><dim>调研每个改动文件</><dim> → </><dim>○</><text> </><dim>实现修复</><dim> → </><dim>○</><text> </><dim>Check that the tests still pass</><dim> → </><dim>○</><text> </><dim>修复剩余失败</><muted> ↺</><dim> → </><dim>○</><text> </><dim>汇总并产出最终报告</>",
		);
		assert.equal(result(true, "ctrl+o").length, 4);
		// Where the host binds no key to expanding, nothing claims one.
		assert.equal(
			result(false, "")[0],
			"<success>✓</><text> </><text>Run started</><dim> · </><muted>5 phases</><dim> · </><muted>14 asks</><dim> · </><muted>4 subagents</>",
		);
	});

	it("take the agent a message went to and the tasks of a delegation from the arguments of the call", () => {
		assert.equal(
			renderResult("workflow_steer")(
				{ content: [], details: { kind: "steered", runId: RUN_ID, state: "queued" } },
				{ expanded: false, isPartial: false },
				THEME,
				contextOf(CALLS.workflow_steer, "ctrl+o"),
			).render(120)[0],
			"<success>✓</><text> </><toolOutput>queued for reviewer</><dim> · </><muted>it gets the message with its next ask</>",
		);
		assert.equal(
			renderResult("workflow_delegate")(
				{ content: [], details: { kind: "started", runId: "wf-9b0d2e4f61aa", status: "running" } },
				{ expanded: false, isPartial: false },
				THEME,
				contextOf(CALLS.workflow_delegate, "ctrl+o"),
			).render(120)[0],
			"<success>✓</><text> </><text>2 tasks started</text><text> </text><muted>in the background</muted><dim> · </dim><muted>wf-9b0d2e4f61aa</muted>".replace(
				/<\/(text|muted|dim)>/g,
				"</>",
			),
		);

		it("never throw on a later frame: what nothing can be drawn from says so, and the session it is kept in opens", () => {
			// pi falls back to its own rendering only when the factory of a slot throws; what the component throws on a frame is
			// uncaught, and it took the session down each time it was opened.
			const result = renderResult("workflow")(
				{ content: [], details: { kind: "started", runId: RUN_ID, status: "running", plan: null } },
				{ expanded: true, isPartial: false },
				THEME,
				contextOf(CALLS.workflow, "ctrl+o"),
			).render(120);
			assert.deepEqual(result, ["<error>✗</><text> </><text>This result cannot be drawn</>"]);
			const call = renderCall("workflow")(
				{
					get action(): string {
						throw new Error("kept badly");
					},
				},
				THEME,
				contextOf(CALLS.workflow, "ctrl+o"),
			).render(120);
			assert.deepEqual(call, ["<error>✗</><text> </><text>The call of workflow cannot be drawn</>"]);
			// A result pi turned away, with no details, is drawn from its text: through the renderer as through the pure function.
			const said = 'Validation failed for tool "workflow_delegate":\n  - tasks.0.system: unknown field';
			const turnedAway = (expanded: boolean): readonly string[] =>
				renderResult("workflow_delegate")(
					{ content: [{ type: "text", text: said }], details: {} },
					{ expanded, isPartial: false },
					THEME,
					contextOf(CALLS.workflow_delegate, "ctrl+o"),
				).render(120);
			assert.deepEqual(turnedAway(false), [
				'<error>✗</><text> </><error>Validation failed for tool "workflow_delegate":</><dim> (ctrl+o to expand)</>',
			]);
			assert.deepEqual(turnedAway(true), [
				'<error>✗</><text> </><error>Validation failed for tool "workflow_delegate":</>',
				"<text>  </><text>- tasks.0.system: unknown field</>",
			]);
		});
	});
});

describe("the five registered tools", () => {
	/** An engine nothing may touch while the tools are registered: every property is a word, not a function. */
	const engine = new Proxy({}, { get: (_target, key) => `not a function: ${String(key)}` }) as unknown as Engine;
	const registered: ToolDefinition[] = [];
	registerTools({ registerTool: (tool: ToolDefinition) => void registered.push(tool) } as unknown as ExtensionAPI, engine);

	it("draw their call and their result through the rows of the tool of their name", () => {
		const details: WorkflowToolDetails = { kind: "started", runId: RUN_ID, status: "running", draftPath: DRAFT, plan: PLAN };

		// The five run tools draw their rows; the authoring tool, inactive until an authoring opens, has none of its own.
		assert.deepEqual(
			registered.map((tool) => [tool.name, typeof tool.renderCall, typeof tool.renderResult]),
			[...Object.keys(CALL_TEXTS).map((name) => [name, "function", "function"]), ["workflow_agent", "undefined", "undefined"]],
		);
		for (const tool of registered.slice(0, -1)) {
			const name = tool.name as ToolName;
			const args = CALLS[name];

			assert.equal(
				tool.renderCall?.(args, THEME, contextOf(args, "ctrl+o")).render(80)[0],
				renderCall(name)(args, THEME, contextOf(args, "ctrl+o")).render(80)[0],
			);
			assert.equal(
				tool
					.renderResult?.({ content: [], details }, { expanded: true, isPartial: false }, THEME, contextOf(args, "ctrl+o"))
					.render(80).length,
				renderResult(name)(
					{ content: [], details },
					{ expanded: true, isPartial: false },
					THEME,
					contextOf(args, "ctrl+o"),
				).render(80).length,
			);
		}
		// The painted row is the row of the module, with the tokens of the theme in it.
		assert.ok(
			renderCall("workflow_run")(CALLS.workflow_run, THEME, contextOf({}, "ctrl+o")).render(80)[0]?.includes("<accent>get</>"),
		);
	});
});
