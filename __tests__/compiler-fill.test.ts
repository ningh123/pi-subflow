import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { compileHoleFill, compileScript } from "../compiler/index.ts";
import { FILL_BODY_MARKER } from "../compiler/transform.ts";
import type { CompiledScript, Diagnostic } from "../compiler/types.ts";

/** Builds an async function from the body it is given, which proves the body is valid JavaScript. */
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/** Joins script lines; a line that needs indentation carries its own tabs. */
function lines(...script: string[]): string {
	return script.join("\n");
}

/** The sha256 of a text, as a script is identified by. */
function hashOf(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The 1-based column of the first text of a line that starts with `start`; the assertion says when there is none. */
function columnOf(line: string | undefined, start: string): number {
	const column = line?.indexOf(start) ?? -1;
	assert.ok(column >= 0, `the line has no "${start}": ${line}`);
	return column + 1;
}

/** The site the compiler gives a call that starts with `start` on a line of a script, counted from one. */
function siteAt(script: readonly string[], line: number, start: string): string {
	return `L${line}C${columnOf(script[line - 1], start)}`;
}

/** What an ask reads like once compiled: the arguments the script wrote, then its schema reference, the phase of its call site, and its site. */
function asked(call: string, reference: string, phase: string, site: string): string {
	return `${call}, ${JSON.stringify(reference)}, "${phase}", "${site}")`;
}

/** The hole call of a script that ends in a hole, as its text holds it. */
const TAIL_PATH = "/virtual/tail.workflow.ts";
const TAIL_CALL = `hole<Finding>("pick one", \`Pick among \${found.path}\`)`;
/** The script: a typed ask, a subagent, and bindings a fill can see before the hole. */
const TAIL_SOURCE = [
	'phase("Find")',
	"interface Finding { path: string; problem: string }",
	'const scout = agent("scout");',
	'const found = await scout.ask<Finding>("Look.");',
	"const limit = 2;",
	`const chosen = await ${TAIL_CALL};`,
	"return chosen;",
];

/** The hole call of a script whose hole stands between two typed asks, so that a fill moves the code after it. */
const MIDDLE_PATH = "/virtual/middle.workflow.ts";
const MIDDLE_CALL = 'hole<string>("pick", "Pick one.")';
const MIDDLE_SOURCE = [
	'phase("Pick")',
	'const worker = agent("worker");',
	'const before = await worker.ask<{ a: number }>("Before.");',
	`const picked = await ${MIDDLE_CALL};`,
	`const after = await worker.ask<{ b: number }>(\`After \${picked}.\`);`,
	"log(String(before.a + after.b));",
	"return picked;",
];

/** A script whose hole sees a binding a fill could write to, and objects a fill could change by reference. */
const MUTABLE_PATH = "/virtual/mutable.workflow.ts";
const MUTABLE_CALL = 'hole<string>("pick", "Pick one.")';
const MUTABLE_SOURCE = [
	'phase("Pick")',
	'const scout = agent("scout");',
	'const found = await scout.ask<string>("Look.");',
	"let total = 0;",
	"const box = { count: 0 };",
	`const picked = await ${MUTABLE_CALL};`,
	"return picked + String(total + box.count);",
];

/** A script whose hole stands in a function that has a parameter named like a facade global. */
const LOGGED_PATH = "/virtual/logged.workflow.ts";
const LOGGED_CALL = `hole<string>("verdict", \`Review \${log}.\`)`;
const LOGGED_SOURCE = [
	'phase("Review")',
	"async function review(dev: Agent, log: string) {",
	`\tconst verdict = await ${LOGGED_CALL};`,
	'\treturn verdict + ":" + dev.worktree;',
	"}",
	'const dev = agent("reviewer");',
	'const start = await dev.ask("start");',
	'const out = await review(dev, "app.log");',
	"log(out + start.length);",
];

/** A script with one hole, compiled, the way a run hands it to `compileHoleFill`. */
interface Original {
	/** The lines of the script. */
	readonly source: readonly string[];
	/** The hole call, as the script writes it. */
	readonly call: string;
	readonly input: { source: { text: string; path: string }; script: CompiledScript };
	/** The id of the hole. */
	readonly holeId: string;
}

/** Compiles a script with one hole and returns what the fill of that hole is compiled against. */
async function original(source: readonly string[], call: string, path: string): Promise<Original> {
	const result = await compileScript({ text: lines(...source), path }, "run");
	assert.ok(result.ok, `the script did not compile: ${JSON.stringify(result.ok ? undefined : result.diagnostics)}`);
	const hole = result.script.holes[0];
	assert.ok(hole, "the script has a hole");
	return { source, call, input: { source: { text: lines(...source), path }, script: result.script }, holeId: hole.id };
}

/** The line of the script that holds the hole call. */
function holeLine(original: Original): string {
	const line = original.source.find((text) => text.includes(original.call));
	assert.ok(line, "the script has the hole call");
	return line;
}

/** The lines of the effective script a fill produces: the hole call replaced by its filled form, which keeps its type argument. */
function effectiveLines(original: Original, fillText: string): string[] {
	const line = holeLine(original);
	const at = line.indexOf(original.call);
	const head = line.slice(0, at) + original.call.replace(/\)$/, ", async () => {");
	const tail = line.slice(at + original.call.length);
	const index = original.source.indexOf(line);
	return [...original.source.slice(0, index), head, ...fillText.split("\n"), `})${tail}`, ...original.source.slice(index + 1)];
}

/** The `code line:column` of every diagnostic, which is what locates one. */
function positions(diagnostics: readonly { code: string; line: number; column: number }[]): string[] {
	return diagnostics.map(({ code, line, column }) => `${code} ${line}:${column}`);
}

/** Where every diagnostic stands: which text it is in, the path of that text, and its line and column in it. */
function placed(diagnostics: readonly Diagnostic[]): string[] {
	return diagnostics.map(({ text, path, line, column }) => `${text}:${path}:${line}:${column}`);
}

describe("compileHoleFill", () => {
	it("compiles a fill where a tail hole stands and returns the fill, the effective script, the body, and the schemas", async () => {
		const tail = await original(TAIL_SOURCE, TAIL_CALL, TAIL_PATH);
		const fillText = lines(
			"interface Note { why: string }",
			"// Why this one.",
			"const note: Note = { why: found.problem };",
			'const checked = await scout.ask<{ ok: boolean }>("Is it real?");',
			"return { path: found.path, problem: note.why };",
		);

		const result = await compileHoleFill({ ...tail.input, fill: { text: fillText, path: "/virtual/fill.ts" } }, tail.holeId);

		assert.ok(result.ok, JSON.stringify(result.ok ? undefined : result.diagnostics));
		const effective = effectiveLines(tail, fillText);
		assert.equal(result.fillText, fillText);
		assert.equal(result.effectiveText, lines(...effective));
		// The hole call keeps its type argument, and gains the body the fill is.
		assert.equal(effective[5], `const chosen = await hole<Finding>("pick one", \`Pick among \${found.path}\`, async () => {`);
		assert.equal(effective.at(-1), "return chosen;");
		// The ask of the fill is on the fourth line of the fill, which is the tenth of the effective script.
		assert.ok(
			result.bodyJs.includes(asked('scout.ask("Is it real?"', `${tail.holeId}#0`, "Find", siteAt(effective, 10, "scout.ask"))),
		);
		assert.ok(result.bodyJs.includes("const note = { why: found.problem };"), result.bodyJs);
		assert.ok(result.bodyJs.includes("return { path: found.path, problem: note.why };"), result.bodyJs);
		assert.ok(result.bodyJs.startsWith("async () => {\n"), result.bodyJs);
		assert.ok(result.bodyJs.endsWith("\n}"), result.bodyJs);
		assert.doesNotThrow(() => new AsyncFunction(`return ${result.bodyJs};`));
		assert.ok(!result.bodyJs.includes(FILL_BODY_MARKER), "the marker helper is still in the body");
		assert.ok(!result.script.js.includes(FILL_BODY_MARKER), "the marker helper is still in the script");

		const schema = result.schemas[`${tail.holeId}#0`] as Record<string, unknown>;
		assert.equal(schema.type, "object");
		assert.equal((schema.properties as Record<string, { type: string }>).ok?.type, "boolean");
		assert.deepEqual(Object.keys(result.schemas), [`${tail.holeId}#0`]);

		// The compiled effective script holds the references of the script and those of the fill.
		assert.deepEqual(Object.keys(result.script.schemas), ["0", `${tail.holeId}#0`]);
		assert.deepEqual(result.script.phases, [{ name: "Find", index: 0, successors: [], asks: 2, commands: 0, loop: false }]);
		assert.deepEqual(result.script.holes, []);
		assert.deepEqual(result.script.agentNames, ["scout"]);
		assert.equal(result.script.askCount, 2);
		assert.equal(result.script.preludeLines, 0);
		assert.equal(result.script.scriptHash, hashOf(result.effectiveText));
	});

	it("numbers the typed asks of a fill from 0 under the references of the hole, and keeps the references of the script", async () => {
		const middle = await original(MIDDLE_SOURCE, MIDDLE_CALL, MIDDLE_PATH);
		const fillText = lines(
			'const x = await worker.ask<{ x: number }>("X.");',
			'const y = await worker.ask("Y.");',
			`const z = await worker.ask<{ z: number }>(\`Z \${x.x}\`);`,
			'return "done " + y + String(z.z);',
		);

		const result = await compileHoleFill({ ...middle.input, fill: { text: fillText, path: "/virtual/fill.ts" } }, middle.holeId);

		assert.ok(result.ok, JSON.stringify(result.ok ? undefined : result.diagnostics));
		const effective = effectiveLines(middle, fillText);
		assert.deepEqual(Object.keys(result.schemas), [`${middle.holeId}#0`, `${middle.holeId}#1`]);
		assert.deepEqual(Object.keys(result.script.schemas), ["0", "1", `${middle.holeId}#0`, `${middle.holeId}#1`]);
		assert.ok(result.bodyJs.includes(asked('worker.ask("X."', `${middle.holeId}#0`, "Pick", siteAt(effective, 5, "worker.ask"))));
		assert.ok(result.bodyJs.includes(asked('worker.ask("Y."', "", "Pick", siteAt(effective, 6, "worker.ask"))));
		assert.ok(
			result.bodyJs.includes(asked(`worker.ask(\`Z \${x.x}\``, `${middle.holeId}#1`, "Pick", siteAt(effective, 7, "worker.ask"))),
			result.bodyJs,
		);
		// The ask after the hole moved down by the fill, and kept the reference of the script it started with.
		assert.ok(
			result.script.js.includes(asked(`worker.ask(\`After \${picked}.\``, "1", "Pick", siteAt(effective, 10, "worker.ask"))),
			result.script.js,
		);
	});

	it("reports a diagnostic inside the fill in its own coordinates and names the fill as the text it is in", async () => {
		const tail = await original(TAIL_SOURCE, TAIL_CALL, TAIL_PATH);
		const fillWith = (text: string) => ({ ...tail.input, fill: { text, path: "/virtual/fill.ts" } });

		const typeError = await compileHoleFill(fillWith(lines('const count: number = "two";', "return found;")), tail.holeId);
		assert.ok(!typeError.ok);
		// The checker anchors the error on the variable it declares, not on the value it is given.
		assert.deepEqual(positions(typeError.diagnostics), [`TS2322 1:${columnOf('const count: number = "two";', "count")}`]);
		assert.match(typeError.diagnostics[0]?.message ?? "", /Type 'string' is not assignable to type 'number'/);
		assert.deepEqual(placed(typeError.diagnostics), ["fill:/virtual/fill.ts:1:7"]);

		// The second line of the fill is the eighth of the effective script; the diagnostic names the fill.
		const later = await compileHoleFill(
			fillWith(lines("const text: string = found.path;", "const size: number = text;", "return found;")),
			tail.holeId,
		);
		assert.ok(!later.ok);
		assert.deepEqual(positions(later.diagnostics), [`TS2322 2:${columnOf("const size: number = text;", "size")}`]);
		assert.deepEqual(placed(later.diagnostics), ["fill:/virtual/fill.ts:2:7"]);

		// A rule of the analyzer fires in the fill too, and stands there as well.
		const rule = await compileHoleFill(
			fillWith(lines('log("picking");', 'const again = agent("scout");', "return found;")),
			tail.holeId,
		);
		assert.ok(!rule.ok);
		assert.deepEqual(positions(rule.diagnostics), [`9006 2:${columnOf('const again = agent("scout");', "agent")}`]);
		assert.deepEqual(placed(rule.diagnostics), [`fill:/virtual/fill.ts:2:${columnOf('const again = agent("scout");', "agent")}`]);
	});

	it("reports a fill that returns something other than the type of the hole at the first line of the fill", async () => {
		const tail = await original(TAIL_SOURCE, TAIL_CALL, TAIL_PATH);

		const result = await compileHoleFill(
			{ ...tail.input, fill: { text: 'return "just text";', path: "/virtual/fill.ts" } },
			tail.holeId,
		);

		assert.ok(!result.ok);
		assert.deepEqual(positions(result.diagnostics), ["TS2345 1:1"]);
		assert.match(result.diagnostics[0]?.message ?? "", /is not assignable to parameter of type '\(\) => Promise<Finding>'/);
		// The head of the generated body is about what the fill returns, so it belongs to the fill.
		assert.deepEqual(placed(result.diagnostics), ["fill:/virtual/fill.ts:1:1"]);
	});

	it("reports a fill that leaves a block open at the end of the fill", async () => {
		const middle = await original(MIDDLE_SOURCE, MIDDLE_CALL, MIDDLE_PATH);
		const fillText = lines("if (before.a > 0) {", 'return "big";');

		const result = await compileHoleFill({ ...middle.input, fill: { text: fillText, path: "/virtual/fill.ts" } }, middle.holeId);

		assert.ok(!result.ok);
		// The block that is never closed swallows the close of the body. What the checker says about that belongs
		// to the fill, where it is left open.
		assert.deepEqual(placed(result.diagnostics), ["fill:/virtual/fill.ts:1:1", "fill:/virtual/fill.ts:2:14"]);
		assert.equal(result.diagnostics.at(-1)?.code, "TS1128");
	});

	it("reports what a fill breaks after the hole in the coordinates of the script, and names the script", async () => {
		const middle = await original(MIDDLE_SOURCE, MIDDLE_CALL, MIDDLE_PATH);

		// The closing brace ends the body early, so what follows the hole call is no longer inside the script it was.
		const result = await compileHoleFill(
			{ ...middle.input, fill: { text: 'return "x"; }', path: "/virtual/fill.ts" } },
			middle.holeId,
		);

		assert.ok(!result.ok);
		assert.deepEqual(result.diagnostics.map(({ code, message }) => [code, message.split("\n")[0]]).slice(2, 5), [
			["TS2304", "Cannot find name 'worker'."],
			["TS2304", "Cannot find name 'picked'."],
			["TS2304", "Cannot find name 'before'."],
		]);
		assert.deepEqual(placed(result.diagnostics), [
			// What the brace breaks where the body should close is the fill's, at its end.
			"fill:/virtual/fill.ts:1:14",
			"fill:/virtual/fill.ts:1:14",
			// The lines after the hole are those of the script: the fifth, the sixth, and the seventh.
			"script:/virtual/middle.workflow.ts:5:21",
			"script:/virtual/middle.workflow.ts:5:56",
			"script:/virtual/middle.workflow.ts:6:12",
			// A diagnostic past the script, at the brace the compiler added itself, stands at the end of the script.
			"script:/virtual/middle.workflow.ts:7:15",
		]);
	});

	it("lets a fill end in a new hole, which the effective script records and whose snapshot leaves out the binding the filled hole initializes", async () => {
		const tail = await original(TAIL_SOURCE, TAIL_CALL, TAIL_PATH);
		const fillText = 'return await hole<Finding>("inner", "Which one?");';

		const result = await compileHoleFill({ ...tail.input, fill: { text: fillText, path: "/virtual/fill.ts" } }, tail.holeId);

		assert.ok(result.ok, JSON.stringify(result.ok ? undefined : result.diagnostics));
		const effective = effectiveLines(tail, fillText);
		const site = siteAt(effective, 7, "hole");
		const nested = new RegExp(`hole\\("inner", "Which one\\?", undefined, \\{[^}]*\\}, "Find", "${site}"\\)`).exec(
			result.bodyJs,
		)?.[0];
		assert.ok(nested, result.bodyJs);
		assert.match(nested, /\bscout\b/);
		assert.match(nested, /\bfound\b/);
		// `chosen` is what the filled hole returns; it has no value while the fill runs.
		assert.doesNotMatch(nested, /\bchosen\b/);
		assert.deepEqual(
			result.script.holes.map((hole) => `${hole.name} ${hole.typeName} ${hole.line}:${hole.column}`),
			[`inner Finding 7:${site.slice(site.indexOf("C") + 1)}`],
		);
		assert.deepEqual(result.schemas, {});
		assert.deepEqual(Object.keys(result.script.schemas), ["0"]);
	});

	it("lets a fill mark a phase of its own, which covers the fill alone: the ask after the hole stays in the phase around it", async () => {
		const middle = await original(MIDDLE_SOURCE, MIDDLE_CALL, MIDDLE_PATH);
		const fillText = lines(
			'phase("Inside");',
			'const inside = await worker.ask<{ c: number }>("Inside.");',
			"return String(inside.c + before.a);",
		);

		const result = await compileHoleFill({ ...middle.input, fill: { text: fillText, path: "/virtual/fill.ts" } }, middle.holeId);

		assert.ok(result.ok, JSON.stringify(result.ok ? undefined : result.diagnostics));
		const effective = effectiveLines(middle, fillText);
		// The ask of the fill is on the second line of the fill, which is the sixth of the effective script.
		assert.ok(
			result.bodyJs.includes(asked('worker.ask("Inside."', `${middle.holeId}#0`, "Inside", siteAt(effective, 6, "worker.ask"))),
			result.bodyJs,
		);
		// The marker of the fill is inside the body of the fill, which the prelude runs on its own: what follows the hole never sees it.
		assert.ok(
			result.script.js.includes(asked(`worker.ask(\`After \${picked}.\``, "1", "Pick", siteAt(effective, 9, "worker.ask"))),
			result.script.js,
		);
		// The plan gives each ask to the phase its call site is in.
		assert.deepEqual(
			result.script.phases.map((phase) => [phase.name, phase.asks]),
			[
				["Pick", 2],
				["Inside", 1],
			],
		);
	});

	it("refuses a fill that assigns to a binding of the script, names the binding, and says to return a value instead", async () => {
		const mutable = await original(MUTABLE_SOURCE, MUTABLE_CALL, MUTABLE_PATH);
		const fillWith = (text: string) => ({ ...mutable.input, fill: { text, path: "/virtual/fill.ts" } });
		const message =
			'The fill assigns to "total", a binding of the script. A fill gets the bindings around its hole as ' +
			"parameters, so the script never sees the write: return a value from the fill instead, and let the script " +
			"assign it.";

		// Every way a script writes to a binding, wherever in the fill it stands.
		const writes = [
			["total += found.length;\nreturn found;", "1:1"],
			["total = found.length;\nreturn found;", "1:1"],
			["total++;\nreturn found;", "1:1"],
			["--total;\nreturn found;", "1:3"],
			["({ count: total } = box);\nreturn found;", "1:11"],
			["for (total of [1, 2]) box.count++;\nreturn found;", "1:6"],
			["const bump = () => {\n\ttotal += 1;\n};\nbump();\nreturn found;", "2:2"],
		] as const;
		for (const [text, at] of writes) {
			const result = await compileHoleFill(fillWith(text), mutable.holeId);

			assert.ok(!result.ok, `the fill ${JSON.stringify(text)} was accepted`);
			assert.deepEqual(
				result.diagnostics.map(({ code, line, column, message: said }) => [code, `${line}:${column}`, said]),
				[["9015", at, message]],
				JSON.stringify(text),
			);
		}

		// A binding the fill declares is its own, and an object it reaches through a binding of the script is
		// the script's object still.
		const local = await compileHoleFill(
			fillWith(lines("let n = 0;", "n += found.length;", "box.count = n;", "return found;")),
			mutable.holeId,
		);
		assert.ok(local.ok, JSON.stringify(local.ok ? undefined : local.diagnostics));
		assert.ok(local.bodyJs.includes("n += found.length;"), local.bodyJs);
	});

	it("hands a fill no binding named like a facade global, and refuses a fill that reads one", async () => {
		const logged = await original(LOGGED_SOURCE, LOGGED_CALL, LOGGED_PATH);
		const fillWith = (text: string) => ({ ...logged.input, fill: { text, path: "/virtual/fill.ts" } });

		// The wrapper of a fill takes the facade by name, so a parameter `log` of its own is out of the question.
		assert.deepEqual(
			logged.input.script.holes.map((hole) => hole.bindings.map((binding) => binding.name)),
			[["review", "dev"]],
		);
		const reads = await compileHoleFill(fillWith('return log.length > 3 ? "bad" : "good";'), logged.holeId);

		assert.ok(!reads.ok);
		// The report stands in the fill, where it reads the binding.
		assert.deepEqual(
			reads.diagnostics.map(({ code, line, column, message }) => [code, `${line}:${column}`, message]),
			[
				[
					"9012",
					"1:8",
					'The body of the hole reads "log", which a fill cannot read: the facade has a global of that name, ' +
						"which the fill would read instead. Give the binding another name.",
				],
			],
		);

		const other = await compileHoleFill(fillWith('return dev === undefined ? "none" : "some";'), logged.holeId);
		assert.ok(other.ok, JSON.stringify(other.ok ? undefined : other.diagnostics));
	});

	it("throws for a hole the script does not have", async () => {
		const tail = await original(TAIL_SOURCE, TAIL_CALL, TAIL_PATH);

		await assert.rejects(
			() => compileHoleFill({ ...tail.input, fill: { text: "return found;", path: "/virtual/fill.ts" } }, "hole#00000000"),
			/The script has no hole "hole#00000000"/,
		);
	});
});
