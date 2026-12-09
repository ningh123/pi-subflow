/**
 * Pins every mockup of `__tests__/fixtures/display-mockups.md` to the component that draws it.
 *
 * Every fenced block of the fixture carries a label on the line before it, `<!-- render: name -->`.
 * Here a scene of that name is rendered through the real components, with the dark theme of pi and
 * the keybindings of pi as a user without a keybindings file has them, from the records of
 * `fixtures/display-fixture.ts`. The escape codes and the trailing padding go, and what is left must
 * equal the lines of the block, line for line: a component that draws something else fails, and so
 * does a mockup edited by hand. A mockup without a label fails, and so does a label without a
 * scene, so nothing skips the check.
 *
 * After a change to the components that is meant to reach the screen, write the blocks again from
 * the renders: `PI_SUBFLOW_DISPLAY_RENDERS=<file> node --test __tests__/display-doc.test.ts` puts the
 * lines of every scene into `<file>` as JSON and compares nothing. Read them into the fixture, and
 * read the fixture once more before you commit it: a render is right only where the rules say so.
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { CardData } from "../notify.ts";
import type { WorkflowToolDetails } from "../tools.ts";
import { CardView, cardLines, outputLines } from "../tui/cards.ts";
import { confirmDialogFactory, type KeySource, keyText, painterOf } from "../tui/confirm.ts";
import { paintSpans, type Span, spanText } from "../tui/format.ts";
import { graphLine, graphRows } from "../tui/graph.ts";
import { LivePanel } from "../tui/live-panel.ts";
import { type MonitorSource, monitorFactory } from "../tui/monitor.ts";
import { callRow, resultRows, type ToolName } from "../tui/tool-rows.ts";
import type { PhaseView } from "../tui/view.ts";
import type { RunRecord } from "../types.ts";
import {
	AGENT_LIST,
	activeRuns,
	CHECKOUT_ID,
	cards,
	checkoutDetail,
	checkoutRun,
	checkoutWaiting,
	LOOP_PHASES,
	longPhases,
	manyPhases,
	NOW,
	panelRunOf,
	plan,
	presetsRun,
	settledRuns,
	snapshotOf,
	summaryOf,
	TRANSCRIPT,
	toolRows,
} from "./fixtures/display-fixture.ts";

const DOCUMENT = new URL("./fixtures/display-mockups.md", import.meta.url);
/** A label, on the line before the fence of a mockup. */
const LABEL = /<!-- render: ([a-z0-9-]+) -->/;
/** The rows of the terminal a scene is drawn on unless the fixture says otherwise. */
const ROWS = 40;
/** The rows of the terminal the picker of the dialog is drawn on: the smallest one the dialog keeps its minimum height on. */
const PICKER_ROWS = 16;
/** The models the session offers in the mockup of the picker of the dialog. */
const PICKER_MODELS = ["anthropic/claude-sonnet-4-5", "openai/gpt-5", "acme/fast"];
/** The arguments of the call pi turns away in the mockup of its row: a task carries a field the tool does not take. */
const TURNED_AWAY = {
	action: "run",
	async: true,
	tasks: [{ label: "plan the demo mode", name: "demo-driver", system: "You wire the finished planner into the demo mode." }],
};
/** The columns the cards and the tool rows of the fixture are drawn for. */
const CARD_COLUMNS = 120;
/** The column of padding the host `Box` puts before every line of a tool row. */
const BOX_PADDING = 1;
/** The run list and every card fit on any terminal; the detail is shown on the smallest one that keeps its graph vertical. */
const DETAIL_ROWS = 30;
/** What the terminal sends for the key that confirms a selection. */
const ENTER = "\r";
/** What the terminal sends for the key that moves the marker down one row. */
const DOWN = "\x1b[B";
/** What the terminal sends for the key that moves the marker up one row. */
const UP = "\x1b[A";
/** What the terminal sends for the key that scrolls a page down. */
const PAGE_DOWN = "\x1b[6~";

/** The dark theme of pi, read from the package: the theme a factory is really handed. */
function piDarkTheme(): Theme {
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const json = JSON.parse(readFileSync(join(dirname(entry), "modes/interactive/theme/dark.json"), "utf8")) as {
		vars: Record<string, string>;
		colors: Record<string, string>;
	};
	const colors = Object.fromEntries(Object.entries(json.colors).map(([token, value]) => [token, json.vars[value] ?? value]));
	// The colors of the file hold the foreground and the background tokens alike; the theme sorts them by slot.
	const typed = colors as ConstructorParameters<typeof Theme>[0];
	return new Theme(typed, colors as ConstructorParameters<typeof Theme>[1], "truecolor", { name: "dark" });
}

/**
 * The keybindings of pi as a user without a keybindings file has them: the keys the hints of the
 * dialog and of the monitor name. The package hands out the manager as a type only, so its module
 * is loaded from where the package keeps it.
 */
async function piKeys(): Promise<KeySource> {
	const entry = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
	const keybindings = (await import(pathToFileURL(join(entry, "core/keybindings.js")).href)) as {
		KeybindingsManager: new () => KeySource;
	};
	return new keybindings.KeybindingsManager();
}

const theme = piDarkTheme();
const painter = painterOf(theme);
const keys = await piKeys();
/** The hint that ends a collapsed card and a collapsed tool row, named as pi names the key. */
const EXPAND = `${stripTerminalSequences(keyText(keys, "app.tools.expand")).trim()} to expand`;

/** Lines of spans painted with the theme. */
const painted = (lines: readonly (readonly Span[])[]): string[] => lines.map((line) => paintSpans(line, painter));

/** Painted lines as the fixture shows them: no escape code, no trailing padding. */
function shown(paintedLines: readonly string[]): string[] {
	return paintedLines.map((line) => stripTerminalSequences(line).replace(/\s+$/, ""));
}

/** The live panel of records on a terminal of `rows` rows, folded or expanded. */
function panel(records: readonly RunRecord[], width: number, rows = ROWS, expanded = false): string[] {
	const panel = new LivePanel(painter, {
		runs: () => records.map(panelRunOf),
		now: () => NOW,
		rows: () => rows,
		expanded: () => expanded,
	});
	return shown(panel.render(width));
}

/** The confirmation dialog of the plan of the fixture, just opened. */
function dialog(width: number): string[] {
	const dialog = confirmDialogFactory({ plan: plan(), highlight: (code) => code.split("\n") })(
		{ terminal: { rows: ROWS }, requestRender() {} },
		theme,
		keys,
		() => {},
	);
	return shown(dialog.render(width));
}

/**
 * The dialog with its picker of models open: one press up onto the row of the model, and confirm. On a terminal of 16
 * rows the dialog is 14 rows, and the window of the picker takes its nine lines whole, with none of the padding a taller
 * terminal leaves under them.
 */
function dialogModels(): string[] {
	const dialog = confirmDialogFactory({
		plan: plan(),
		highlight: (code) => code.split("\n"),
		models: PICKER_MODELS,
	})({ terminal: { rows: PICKER_ROWS }, requestRender() {} }, theme, keys, () => {});
	dialog.render(120);
	dialog.handleInput(UP);
	dialog.handleInput(ENTER);
	return shown(dialog.render(120));
}

const RECORDS = [...activeRuns(), ...settledRuns()];
const SNAPSHOTS = new Map(RECORDS.map((record) => [record.id, snapshotOf(record)]));
// The detail of the fixture is the run of the fixture with its inbox open.
SNAPSHOTS.set(CHECKOUT_ID, snapshotOf(checkoutDetail()));

/** The monitor on the runs of the fixture; only the transcript and the time are asked for anything else. */
const SOURCE: MonitorSource = {
	runs: () => RECORDS.map(summaryOf),
	snapshot: (runId) => SNAPSHOTS.get(runId),
	transcript: (_runId, _agent, lines) => TRANSCRIPT.slice(-lines),
	stop() {},
	pause() {},
	resume() {},
	panelEnabled: () => true,
	setPanel() {},
	now: () => NOW,
	revision: () => 1,
	subscribe: () => () => {},
};

/**
 * The monitor on the runs of a source, after the keys were pressed one after the other, each on
 * the frame the one before drew.
 */
function monitorOn(source: MonitorSource) {
	return (...press: readonly string[]): string[] => {
		const view = monitorFactory(source)({ terminal: { rows: DETAIL_ROWS }, requestRender() {} }, theme, keys, () => {});
		view.render(120);
		for (const key of press) {
			view.handleInput(key);
			view.render(120);
		}
		const lines = shown(view.render(120));
		view.dispose();
		return lines;
	};
}

const monitor = monitorOn(SOURCE);

// The run that reported an item for every kind of preset is opened on its own, so that the list of the fixture stays as it is.
const PRESETS = presetsRun();
const PRESET_SNAPSHOT = snapshotOf(PRESETS);
const presets = monitorOn({ ...SOURCE, runs: () => [summaryOf(PRESETS)], snapshot: () => PRESET_SNAPSHOT });

/**
 * What a section of the detail fills, in a frame of the monitor: from the line that names the
 * section to the last line before the blank one, the hints, and the rule. The blank lines a short
 * section pads its window with are left out.
 */
function sectionOf(frame: readonly string[], naming: RegExp, withTitle: boolean): string[] {
	const start = frame.findIndex((line) => naming.test(line));
	assert.notEqual(start, -1, `no line of the frame reads ${naming}`);
	const window = frame.slice(start + (withTitle ? 0 : 1), frame.length - 3);
	while (window.at(-1) === "") {
		window.pop();
	}
	return window;
}

/** A card of the transcript, collapsed or expanded, as pi shows it at 120 columns. */
function card(data: CardData, expanded: boolean): string[] {
	const view = new CardView((width) => cardLines(data, { width, expanded, expandHint: EXPAND, now: NOW }), painter);
	return shown(view.render(CARD_COLUMNS));
}

/** What a command printed, as pi shows it at 120 columns: the lines as the command wrote them. */
function output(lines: readonly string[]): string[] {
	const view = new CardView(() => outputLines(lines), painter);
	return shown(view.render(CARD_COLUMNS));
}

/**
 * A tool row as the host `Box` shows it at 120 columns: the line of the call, then the line or lines
 * of the result, each behind the column of padding the `Box` puts around a row.
 */
function toolRow(index: number, expanded = false): string[] {
	const { tool, args, details } = toolRows()[index] ?? {};
	assert.ok(tool !== undefined && args !== undefined && details !== undefined, `no tool row ${index}`);
	return rowOfCall(tool, args, details, undefined, expanded);
}

/**
 * The row of a call pi turned away, collapsed or expanded: pi validated the arguments against the schema of the tool and
 * refused the call, so no `details` came of it, and the row says what pi said in its text.
 */
function turnedAwayRow(expanded: boolean): string[] {
	const text = 'Validation failed for tool "workflow_delegate":\n  - tasks.0.system: unknown field';
	return rowOfCall("workflow_delegate", TURNED_AWAY, {} as WorkflowToolDetails, text, expanded);
}

/** A tool row as the host `Box` shows it: the line of the call, then the lines of the result, each behind the padding of the `Box`. */
function rowOfCall(
	tool: ToolName,
	args: object,
	details: WorkflowToolDetails,
	text: string | undefined,
	expanded: boolean,
): string[] {
	const inner = CARD_COLUMNS - BOX_PADDING;
	const lines = [
		...painted([callRow(tool, args, inner)]),
		...painted(
			resultRows(tool, details, { width: inner, expanded, args, expandHint: EXPAND, ...(text === undefined ? {} : { text }) }),
		),
	];
	return lines.map((line) => ` ${stripTerminalSequences(line).replace(/\s+$/, "")}`);
}

/** A graph on one line, as the sample lines of the fixture are written: the width, then the line. */
const graphSample = (phases: readonly PhaseView[], width: number): string =>
	`${String(width).padStart(3)}: ${spanText(graphLine(phases, width))}`;

/** A scene the fixture shows: its lines, and the width every one of them must fit. */
interface Scene {
	width: number;
	lines: readonly string[];
}

const scenes = new Map<string, Scene>();
const scene = (label: string, width: number, lines: readonly string[]): void => {
	scenes.set(label, { width, lines });
};
/** Several renders as one block, a blank line between them. */
const stacked = (...parts: readonly (readonly string[])[]): string[] => parts.flatMap((part) => [...part, ""]).slice(0, -1);

scene("dialog-120", 120, dialog(120));
scene("dialog-models-120", 120, dialogModels());
for (const width of [120, 80, 60]) {
	scene(`one-run-${width}`, width, panel([checkoutRun()], width));
}
scene("one-run-expanded", 120, panel([checkoutRun()], 120, ROWS, true));
scene("three-runs-120", 120, panel(activeRuns(), 120));
scene(
	"one-run-waiting",
	120,
	(["provider", "answer", "hole"] as const).map((kind) => panel([checkoutWaiting(kind)], 120)[0] ?? ""),
);

scene("monitor-list-120", 120, monitor());
const detail = monitor(ENTER);
scene("monitor-detail-steps-120", 120, detail);
// The marker on the last of the steps: the window ends with the table, and the line of the worktrees follows it.
const TO_LAST_STEP = Array<string>((SNAPSHOTS.get(CHECKOUT_ID)?.steps.length ?? 1) - 1).fill(DOWN);
scene("monitor-detail-worktrees-120", 120, sectionOf(monitor(ENTER, ...TO_LAST_STEP), /^ 1 steps \(/, false));
scene(
	"monitor-sections-120",
	120,
	stacked(
		sectionOf(monitor(ENTER, "3"), /^ 1 steps \(/, false),
		sectionOf(monitor(ENTER, "4"), /^ 1 steps \(/, false),
		sectionOf(monitor(ENTER, "5"), /^ 1 steps \(/, false),
		sectionOf(monitor(ENTER, "t"), /^ transcript · /, true),
	),
);
// The items of every preset, from the top of the section to its end: the tiles whole, then the chart whole a page down and a line up, then the table and the board at the end.
scene(
	"monitor-items-presets-120",
	120,
	stacked(
		sectionOf(presets(ENTER, "3"), /^ 1 steps \(/, true),
		sectionOf(presets(ENTER, "3", PAGE_DOWN, UP), /^ 1 steps \(/, false),
		sectionOf(presets(ENTER, "3", PAGE_DOWN, UP, PAGE_DOWN), /^ 1 steps \(/, false),
	),
);
scene("command-output", 120, output(AGENT_LIST));

const CARDS = cards();
scene("cards-workflow-start", 120, stacked(toolRow(0), toolRow(0, true)));
scene(
	"cards-settled",
	120,
	stacked(card(CARDS.completed, false), card(CARDS.completed, true), card(CARDS.errored, false), card(CARDS.stopped, false)),
);
scene("cards-question-hole", 120, stacked(card(CARDS.question, false), card(CARDS.hole, false)));
scene("cards-question-hole-expanded", 120, stacked(card(CARDS.question, true), card(CARDS.hole, true)));
scene("cards-started", 120, stacked(card(CARDS.started, false), card({ ...CARDS.started, delegation: true, phases: 3 }, false)));
scene("cards-control", 120, stacked(...[1, 2, 3, 4].map((index) => toolRow(index))));
scene("cards-turned-away", 120, stacked(turnedAwayRow(false), turnedAwayRow(true)));

/** The sample lines of the fixture: three graphs, each at the widths where its ladder changes. */
const GRAPH_SAMPLES: readonly (readonly [readonly PhaseView[], readonly number[]])[] = [
	[LOOP_PHASES, [118, 78, 58, 40, 24]],
	[longPhases(), [118, 78, 58]],
	[manyPhases(), [118, 58, 24]],
];
scene("graph-line", 118, stacked(...GRAPH_SAMPLES.map(([phases, widths]) => widths.map((width) => graphSample(phases, width)))));
scene("graph-rows", 120, [...shown(painted(graphRows(LOOP_PHASES, 120)))]);

/** The fenced mockups of the fixture, with the label that stands before each. */
function mockups(text: string): { label: string | undefined; lines: string[] }[] {
	const lines = text.split("\n");
	const blocks: { label: string | undefined; lines: string[] }[] = [];
	for (let at = 0; at < lines.length; at++) {
		if (!lines[at]?.startsWith("```text")) {
			continue;
		}
		const end = lines.findIndex((line, index) => index > at && line.startsWith("```"));
		assert.notEqual(end, -1, `the mockup at line ${at + 1} is never closed`);
		let before = at - 1;
		while (before >= 0 && lines[before]?.trim() === "") {
			before--;
		}
		blocks.push({ label: LABEL.exec(lines[before] ?? "")?.[1], lines: lines.slice(at + 1, end) });
		at = end;
	}
	return blocks;
}

/** A duration as the old mockups had it before `formatDuration`: `3m12s`, `1m04s`, `4.2s`. */
const OLD_DURATION = /\d[mh]\d|\d\.\ds/;
/** A duration as `formatDuration` shapes it, wherever it stands. */
const DURATION = /\b\d+(?:m \d\ds|h \d\dm|s)\b/g;

const RENDERS = process.env.PI_SUBFLOW_DISPLAY_RENDERS;

describe("the display mockups", { skip: RENDERS === undefined ? false : "writing the renders" }, () => {
	const blocks = mockups(readFileSync(DOCUMENT, "utf8"));

	it("are all labelled, and every label names one scene", () => {
		const labels = blocks.map((block) => block.label ?? "(no label)");
		assert.deepEqual([...labels].sort(), [...scenes.keys()].sort());
	});

	for (const [label, { width, lines }] of scenes) {
		it(`${label} is what the components draw`, () => {
			const block = blocks.find((entry) => entry.label === label);
			assert.ok(block !== undefined, "no mockup of the fixture carries this label");
			assert.deepEqual(block.lines, lines);
		});

		it(`${label} fits ${width} columns`, () => {
			for (const [index, line] of lines.entries()) {
				assert.ok(visibleWidth(line) <= width, `line ${index + 1} is ${visibleWidth(line)} wide: ${line}`);
				assert.equal(line, line.trimEnd(), `line ${index + 1} ends in padding`);
			}
		});
	}

	it("write every duration the way `tui/format.ts` says", () => {
		const durations: string[] = [];
		for (const block of blocks) {
			for (const line of block.lines) {
				assert.doesNotMatch(line, OLD_DURATION, line);
				durations.push(...(line.match(DURATION) ?? []));
			}
		}
		// The check saw something: the mockups are full of durations.
		assert.ok(durations.length > 20, `only ${durations.length} durations in the mockups`);
		assert.ok(durations.includes("3m 12s") && durations.includes("1m 04s"), durations.join(" "));
	});
});

if (RENDERS !== undefined) {
	it("writes the renders of every scene", () => {
		writeFileSync(RENDERS, `${JSON.stringify(Object.fromEntries(scenes), null, "\t")}\n`);
	});
}
