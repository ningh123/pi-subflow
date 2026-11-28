import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

import { CARD_ENTRY_TYPE, type CardData, OUTPUT_ENTRY_TYPE } from "../notify.ts";
import { type CardLine, type CardOptions, CardView, cardLines, outputLines, registerCardRenderers } from "../tui/cards.ts";
import type { Painter, Span } from "../tui/format.ts";

/** The name of the run of the display mockups, with wide characters. */
const NAME = "修复 checkout 失败的测试";

/** A name with an emoji and a sequence joined by zero-width characters. */
const EMOJI_NAME = "fix checkout 🧭 👨‍👩‍👧";

/** Where the draft of the run is kept. */
const DRAFT =
	"/Users/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/fix-checkout-7f3a.workflow.ts";

/** The moment the waiting time of a question is measured at: 48 seconds after it was asked. */
const NOW = Date.UTC(2026, 10, 24, 3, 0, 48);

/** How far a line under the first of a card starts. */
const UNDER = "   ";

/** The widths every card is drawn at. */
const WIDTHS = [120, 80, 60] as const;

/** What the host binds to expanding a card. */
const HINT = "ctrl+o to expand";

/** A painter that writes no escape code, so a card reads as the text it shows. */
const PLAIN: Painter = { fg: (_token, value) => value, bold: (value) => value };

/** A theme written by hand that writes real escape codes, one color per token, so a width can be measured with them in. */
const CODED = {
	fg: (token: string, value: string) =>
		`\x1b[38;5;${[...token].reduce((sum, sign) => sum + sign.charCodeAt(0), 0) % 200}m${value}\x1b[39m`,
	bold: (value: string) => `\x1b[1m${value}\x1b[22m`,
} as unknown as Theme;

const base = { runId: "wf-4c1a9b7e2d30", name: NAME, delegation: false };

const PHASE_NAMES = ["调研每个改动文件", "实现修复", "Check that the tests still pass", "修复剩余失败", "汇总并产出最终报告"];

/** The completed run of the mockups: three reports, two artifacts, a primary one, and a return value. */
const SETTLED: CardData = {
	...base,
	kind: "settled",
	status: "completed",
	elapsedMs: 242_000,
	asksDone: 14,
	asksTotal: 14,
	costUsd: 0.61,
	reported: 3,
	reports: [
		{ at: 1, phase: "src/checkout.ts:88", tag: "risk", item: "retryCount < 3 ignores config/retry.yaml" },
		{ at: 2, phase: "src/checkout.ts:12", tag: "change", item: "+12 lines" },
		{ at: 3, phase: "src/checkout.ts:52", tag: "risk", item: "retry path does not release the lock" },
	],
	artifactCount: 2,
	artifacts: [
		{ id: "a", kind: "markdown", title: "最终报告.md", primary: true },
		{ id: "b", kind: "metrics", title: "review-metrics", primary: false },
	],
	primaryArtifact: "最终报告.md",
	phases: PHASE_NAMES.map((phaseName, index) => ({
		index,
		name: phaseName,
		state: "done",
		successors: index === 3 ? [2, 4] : [],
	})),
	returnValue: { reviewed: 4, blockers: 0, report: "最终报告.md" },
};

/** A run that errored, as the mockup of the document shows it. */
const ERRORED: CardData = {
	...base,
	kind: "settled",
	status: "errored",
	elapsedMs: 180_000,
	asksDone: 11,
	asksTotal: 14,
	costUsd: 0.42,
	reported: 0,
	reports: [],
	artifactCount: 0,
	artifacts: [],
	phases: [],
	error: { name: "AgentFailed", message: "fixer: 200 tool calls without a final answer (ask #11)", location: "L18:C9" },
};

/** A run that stopped on its cost budget, as the mockup of the document shows it. */
const STOPPED: CardData = {
	...base,
	kind: "settled",
	status: "stopped",
	stopReason: "budget",
	elapsedMs: 581_000,
	asksDone: 6,
	asksTotal: 14,
	costUsd: 2,
	reported: 0,
	reports: [],
	artifactCount: 0,
	artifacts: [],
	phases: [],
	error: { name: "BudgetExceeded", message: "max cost $2.00 reached" },
};

/** A question of a subagent, as the mockup of the document shows it. */
const QUESTION: CardData = {
	...base,
	kind: "question",
	id: "q-8f2c1a",
	agent: "fixer",
	question: "Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
	evidence: "config/retry.yaml sets attempts: 5",
	askedAt: NOW - 48_000,
};

/** A hole that waits for its fill, as the mockup of the document shows it. */
const HOLE: CardData = {
	...base,
	kind: "hole",
	id: "hole-3d9a1b7c",
	holeName: "pickFixStrategy",
	type: "(fix: Fix, failures: TestFailure[]) => Promise<void>",
	prompt: "Decide which failing test to fix next and fix it.",
	line: 27,
	column: 3,
	bindings: [
		{ name: "fix", type: "Fix" },
		{ name: "failures", type: "TestFailure[]" },
	],
	scriptPath: DRAFT,
};

/** A run that started without a tool row. */
const STARTED: CardData = { ...base, kind: "started", phases: 5, asks: 14 };

/** Every card of the fixtures, and the same with a name that has an emoji, and as a delegation. */
const CARDS: readonly CardData[] = [
	SETTLED,
	ERRORED,
	STOPPED,
	QUESTION,
	HOLE,
	STARTED,
	...[SETTLED, ERRORED, STOPPED, QUESTION, HOLE, STARTED].map((card) => ({ ...card, name: EMOJI_NAME, delegation: true })),
];

/** The options of a card for a width. */
const options = (width: number, extra: Partial<CardOptions> = {}): CardOptions => ({
	width,
	expanded: false,
	expandHint: HINT,
	now: NOW,
	...extra,
});

/** What a card shows, as text, when it is drawn with a painter that writes no escape code. */
function drawn(data: CardData, width: number, extra: Partial<CardOptions> = {}, painter: Painter = PLAIN): string[] {
	return [...new CardView((columns) => cardLines(data, options(columns, extra)), painter).render(width)];
}

/** The lines of a card as its pure function makes them. */
function lines(data: CardData, width: number, extra: Partial<CardOptions> = {}): CardLine[] {
	return [...cardLines(data, options(width, extra))];
}

/** Every span of one line of a card, as `token:text`, with a star for a bold span. */
function marked(line: CardLine): string[] {
	return [...line.spans, ...(line.text === undefined ? [] : [line.text]), ...(line.tail ?? [])].map(
		(piece: Span) => `${piece.token}:${piece.text}${piece.bold ? "*" : ""}`,
	);
}

describe("settled card", () => {
	it("reads as the mockup of the document when it is collapsed, and names the key that expands it", () => {
		assert.deepEqual(drawn(SETTLED, 120), [
			` ✓ Workflow completed · ${NAME} · 4m 02s · 14 asks · $0.61`,
			`   3 reported · 2 artifacts · 最终报告.md (${HINT})`,
		]);
		// Without the hint of the key there is nothing to say, and the line stays as it is.
		assert.equal(drawn(SETTLED, 120, { expandHint: "" })[1], "   3 reported · 2 artifacts · 最终报告.md");
		assert.equal(drawn(SETTLED, 120, { expandHint: undefined })[1], "   3 reported · 2 artifacts · 最终报告.md");
	});

	it("adds the graph, the last reports, the artifacts, and what the run returned when it is expanded", () => {
		assert.deepEqual(drawn(SETTLED, 120, { expanded: true }), [
			` ✓ Workflow completed · ${NAME} · 4m 02s · 14 asks · $0.61`,
			"   3 reported · 2 artifacts · 最终报告.md",
			`   ${PHASE_NAMES.map((phaseName, index) => `✓ ${phaseName}${index === 3 ? " ↺" : ""}`).join(" → ")}`,
			"   last reports",
			"     [risk] src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml",
			"     [change] src/checkout.ts:12 +12 lines",
			"     [risk] src/checkout.ts:52 retry path does not release the lock",
			"   artifacts 最终报告.md (primary) (markdown) · review-metrics (metrics)",
			'   return {"reviewed":4,"blockers":0,"report":"最终报告.md"}',
		]);
	});

	it("draws a cut return value as the text it carries, not as JSON", () => {
		const text = `{"doc":"xxx… (cut after 2000 characters; workflow_run get returns all of it)`;
		const card = { ...SETTLED, returnValueText: text } as CardData;

		assert.equal(drawn(card, 120, { expanded: true }).at(-1), `   return ${text}`);
	});

	it("reads a report and the title of the primary artifact as one clean line, whatever escapes they carry", () => {
		// What a script reported, with the escapes and control characters of a hostile item in it.
		const hostile: CardData = {
			...SETTLED,
			reports: [{ at: 1, phase: "修复\x1b[31m剩余失败", tag: "risk", item: { msg: "boom\x1b[31mRED\rsecond\tline", n: 3 } }],
			primaryArtifact: "最终\x1b]0;t\x07报告.md",
		};
		const drawnLines = drawn(hostile, 120, { expanded: true });
		for (const line of drawnLines) {
			assert.ok(
				![...line].some((sign) => (sign.codePointAt(0) ?? 0) < 0x20 || sign.codePointAt(0) === 0x7f),
				JSON.stringify(line),
			);
		}
		assert.equal(drawnLines[1], "   3 reported · 2 artifacts · 最终报告.md");
		assert.equal(drawnLines[4], "     [risk] 修复剩余失败 msg: boomRED second line; n: 3");
	});

	it("marks a phase that leads back with ` ↺`, as the graph of the run does, and none where every phase leads on", () => {
		const graph = (phases: Extract<CardData, { kind: "settled" }>["phases"]): string =>
			drawn({ ...SETTLED, phases }, 120, { expanded: true })[2] ?? "";
		const linear = PHASE_NAMES.map((phaseName, index) => ({
			index,
			name: phaseName,
			state: "done" as const,
			successors: index === PHASE_NAMES.length - 1 ? [] : [index + 1],
		}));

		// The fourth phase of the fixture leads back to the third and on to the last.
		assert.equal(
			graph(SETTLED.phases),
			`   ${PHASE_NAMES.map((phaseName, index) => `✓ ${phaseName}${index === 3 ? " ↺" : ""}`).join(" → ")}`,
		);
		assert.equal(graph(linear), `   ${PHASE_NAMES.map((phaseName) => `✓ ${phaseName}`).join(" → ")}`);
		// A phase that leads back to itself is a loop too.
		assert.equal(graph([{ index: 0, name: "重试", state: "done", successors: [0] }]), "   ✓ 重试 ↺");
	});

	it("draws the glyph of the outcome, the name, and the facts in their tokens, and the tag of a report in accent", () => {
		assert.deepEqual(marked(lines(SETTLED, 120)[0] ?? { spans: [] }), [
			"text: ",
			"success:✓",
			"text: ",
			"text:Workflow completed",
			"dim: · ",
			`text:${NAME}`,
			"dim: · ",
			"muted:4m 02s",
			"dim: · ",
			"muted:14 asks",
			"dim: · ",
			"muted:$0.61",
		]);
		assert.deepEqual(marked(lines(ERRORED, 120)[0] ?? { spans: [] }), [
			"text: ",
			"error:✗",
			"text: ",
			"text:Workflow errored",
			"dim: · ",
			`text:${NAME}`,
			"dim: · ",
			"error:AgentFailed at L18:C9",
		]);
		assert.deepEqual(marked(lines(SETTLED, 120, { expanded: true })[4] ?? { spans: [] }), [
			"text:     ",
			"accent:[risk]",
			"text: ",
			"muted:src/checkout.ts:88 ",
			"text:retryCount < 3 ignores config/retry.yaml",
		]);
	});

	it("reads an errored run as the mockup does: what failed and where, then why", () => {
		assert.deepEqual(drawn(ERRORED, 120), [
			` ✗ Workflow errored · ${NAME} · AgentFailed at L18:C9`,
			"   fixer: 200 tool calls without a final answer (ask #11)",
		]);
		assert.equal(drawn(ERRORED, 120, { expanded: true }).length, 2);
		assert.deepEqual(drawn({ ...ERRORED, error: undefined }, 120), [` ✗ Workflow errored · ${NAME}`]);
		assert.deepEqual(drawn({ ...ERRORED, error: { name: "CompileError", message: "Cannot find name 'wrld'." } }, 120), [
			` ✗ Workflow errored · ${NAME} · CompileError`,
			"   Cannot find name 'wrld'.",
		]);
		// The name of the error is the script's own when the script threw it: cleaned like the rest of the card.
		assert.deepEqual(drawn({ ...ERRORED, error: { name: "\x1b]0;pwned\x07Kaboom", message: "thrown by the script" } }, 120), [
			` ✗ Workflow errored · ${NAME} · Kaboom`,
			"   thrown by the script",
		]);
	});

	it("reads a stopped run as the mockup does: why it stopped, how long, how far, then what ended it", () => {
		assert.deepEqual(drawn(STOPPED, 120), [
			` ! Workflow stopped · ${NAME} · budget · 9m 41s · asks 6/14`,
			"   max cost $2.00 reached",
		]);
		// A stop nobody asked for is a warning; one the user asked for is muted.
		assert.equal(marked(lines(STOPPED, 120)[0] ?? { spans: [] })[1], "warning:!");
		assert.equal(marked(lines({ ...STOPPED, stopReason: "user" }, 120)[0] ?? { spans: [] })[1], "muted:!");
		assert.deepEqual(drawn({ ...STOPPED, stopReason: "user", error: undefined }, 120), [
			` ! Workflow stopped · ${NAME} · user · 9m 41s · asks 6/14`,
		]);
		// Without a reason the name of the error says it, cleaned when the script threw that error.
		const thrown = { name: "\x1b[31mKaboom\x1b[0m", message: "max cost $2.00 reached" };
		assert.deepEqual(drawn({ ...STOPPED, stopReason: undefined, error: thrown }, 120), [
			` ! Workflow stopped · ${NAME} · Kaboom · 9m 41s · asks 6/14`,
			"   max cost $2.00 reached",
		]);
	});

	it("leaves out what a run does not have, and says one when there is one", () => {
		const bare: CardData = {
			...base,
			kind: "settled",
			status: "completed",
			elapsedMs: 5000,
			asksDone: 1,
			asksTotal: 1,
			costUsd: 0,
			reported: 0,
			reports: [],
			artifactCount: 0,
			artifacts: [],
			phases: [],
		};

		assert.deepEqual(drawn(bare, 120), [` ✓ Workflow completed · ${NAME} · 5s · 1 ask · $0.00`]);
		assert.deepEqual(
			drawn(
				{
					...bare,
					reported: 1,
					reports: [{ at: 1, phase: "2", item: { file: "a.ts", line: 3 } }],
					artifactCount: 1,
					artifacts: [{ id: "a", kind: "file", title: "out.log", primary: false }],
				},
				120,
				{ expanded: true },
			),
			[
				` ✓ Workflow completed · ${NAME} · 5s · 1 ask · $0.00`,
				"   1 reported · 1 artifact",
				"   last reports",
				"     2 file: a.ts; line: 3",
				"   artifacts out.log (file)",
			],
		);
	});
});

describe("delegation cards", () => {
	it("say Delegation in place of Workflow, and count tasks in place of phases", () => {
		assert.equal(drawn(STARTED, 120)[0], ` ◉ Workflow started · ${NAME} · 5 phases · 14 asks`);
		assert.equal(
			drawn({ ...STARTED, delegation: true, phases: 3 }, 120)[0],
			` ◉ Delegation started · ${NAME} · 3 tasks · 14 asks`,
		);
		assert.equal(drawn({ ...ERRORED, delegation: true }, 120)[0], ` ✗ Delegation errored · ${NAME} · AgentFailed at L18:C9`);
		assert.equal(
			drawn({ ...STOPPED, delegation: true }, 120)[0],
			` ! Delegation stopped · ${NAME} · budget · 9m 41s · asks 6/14`,
		);
		const expanded = drawn({ ...SETTLED, delegation: true, phases: SETTLED.kind === "settled" ? SETTLED.phases : [] }, 120, {
			expanded: true,
		});

		assert.equal(expanded[0], ` ✓ Delegation completed · ${NAME} · 4m 02s · 14 asks · $0.61`);
		assert.equal(expanded[2], "   5 tasks");
		assert.equal(expanded.includes(`   ${PHASE_NAMES.map((phaseName) => `✓ ${phaseName}`).join(" → ")}`), false);
	});
});

describe("question card", () => {
	it("reads as the mockup of the document, collapsed and expanded", () => {
		assert.deepEqual(drawn(QUESTION, 120), [
			` ? fixer asks · ${NAME}`,
			`   Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config? (${HINT})`,
		]);
		assert.deepEqual(drawn(QUESTION, 120, { expanded: true }), [
			` ? fixer asks · ${NAME}`,
			"   Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
			"   evidence config/retry.yaml sets attempts: 5",
			"   waiting 48s",
			'   → workflow_reply answer question_id="q-8f2c1a"',
		]);
		assert.deepEqual(marked(lines(QUESTION, 120)[0] ?? { spans: [] }), [
			"text: ",
			"warning:?",
			"text: ",
			"text:fixer asks",
			"dim: · ",
			`text:${NAME}`,
		]);
	});

	it("wraps a question that does not fit, keeps the continuation under the text, and ends the last line with the key", () => {
		assert.deepEqual(drawn(QUESTION, 60), [
			` ? fixer asks · ${NAME}`,
			"   Should the retry path keep the old 3-attempt limit, or",
			`   follow the new 5-attempt config? (${HINT})`,
		]);
	});

	it("keeps every character of a long question of wide characters that has no space to break at", () => {
		const question = "这个问题需要在没有空格的情况下正确的换行而不能丢掉任何一个字".repeat(3);
		const shown = drawn({ ...QUESTION, question, evidence: "", name: EMOJI_NAME }, 40, { expanded: true, now: undefined });
		const wrapped = shown.slice(1, -1);

		assert.ok(wrapped.length > 1, "the question ran on over several lines");
		assert.equal(wrapped.map((lineText) => lineText.slice(UNDER.length)).join(""), question);
		assert.ok(
			wrapped.every((lineText) => lineText.startsWith(UNDER)),
			"every line under the first starts under the text",
		);
	});

	it("leaves out what a question does not have, and the waiting time when the card is not told the time", () => {
		const bare: CardData = { ...QUESTION, evidence: "" };

		assert.deepEqual(drawn(bare, 120, { expanded: true }), [
			` ? fixer asks · ${NAME}`,
			"   Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?",
			"   waiting 48s",
			'   → workflow_reply answer question_id="q-8f2c1a"',
		]);
		assert.equal(drawn(bare, 120, { expanded: true, now: undefined }).includes("   waiting 48s"), false);
	});
});

describe("hole card", () => {
	it("reads as the mockup of the document, and adds its bindings and the draft with its line when it is expanded", () => {
		assert.deepEqual(drawn(HOLE, 120), [
			` + hole pickFixStrategy · ${NAME}`,
			"   (fix: Fix, failures: TestFailure[]) => Promise<void>",
			`   Decide which failing test to fix next and fix it. (${HINT})`,
		]);
		assert.deepEqual(drawn(HOLE, 120, { expanded: true }), [
			` + hole pickFixStrategy · ${NAME}`,
			"   (fix: Fix, failures: TestFailure[]) => Promise<void>",
			"   Decide which failing test to fix next and fix it.",
			"   bindings fix: Fix · failures: TestFailure[]",
			// The path is kept from its tail, so that the line of the hole stays in the card.
			`   script …${DRAFT.slice("/Users/ning".length)}:27`,
		]);
		assert.deepEqual(marked(lines(HOLE, 120)[0] ?? { spans: [] }), [
			"text: ",
			"warning:+",
			"text: ",
			"text:hole pickFixStrategy",
			"dim: · ",
			`text:${NAME}`,
		]);
	});
});

describe("every card at every width", () => {
	it("draws no line wider than 120, 80, or 60 columns, collapsed and expanded, with a name of wide characters and with one of an emoji", () => {
		for (const width of WIDTHS) {
			for (const card of CARDS) {
				for (const expanded of [false, true]) {
					const shown = drawn(card, width, { expanded });

					assert.ok(shown.length >= 1, `${card.kind} at ${width}`);
					for (const lineText of shown) {
						assert.ok(visibleWidth(lineText) <= width, `${card.kind} "${card.name}" at ${width}: ${visibleWidth(lineText)}`);
					}
				}
			}
		}
	});

	it("keeps the first line of a card to one line, cut at the width with the mark of what was cut", () => {
		const long = `fix ${"修复".repeat(40)} ${"🧭".repeat(12)} ${EMOJI_NAME}`;

		for (const card of CARDS) {
			for (const width of WIDTHS) {
				const first = drawn({ ...card, name: long }, width)[0] ?? "";

				assert.ok(visibleWidth(first) <= width, `${card.kind} at ${width}`);
				assert.equal(first.includes("\n"), false);
				if (width < 100) {
					assert.ok(first.endsWith("…"), `${card.kind} at ${width}: ${first}`);
				}
			}
		}
	});

	it("is no wider with the escape codes of a theme in it", () => {
		for (const width of WIDTHS) {
			for (const card of CARDS) {
				for (const expanded of [false, true]) {
					for (const lineText of drawn(card, width, { expanded }, CODED as unknown as Painter)) {
						assert.ok(visibleWidth(lineText) <= width, `${card.kind} at ${width}: ${visibleWidth(lineText)}`);
					}
				}
			}
		}
	});
});

describe("the lines a command printed", () => {
	it("are drawn as the command produced them: a failing line in error, a warning and a passed check by their glyph", () => {
		const output = [
			"✗ /agent failed: the store is gone",
			"! stopped (user) · run",
			"✓ pi child 1.6.0",
			"/agent list        every definition, and every file that cannot be used",
		];

		assert.deepEqual(drawnOutput(output, 120), output);
		assert.deepEqual(
			outputLines(output).map((line) => marked(line)),
			[
				["error:✗", "error: /agent failed: the store is gone"],
				["warning:!", "text: stopped (user) · run"],
				["success:✓", "text: pi child 1.6.0"],
				["text:/agent list        every definition, and every file that cannot be used"],
			],
		);
	});

	it("run on rather than being cut, so nothing a command says is lost, and are never wider than the width", () => {
		const guide =
			"Create one by hand: a Markdown file named <name>.md with YAML frontmatter (version, name, description; optionally whenToUse, tools, model, thinking, mcp, maxToolCalls) and the system prompt as its body.";
		const failing = `✗ ${"修复".repeat(40)}`;

		for (const width of WIDTHS) {
			const wrapped = drawnOutput([guide], width);

			assert.ok(wrapped.length > 1, `${width}: the line ran on`);
			assert.equal(wrapped.join(" "), guide);
			for (const lineText of wrapped) {
				assert.ok(visibleWidth(lineText) <= width, `${width}: ${visibleWidth(lineText)}`);
			}

			const cut = drawnOutput([failing], width);

			assert.ok(cut.length > 1, `${width}: the failing line ran on`);
			// The lines under the first start with the indent of the glyph, so the spaces are left out of the comparison.
			assert.equal(cut.join("").replaceAll(" ", ""), failing.replaceAll(" ", ""));
			assert.ok(
				cut.slice(1).every((lineText) => lineText.startsWith(" ")),
				"a line under the glyph starts under the text",
			);
			for (const lineText of cut) {
				assert.ok(visibleWidth(lineText) <= width, `${width}: ${visibleWidth(lineText)}`);
			}
		}
	});

	/** Draws what a command printed with a painter that writes no escape code. */
	function drawnOutput(output: readonly string[], width: number): string[] {
		return [...new CardView(() => outputLines(output), PLAIN).render(width)];
	}
});

describe("registerCardRenderers", () => {
	type Renderer = Parameters<ExtensionAPI["registerEntryRenderer"]>[1];
	const renderers = new Map<string, Renderer>();

	registerCardRenderers({
		registerEntryRenderer: (customType: string, renderer: Renderer) => void renderers.set(customType, renderer),
	} as unknown as ExtensionAPI);

	/** A theme written by hand that paints as a painter that writes no escape code does. */
	const PLAIN_THEME = PLAIN as unknown as Theme;

	/** What pi hands an entry renderer: the entry, whether it is expanded, the keys of the host, and the theme. */
	const render = (
		customType: string,
		data: unknown,
		expanded: boolean,
		key = "ctrl+o",
		theme: Theme = PLAIN_THEME,
	): string[] | undefined =>
		renderers
			.get(customType)?.(
				{ type: "custom", customType, data } as never,
				{
					expanded,
					keyText: (binding: string) => (binding === "app.tools.expand" ? `\x1b[2m${key}\x1b[22m` : ""),
					keyHint: () => "",
				} as never,
				theme,
			)
			?.render(60) as string[] | undefined;

	it("hands pi a renderer for the card entry and one for the output entry", () => {
		assert.deepEqual([...renderers.keys()], [CARD_ENTRY_TYPE, OUTPUT_ENTRY_TYPE]);
	});

	it("draws a card from its data, collapsed and expanded as pi says, and nothing from a card without data", () => {
		assert.deepEqual(render(CARD_ENTRY_TYPE, QUESTION, false), [
			` ? fixer asks · ${NAME}`,
			`   Should the retry path keep the old 3-attempt limit, or`,
			`   follow the new 5-attempt config? (${HINT})`,
		]);
		const expanded = render(CARD_ENTRY_TYPE, QUESTION, true) ?? [];

		// At 60 columns the question takes two lines, and the expanded card adds three lines after it.
		assert.equal(expanded[0], ` ? fixer asks · ${NAME}`);
		assert.equal(expanded.length, 6);
		assert.equal(expanded[3], "   evidence config/retry.yaml sets attempts: 5");
		assert.match(expanded[4] ?? "", /^ {3}waiting .+$/);
		assert.equal(expanded[5], '   → workflow_reply answer question_id="q-8f2c1a"');
		assert.equal(render(CARD_ENTRY_TYPE, QUESTION, false, "")?.at(-1), "   follow the new 5-attempt config?");
		assert.equal(render(CARD_ENTRY_TYPE, undefined, false), undefined);
		for (const lineText of expanded) {
			assert.ok(visibleWidth(lineText) <= 60);
		}
	});

	it("draws the lines a command printed from the data of the output entry", () => {
		const shown =
			render(
				OUTPUT_ENTRY_TYPE,
				{ lines: ["✗ sandbox: sandbox-exec is missing → Install the command line tools", "Workflow runs · this workspace"] },
				false,
				"ctrl+o",
				CODED,
			) ?? [];

		assert.equal(shown.length, 3);
		assert.ok(shown[0]?.includes("\x1b[38;5;"));
		assert.ok(shown.every((lineText) => visibleWidth(lineText) <= 60));
		assert.deepEqual(render(OUTPUT_ENTRY_TYPE, undefined, false), []);
	});
});
