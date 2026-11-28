/**
 * `/goal`: goal mode. The user states a goal and gets a run that has to deliver it: the script is
 * synthesized from the goal here, and the engine starts it like any other, with the plan the user
 * already approves for every run.
 *
 * `synthesizeGoalScript` writes that script as TypeScript, and `registerGoalCommand` registers the
 * command that starts it, as `/agent` does in its own module. The run plans the goal into tasks and
 * acceptance criteria, carries the tasks out, verifies every criterion against the real workspace,
 * and fixes and verifies again until the criteria pass or the rounds of `subflow.goalMaxRounds` run
 * out. Then it fails loudly, and only after the verdict report has been published, so it never
 * passes in silence; a fix round, or the re-check after one, that fails itself ends the run the
 * same way, on the verdict already in hand. Every text that comes in with the command enters the
 * script as a JSON string literal, so whatever a goal says is carried as data.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { type CommandOutput, commandOutputFor } from "./notify.ts";
import { sha256Hex } from "./runtime/keys.ts";
import { DEFAULT_SETTINGS, MAX_GOAL_ROUNDS, parseSettings, type WorkflowSettings } from "./settings.ts";
import type { Engine } from "./tools.ts";

/**
 * The most rounds of checks a goal run may go through, the first one included. The one copy lives
 * in the settings, which clamp `subflow.goalMaxRounds` to it; it is re-exported here so the bounds
 * of a goal run are read from one module.
 */
export { MAX_GOAL_ROUNDS };

/** The most characters a goal may run to: generous for a paragraph of intent, small enough to read in the plan approval. */
export const MAX_GOAL_CHARS = 4_000;

/** How many tasks the planner is told to write, and the most a run carries out. */
export const MAX_PLAN_TASKS = 6;

/** How many criteria the planner is told to write, and the most a run judges. */
export const MAX_PLAN_CRITERIA = 8;

/** How many characters of the goal the report carries; a markdown artifact caps at 256 KiB, and the goal must not spend them. */
const GOAL_LINE_CHARS = 2_000;

/** The system prompt of the planner, which turns the goal into tasks and criteria. */
const PLANNER_PERSONA = `You turn a goal into a plan. Write at most ${MAX_PLAN_TASKS} concrete tasks and at most ${MAX_PLAN_CRITERIA} acceptance criteria. Every criterion must be objectively checkable from this workspace without asking anyone: name the files, the commands, or the output that decides it.`;

/** The system prompt of the worker, which carries the tasks out. */
const WORKER_PERSONA =
	"You carry out the given task in this workspace. Change only what the task needs, and do not run git commit. Report what you did and what it produced.";

/** The system prompt of the verifier, which judges the criteria. */
const VERIFIER_PERSONA =
	"You check every criterion against the actual state of this workspace. Run the checks you need. Return pass true only when every criterion has evidence you saw yourself.";

/** How many first lines of one answer the next task is handed. */
const HANDOVER_LINES = 5;

/** How many characters of one cell of the verdict table are kept. */
const CELL_CHARS = 200;

/**
 * Writes the script of a goal run.
 *
 * Three phases stand in it, and a fourth inside its loop: `Plan the work` asks a planner for the
 * tasks and the acceptance criteria, keeps the first {@linkcode MAX_PLAN_TASKS} tasks and
 * {@linkcode MAX_PLAN_CRITERIA} criteria when the planner overshoots, and reports what it cut;
 * `Carry out the tasks` asks a worker for each task in order, handing it what the tasks before it
 * produced, and `Verify the criteria` asks a verifier to judge every criterion against the
 * workspace. While criteria of the plan fail and rounds are left, `Fix what failed` hands the
 * failed criteria to the worker and the verifier judges again; a fix round, or the re-check after
 * one, that fails itself ends the run through the deliver phase, with the verdict already in hand.
 * After the loop the script reports the verdicts, publishes the verdict table as the primary
 * markdown artifact of the run, and then returns `{ delivered: true, rounds, criteria }` or throws
 * `AcceptanceFailed`, naming each unmet criterion. Nothing passes in silence: the report is
 * published before the throw. What the run delivers is decided by the results, not by the verdict's
 * word alone: a verdict that contradicts its own results does not deliver, and criteria the
 * verifier judged beyond the plan are informational only.
 *
 * The functions of the script are ordinary TypeScript, so the user who amends the run can read and
 * change them. `maxRounds` is written into the text as the literal bound of the loop; a bound of 1
 * writes no loop and no fix phase at all.
 *
 * Pure and synchronous: the engine compiles the text later.
 *
 * @throws When the goal is empty or whitespace, or when `maxRounds` is outside 1 to
 *   {@linkcode MAX_GOAL_ROUNDS}.
 */
export function synthesizeGoalScript(goal: string, maxRounds: number): string {
	if (goal.trim() === "") throw new Error("A goal run needs a goal: the text after /goal was empty.");
	if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_GOAL_ROUNDS) {
		throw new Error(`maxRounds must be a whole number from 1 to ${MAX_GOAL_ROUNDS}, not ${maxRounds}.`);
	}
	const lines = [
		HEADER_COMMENT,
		"",
		...types(),
		"",
		...outcomeFunctions(),
		"",
		...tableFunctions(),
		"",
		`const goal = ${stringLiteral(goal)};`,
		"",
		...planPhase(),
		"",
		...executePhase(),
		"",
		...verifyPhase(maxRounds),
		"",
		...deliverPhase(maxRounds),
	];
	return `${lines.join("\n")}\n`;
}

/** The one comment the script starts with. */
const HEADER_COMMENT =
	"// A goal run synthesized by /goal: plan, execute, verify, fix until the criteria pass or the rounds run out.";

/** The interfaces the typed answers of the script are written from. */
function types(): string[] {
	return [
		"/** One task the goal was planned into. */",
		"interface PlanTask {",
		"\t/** What the task does, in one line. */",
		"\ttitle: string;",
		"\t/** How to do it: the files, the commands, and what the task must leave behind. */",
		"\tdetail: string;",
		"}",
		"",
		"/** One acceptance criterion the delivered work is judged by. */",
		"interface Criterion {",
		"\t/** The criterion, in one line, named as the verdict names it. */",
		"\tname: string;",
		"\t/** How to check it in this workspace alone, without asking anyone. */",
		"\tcheck: string;",
		"}",
		"",
		"/** What the planner returns. */",
		"interface Plan {",
		"\t/** The tasks, in the order they are carried out. */",
		"\ttasks: PlanTask[];",
		"\t/** The criteria every one of which must hold when the run ends. */",
		"\tcriteria: Criterion[];",
		"}",
		"",
		"/** What the verifier found about one criterion. */",
		"interface CriterionVerdict {",
		"\t/** The name of the criterion, as the plan gave it. */",
		"\tname: string;",
		"\t/** Whether the workspace satisfies it. */",
		"\tpass: boolean;",
		"\t/** What was seen that decides it: paths, command output, quoted lines. */",
		"\tevidence: string;",
		"}",
		"",
		"/** What the verifier returns. */",
		"interface Verdict {",
		"\t/** Whether every criterion passed. */",
		"\tpass: boolean;",
		"\t/** One verdict per criterion, in the order of the plan. */",
		"\tresults: CriterionVerdict[];",
		"}",
	];
}

/**
 * The functions a goal run stands in its script. They are the functions of a delegation, shortened
 * for a run whose steps go one after another: `attempt` turns the failure of a step into a value,
 * `failure` renders an error for the model, and `fail` ends a run that cannot go on.
 */
function outcomeFunctions(): string[] {
	return [
		"/** What became of one step: its answer, or the error it failed with. */",
		"type Attempt<T> = { ok: true; answer: T } | { ok: false; error: unknown };",
		"",
		"/** Runs one step so that failing is a value and not an exception: the script then reports and ends loudly. */",
		"async function attempt<T>(task: () => PromiseLike<T>): Promise<Attempt<T>> {",
		"\ttry {",
		"\t\treturn { ok: true, answer: await task() };",
		"\t} catch (error) {",
		"\t\treturn { ok: false, error };",
		"\t}",
		"}",
		"",
		"/** An error as the model reads it: the code or the name it was given, when it has one, then its message. */",
		"function failure(error: unknown): string {",
		"\tconst { code, name, message } = error as { code?: unknown; name?: unknown; message?: unknown };",
		'\tconst named = [code, name].find((part) => typeof part === "string" && part !== "");',
		`\treturn (typeof named === "string" ? \`\${named}: \` : "") + (typeof message === "string" ? message : String(error));`,
		"}",
		"",
		"/** Ends a goal run that cannot go on. What happened is reported first: an errored run keeps no return value. */",
		"function fail(reason: string): never {",
		"\treport({ failed: reason });",
		"\tconst error = new Error(reason);",
		'\terror.name = "GoalFailed";',
		"\tthrow error;",
		"}",
	];
}

/** The functions the verdict table of the script stands: the cells, and the slice of the goal. */
function tableFunctions(): string[] {
	return [
		"/** One cell of the verdict table: pipes and line breaks flattened, cut when it is long. */",
		"function cell(text: string): string {",
		`\tconst flat = text.split("|").join("\\\\|").split("\\n").join(" ");`,
		`\treturn flat.length > ${CELL_CHARS} ? \`\${flat.slice(0, ${CELL_CHARS})}…\` : flat;`,
		"}",
		"",
		"/** The goal as the report carries it: its first slice, cut when the goal is long. */",
		"function goalSlice(text: string): string {",
		`\treturn text.length > ${GOAL_LINE_CHARS} ? \`\${text.slice(0, ${GOAL_LINE_CHARS})}…\` : text;`,
		"}",
	];
}

/** The plan phase: a planner turns the goal into tasks and acceptance criteria, and both are guarded. */
function planPhase(): string[] {
	return [
		'phase("Plan the work");',
		`const planner = agent("planner", { system: ${stringLiteral(PLANNER_PERSONA)} });`,
		"const planned = await attempt(() => planner.ask<Plan>(planAsk()));",
		`if (!planned.ok) fail(\`The planner failed with \${failure(planned.error)}; nothing has run yet.\`);`,
		"const plan = planned.answer;",
		"if (plan.tasks.length === 0 || plan.criteria.length === 0) {",
		'\tfail("The plan came back without tasks or without acceptance criteria; a goal run needs both.");',
		"}",
		"",
		"// The planner was told the bounds it may overshoot: the run keeps the first of each, and the trail shows what was cut.",
		`if (plan.tasks.length > ${MAX_PLAN_TASKS}) {`,
		`\treport({ droppedTasks: plan.tasks.slice(${MAX_PLAN_TASKS}).map((task) => task.title) });`,
		`\tplan.tasks = plan.tasks.slice(0, ${MAX_PLAN_TASKS});`,
		"}",
		`if (plan.criteria.length > ${MAX_PLAN_CRITERIA}) {`,
		`\treport({ droppedCriteria: plan.criteria.slice(${MAX_PLAN_CRITERIA}).map((criterion) => criterion.name) });`,
		`\tplan.criteria = plan.criteria.slice(0, ${MAX_PLAN_CRITERIA});`,
		"}",
		"",
		"/** The instructions of the planner: the goal as JSON, then what a plan of this run has to hold. */",
		"function planAsk(): string {",
		"\treturn (",
		'\t\t"The goal of this run:\\n" +',
		"\t\tJSON.stringify(goal) +",
		`\t\t"\\n\\nBreak the goal into at most ${MAX_PLAN_TASKS} tasks, and give at most ${MAX_PLAN_CRITERIA} criteria that say what must hold in this workspace " +`,
		'\t\t"when the work is done. The tasks may depend on one another; the criteria are how the run is judged."',
		"\t);",
		"}",
	];
}

/** The execute phase: one worker carries the tasks out in order, each handed what came before it. */
function executePhase(): string[] {
	return [
		'phase("Carry out the tasks");',
		`const worker = agent("worker", { system: ${stringLiteral(WORKER_PERSONA)} });`,
		'let handover = "";',
		"for (const [index, task] of plan.tasks.entries()) {",
		"\tconst number = index + 1;",
		"\tconst done = await attempt(() => worker.ask<string>(taskAsk(task, handover)));",
		`\tif (!done.ok) fail(\`Task \${number} of \${plan.tasks.length}, "\${task.title}", failed with \${failure(done.error)}.\`);`,
		`\thandover = \`\\n\\nThe tasks before this one produced:\\n\${done.answer.split("\\n", ${HANDOVER_LINES}).join("\\n")}\`;`,
		"}",
		"",
		"/** The instructions of one task: what it is and how to do it, then what the tasks before it produced. */",
		"function taskAsk(task: PlanTask, handover: string): string {",
		`\treturn \`\${task.title}\\n\\n\${task.detail}\${handover}\`;`,
		"}",
	];
}

/**
 * The verify phase, with the fix loop of the rounds left in it. `verifyOnce` holds the one ask site
 * of the verifier, so the first check and every re-check after a fix reuse it. The bound of the
 * loop is `maxRounds` itself, written as the literal the run was started with; with a bound of 1
 * the loop and its fix phase are left out, and the one check that fails ends the run at once, for
 * no verdict exists yet to end on. The fix ask and the re-check after it are steps like any other:
 * when either fails, the loop keeps the verdict it already has and breaks to the deliver phase,
 * which reports the verdict, publishes the goal report, and ends the run with the failure named —
 * the verdict trail is never thrown away with the run. The loop runs only while criteria of the
 * plan still fail: a verdict that says fail against results that all pass has nothing to fix, and
 * the deliver phase calls it inconsistent.
 */
function verifyPhase(maxRounds: number): string[] {
	const lines = [
		'phase("Verify the criteria");',
		`const verifier = agent("verifier", { system: ${stringLiteral(VERIFIER_PERSONA)} });`,
		"",
		"// The names of the plan, which every verdict is held against: the plan decides what the run delivers.",
		"const planNames = plan.criteria.map((criterion) => criterion.name);",
		"",
		"/** The instructions of the verifier: what a verdict has to say, then the criteria as JSON. */",
		"function verifyAsk(): string {",
		"\treturn (",
		'\t\t"Check every criterion against the workspace as it is now. Return one verdict per criterion, in the order of " +',
		'\t\t"the plan, with the evidence you saw.\\nThe criteria:\\n" +',
		"\t\tJSON.stringify(plan.criteria, null, 2)",
		"\t);",
		"}",
	];
	if (maxRounds > 1) {
		lines.push(
			"",
			"/**",
			" * The verdict of the check at `at`, counting from 1: the fresh answer, or, when a re-check after a",
			" * fix failed, the verdict already in hand with `verifyFailed` named. The first check has no verdict",
			" * to fall back on, so its failure ends the run.",
			" */",
			"async function verifyOnce(at: number): Promise<Verdict> {",
			"\tconst checked = await attempt(() => verifier.ask<Verdict>(verifyAsk()));",
			"\tif (!checked.ok) {",
			`\t\tif (at === 1) fail(\`The verifier failed with \${failure(checked.error)}; the criteria are unjudged.\`);`,
			"\t\tverifyFailed = failure(checked.error);",
			"\t\treturn verdict;",
			"\t}",
			"\treturn checked.answer;",
			"}",
			"",
			"let verdict = await verifyOnce(1);",
			"let round = 1;",
			"",
			"/** What the fix round or its re-check failed with, when either did: the deliver phase ends the run on the verdict already in hand. */",
			"let fixFailed: string | undefined;",
			"let verifyFailed: string | undefined;",
			"",
			"/** The failed criteria of the plan, with the evidence against them: what a fix round is asked about, and what keeps the loop going. */",
			"function failedOf(): { name: string; check: string; evidence: string }[] {",
			"\treturn verdict.results",
			"\t\t.filter((result) => !result.pass && planNames.includes(result.name))",
			"\t\t.map((result) => ({",
			"\t\t\tname: result.name,",
			'\t\t\tcheck: plan.criteria.find((criterion) => criterion.name === result.name)?.check ?? "",',
			"\t\t\tevidence: result.evidence,",
			"\t\t}));",
			"}",
			"",
			"let failed = failedOf();",
			`while (!verdict.pass && failed.length > 0 && round < ${maxRounds}) {`,
			'\tphase("Fix what failed");',
			"\tconst fixed = await attempt(() => worker.ask(fixAsk(failed)));",
			"\tif (!fixed.ok) {",
			"\t\tfixFailed = failure(fixed.error);",
			"\t\tbreak;",
			"\t}",
			"\tconst next = await verifyOnce(round + 1);",
			"\tif (verifyFailed !== undefined) break;",
			"\tverdict = next;",
			"\tround += 1;",
			"\tfailed = failedOf();",
			"}",
			"",
			"/** The instructions of a fix: what a criterion asks, then the failed ones with the evidence against them. */",
			"function fixAsk(failed: { name: string; check: string; evidence: string }[]): string {",
			"\treturn (",
			'\t\t"These acceptance criteria failed their check. Fix the workspace so that they hold, and change nothing " +',
			'\t\t"you do not need to.\\nThe failed criteria:\\n" +',
			"\t\tJSON.stringify(failed, null, 2)",
			"\t);",
			"}",
		);
	} else {
		lines.push(
			"",
			"/** The one check of the run: a failure of it ends the run at once, for no verdict exists yet to end on. */",
			"async function verifyOnce(): Promise<Verdict> {",
			"\tconst checked = await attempt(() => verifier.ask<Verdict>(verifyAsk()));",
			`\tif (!checked.ok) fail(\`The verifier failed with \${failure(checked.error)}; the criteria are unjudged.\`);`,
			"\treturn checked.answer;",
			"}",
			"",
			"let verdict = await verifyOnce();",
			"let round = 1;",
		);
	}
	return lines;
}

/**
 * What follows the loop, in the stretch of the verify phase: the verdicts are reported one by one,
 * the goal line of the report carries a slice of the goal, and the truth of the run is derived from
 * the results — how many criteria of the plan are unmet, how many of the plan were never judged,
 * how many were judged beyond the plan — so a verdict that contradicts its own results does not
 * deliver, while results beyond the plan are informational only. The table is published as the
 * primary markdown artifact of the run, and only then does the script return what was delivered or
 * throw `AcceptanceFailed`: with the unmet criteria in its message, or with the failure of the fix
 * round or its re-check when that is what ended the run, and always saying how many rounds the run
 * took, which can be fewer than the bound it was started with. Nothing passes in silence: the
 * reports and the artifact come before the throw.
 */
function deliverPhase(maxRounds: number): string[] {
	const hasFix = maxRounds > 1;
	const lines = [
		"// What the run delivers is what the results say: the verdict's word alone decides nothing.",
		"for (const result of verdict.results) report(result);",
		"const unmet = verdict.results.filter((result) => !result.pass && planNames.includes(result.name));",
		"const unjudged = planNames.filter((name) => !verdict.results.some((result) => result.name === name));",
		"const extras = verdict.results.filter((result) => !planNames.includes(result.name));",
		"const extraFailing = extras.filter((result) => !result.pass);",
		"const covered = unjudged.length === 0;",
		"const delivered = verdict.pass && unmet.length === 0 && covered;",
		"const inconsistent = !delivered && verdict.pass !== (unmet.length === 0 && covered);",
		"const resultsSaid = unmet.length > 0",
		`\t? \`\${unmet.length} of \${planNames.length} criteria fail\``,
		"\t: unjudged.length > 0",
		`\t\t? \`\${unjudged.length} of \${planNames.length} criteria were never judged\``,
		"\t\t: extras.length > 0",
		`\t\t\t? \`every criterion of the plan passes, with \${extras.length} beyond it\${extraFailing.length > 0 ? \` (\${extraFailing.length} fail)\` : ""}\``,
		'\t\t\t: "every criterion passes";',
	];
	if (hasFix) {
		lines.push(
			"if (fixFailed !== undefined) report({ fixFailed });",
			"if (verifyFailed !== undefined) report({ verifyFailed });",
		);
	}
	lines.push(
		"if (unmet.length > 0) report({ unmet: unmet.map((result) => ({ name: result.name, evidence: result.evidence })) });",
		"const outcome = delivered",
		`\t? \`Delivered after \${round} round\${round === 1 ? "" : "s"} of checks, of at most ${maxRounds}.\``,
		...(hasFix
			? [
					"\t: fixFailed !== undefined",
					`\t\t? \`Not delivered: the fix round failed with \${fixFailed}.\``,
					"\t\t: verifyFailed !== undefined",
					`\t\t\t? \`Not delivered: the re-check failed with \${verifyFailed}.\``,
					"\t\t\t: inconsistent",
					`\t\t\t\t? \`Not delivered: the verdict was inconsistent \u2014 it said \${verdict.pass ? "pass" : "not pass"}, while the results say \${resultsSaid}.\``,
					"\t\t\t\t: unmet.length > 0",
					`\t\t\t\t\t? \`Not delivered: the criteria marked FAIL above still fail after \${round} round\${round === 1 ? "" : "s"}.\``,
					`\t\t\t\t\t: \`Not delivered: \${resultsSaid} after \${round} round\${round === 1 ? "" : "s"}.\`;`,
				]
			: [
					"\t: inconsistent",
					`\t\t? \`Not delivered: the verdict was inconsistent \u2014 it said \${verdict.pass ? "pass" : "not pass"}, while the results say \${resultsSaid}.\``,
					"\t\t: unmet.length > 0",
					`\t\t\t? \`Not delivered: the criteria marked FAIL above still fail after \${round} round\${round === 1 ? "" : "s"}.\``,
					`\t\t\t: \`Not delivered: \${resultsSaid} after \${round} round\${round === 1 ? "" : "s"}.\`;`,
				]),
		"const table = [",
		'\t"# Goal report",',
		'\t"",',
		`\t\`Goal: \${goalSlice(goal)}\`,`,
		'\t"",',
		"\toutcome,",
		'\t"",',
		'\t"| Criterion | Verdict | Evidence |",',
		'\t"| --- | --- | --- |",',
		`\t...verdict.results.map((result) => \`| \${cell(result.name)}\${planNames.includes(result.name) ? "" : " (extra)"} | \${result.pass ? "pass" : "FAIL"} | \${cell(result.evidence)} |\`),`,
		'\t"",',
		'].join("\\n");',
		"// The publish is a step like any other: it may fail, and the verdict is already on the record when it does.",
		'const published = await attempt(() => artifact.markdown("goal-report", table, {',
		'\ttitle: "Goal report",',
		"\tprimary: true,",
		'\tdescription: "Every acceptance criterion of the goal, with the evidence the verifier saw for each.",',
		"}));",
		`if (!published.ok) fail(\`The goal report could not be published: \${failure(published.error)}.\`);`,
		"if (!delivered) {",
		`\tconst listed = unmet.map((result) => \`"\${result.name}" (\${cell(result.evidence)})\`).join("; ");`,
		`\tconst unmetSuffix = unmet.length > 0 ? \`: \${listed}\` : "";`,
		"\tconst error = new Error(",
		...(hasFix
			? [
					"\t\tfixFailed !== undefined",
					`\t\t\t? \`The fix round failed with \${fixFailed}; \${unmet.length} of \${planNames.length} criteria are unmet after \${round} round\${round === 1 ? "" : "s"}: \${listed}.\``,
					"\t\t\t: verifyFailed !== undefined",
					`\t\t\t\t? \`The re-check failed with \${verifyFailed}; \${unmet.length} of \${planNames.length} criteria are unmet after \${round} round\${round === 1 ? "" : "s"}\${unmetSuffix}.\``,
					"\t\t\t: inconsistent",
					`\t\t\t\t? \`Not delivered: the verdict was inconsistent \u2014 it said \${verdict.pass ? "pass" : "not pass"}, while the results say \${resultsSaid} after \${round} round\${round === 1 ? "" : "s"}\${unmetSuffix}.\``,
					"\t\t\t\t: unmet.length > 0",
					`\t\t\t\t\t? \`\${unmet.length} of \${planNames.length} criteria are unmet after \${round} round\${round === 1 ? "" : "s"}: \${listed}.\``,
					`\t\t\t\t\t: \`Not delivered: \${resultsSaid} after \${round} round\${round === 1 ? "" : "s"}.\``,
				]
			: [
					"\t\tinconsistent",
					`\t\t\t? \`Not delivered: the verdict was inconsistent \u2014 it said \${verdict.pass ? "pass" : "not pass"}, while the results say \${resultsSaid} after \${round} round\${round === 1 ? "" : "s"}\${unmetSuffix}.\``,
					"\t\t\t: unmet.length > 0",
					`\t\t\t\t? \`\${unmet.length} of \${planNames.length} criteria are unmet after \${round} round\${round === 1 ? "" : "s"}: \${listed}.\``,
					`\t\t\t\t: \`Not delivered: \${resultsSaid} after \${round} round\${round === 1 ? "" : "s"}.\``,
				]),
		"\t);",
		'\terror.name = "AcceptanceFailed";',
		"\tthrow error;",
		"}",
		"return { delivered: true, rounds: round, criteria: verdict.results };",
	);
	return lines;
}

/**
 * A text as the source text of a string literal: what JSON writes it as, with the two line
 * separators of Unicode escaped as well, so nothing in it can end the literal.
 */
function stringLiteral(text: string): string {
	return JSON.stringify(text).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

// ---------- `/goal`: the command that starts a goal run ----------

/** The mode a session runs in: the terminal UI, or one that has no screen for a component. */
type Mode = ExtensionCommandContext["mode"];

/**
 * Registers `/goal`, which starts a goal run: the script is synthesized from the goal, and the
 * engine starts it with the plan shown for approval before anything runs. The lines are printed
 * through `output`, as the other commands print; whatever is thrown is printed as a failing line
 * instead of reaching pi.
 */
export function registerGoalCommand(pi: ExtensionAPI, engine: Engine, output: CommandOutput = commandOutputFor): void {
	pi.registerCommand("goal", {
		description: "Goal mode: /goal <goal text> starts a run that plans the goal, carries it out, and verifies it",
		handler: async (args, ctx) => {
			try {
				const lines = await goalLines(pi, engine, args, ctx.mode);
				if (lines !== undefined) output(pi, lines, ctx.mode);
			} catch (error) {
				output(pi, [`✗ /goal failed: ${messageOf(error)}`], ctx.mode);
			}
		},
	});
}

/** The lines one invocation of `/goal` prints, or `undefined` when it has nothing to say. */
async function goalLines(pi: ExtensionAPI, engine: Engine, args: string, mode: Mode): Promise<string[]> {
	const goal = args.trim();
	if (goal === "" || goal === "help") return usageLines();
	if (goal.length > MAX_GOAL_CHARS) {
		return [
			`✗ The goal is ${goal.length} characters, over the cap of ${MAX_GOAL_CHARS}: state the goal in at most ${MAX_GOAL_CHARS} characters.`,
		];
	}
	if (mode === "print" || mode === "json") {
		return ["✗ /goal needs an interactive session: open pi in the terminal, or ask for the work in a normal message."];
	}
	const script = synthesizeGoalScript(goal, settingsOf(pi).goalMaxRounds);
	const name = `goal-${sha256Hex(goal).slice(0, 8)}`;
	const answer = await engine.createWorkflow({ name, origin: { kind: "script", text: script } });
	if (!answer.ok) return [`✗ ${answer.code}: ${answer.message}`];
	const started = answer.data;
	// Whatever came in is the goal, flags and all — the run is flag-free, so the user sees what it captured.
	const lines = goal.split("\n");
	const echoed = lines.length > 1 ? `${lines[0]} (+${lines.length - 1} more lines)` : goal;
	return [`✓ Run ${started.runId} is ${started.status}.`, `Goal: ${echoed}`];
}

/** The usage of `/goal`: what a goal run does, the rounds it may take, and the approval it asks for first. */
function usageLines(): string[] {
	return [
		"Usage:",
		"/goal <goal text>   start a run that plans the goal, carries the tasks out, and checks acceptance criteria against this workspace",
		`The run fixes what failed and checks again, at most \`subflow.goalMaxRounds\` rounds of checks (${DEFAULT_SETTINGS.goalMaxRounds} by default, 1 to ${MAX_GOAL_ROUNDS}).`,
		"The plan is shown for your approval before anything runs.",
		"When every criterion holds, the run keeps a goal report as its main artifact; when some still fail after the last round,",
		"the run ends with an error that names them.",
	];
}

/** The settings of the session, read the way the engine reads them: pi's settings, of which `subflow` is parsed. */
function settingsOf(pi: ExtensionAPI): WorkflowSettings {
	const settings = pi.getSettings?.();
	const raw = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>).subflow : undefined;
	return parseSettings(raw).settings;
}

/** The message of an error, whatever it is. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
