import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { analyzeScript, classifyFacadeCall } from "../compiler/analyze.ts";
import { facadeGlobalNames, runFacadeSource } from "../compiler/index.ts";
import { createProgram, emitBody } from "../compiler/program.ts";
import {
	type BeforeTransformerOptions,
	createAfterTransformer,
	createBeforeTransformer,
	FILL_BODY_MARKER,
	type MarkerReporter,
	PHASE_VARIABLE,
	siteOf,
} from "../compiler/transform.ts";
import { PRELUDE_SOURCE } from "../runtime/prelude.ts";

/** The facade as the package ships it. */
const FACADE_PATH = fileURLToPath(new URL("../facade.d.ts", import.meta.url));

/** Builds an async function from the body it is given, which proves the body is valid JavaScript. */
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/** Joins script lines; a line that needs indentation carries its own tabs. */
function lines(...script: string[]): string {
	return script.join("\n");
}

/** The 1-based column of the first text of a line that starts with `start`; the assertion says when there is none. */
function columnOf(line: string | undefined, start: string): number {
	const column = line?.indexOf(start) ?? -1;
	assert.ok(column >= 0, `the line has no "${start}": ${line}`);
	return column + 1;
}

/** The site the transform gives a call that starts with `start` on a line of a script, counted from one. */
function siteAt(script: readonly string[], line: number, start: string): string {
	return `L${line}C${columnOf(script[line - 1], start)}`;
}

/** A facade call as the transform emits it: what the script wrote up to its last argument, then the site. */
function at(call: string, site: string): string {
	return `${call}, "${site}")`;
}

/** A facade call as the transform emits it: what the script wrote up to its last argument, then the phase, then the site. */
function phased(call: string, phase: string, site: string): string {
	return `${call}, "${phase}", "${site}")`;
}

/** A facade call inside a function that takes the phase of its caller: the call reads what the function was handed. */
function handed(call: string, site: string): string {
	return `${call}, ${PHASE_VARIABLE}, "${site}")`;
}

/** A script built into the program the transformers run in, with what the analyzer found in it. */
interface Script {
	readonly program: ts.Program;
	readonly sourceFile: ts.SourceFile;
	readonly checker: ts.TypeChecker;
	readonly analysis: ReturnType<typeof analyzeScript>;
}

/** Builds the program of a script against the facade of a run, the way `compileScript` does, and analyzes it. */
function scriptOf(text: string): Script {
	const { program, sourceFile, checker } = createProgram({
		script: { text, path: "/virtual/workflow.ts" },
		mode: "run",
		facadeSource: runFacadeSource(),
		facadePath: FACADE_PATH,
	});
	const analysis = analyzeScript(sourceFile, checker, FACADE_PATH, "run", facadeGlobalNames());
	return { program, sourceFile, checker, analysis };
}

/** The calls of a script whose callee is written exactly as `callee`, in source order. */
function calls(sourceFile: ts.SourceFile, callee: string): ts.CallExpression[] {
	const found: ts.CallExpression[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === callee) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return found;
}

/** The calls of a script whose callee is written as `callee`; the assertion says when there are not exactly `count` of them. */
function someCalls(sourceFile: ts.SourceFile, callee: string, count: number): ts.CallExpression[] {
	const found = calls(sourceFile, callee);
	assert.equal(found.length, count, `the script has ${found.length} calls of ${callee}, not ${count}`);
	return found;
}

/** The one call of a script whose callee is written as `callee`; the assertion says when there is not exactly one. */
function theCall(sourceFile: ts.SourceFile, callee: string): ts.CallExpression {
	const [call] = someCalls(sourceFile, callee, 1);
	assert.ok(call, `the script has no call of ${callee}`);
	return call;
}

/** What the transformers are given for a script beyond what every script needs. */
type Given = Partial<Pick<BeforeTransformerOptions, "schemaRefs" | "snapshots" | "markBody" | "callPhases" | "phaseFunctions">>;

/** Makes the `before` transformer for a script, with what it is given; what the analyzer found stands in for what it is not. */
function before(script: Script, given: Given = {}): ts.TransformerFactory<ts.SourceFile> {
	return createBeforeTransformer({
		schemaRefs: new Map(),
		snapshots: new Map(),
		callPhases: script.analysis.callPhases,
		phaseFunctions: script.analysis.phaseFunctions,
		...given,
		checker: script.checker,
		facadePath: FACADE_PATH,
	});
}

/** Emits a script with the `before` transformer and returns its body. */
function rewritten(script: Script, given: Given = {}): string {
	return emitBody(script.program, script.sourceFile, { before: [before(script, given)] }).js;
}

/** A body with one line of output per line of source, without the indentation of the emitter. */
function oneLinePerSource(body: string): string[] {
	return body
		.trimEnd()
		.split("\n")
		.map((line) => line.trim());
}

describe("siteOf", () => {
	it("names the line and the column a call starts at, both counted from one", () => {
		const source = ['const first = agent("first");', '\t\tconst second = agent("second");'];
		const { sourceFile } = scriptOf(lines(...source));
		const [first, second] = someCalls(sourceFile, "agent", 2);

		assert.equal(siteOf(first, sourceFile), "L1C15");
		assert.equal(siteOf(second, sourceFile), siteAt(source, 2, "agent"));
		assert.equal(siteOf(second, sourceFile), "L2C18");
	});
});

describe("createBeforeTransformer", () => {
	it("appends the phase and the site to every kind of call that takes them, and the site alone to agent and to a marker", () => {
		const source = [
			'phase("One")',
			'const scout = agent("scout");',
			'const found = await scout.ask<string>("Look.");',
			'const paths = await files.glob("src/**/*.ts");',
			"const status = await git.status();",
			'const test = await world.run("npm", ["test"]);',
			'log("done");',
			"report(found);",
			'artifact.chart("chart", { x: { field: "a" }, y: { field: "b" } });',
			'const items = channel<number>("items");',
		];
		const body = oneLinePerSource(rewritten(scriptOf(lines(...source))));

		// An optional argument left out is written as undefined, so that the phase and the site are where the facade reads them.
		assert.deepEqual(body, [
			`${at('phase("One"', siteAt(source, 1, "phase"))};`,
			`const scout = ${at('agent("scout", undefined', siteAt(source, 2, "agent"))};`,
			`const found = await ${phased('scout.ask("Look.", ""', "One", siteAt(source, 3, "scout.ask"))};`,
			`const paths = await ${phased('files.glob("src/**/*.ts"', "One", siteAt(source, 4, "files.glob"))};`,
			`const status = await git.status("One", "${siteAt(source, 5, "git.status")}");`,
			`const test = await ${phased('world.run("npm", ["test"], undefined', "One", siteAt(source, 6, "world.run"))};`,
			`${phased('log("done"', "One", siteAt(source, 7, "log"))};`,
			`${phased("report(found, undefined", "One", siteAt(source, 8, "report"))};`,
			`${phased('artifact.chart("chart", { x: { field: "a" }, y: { field: "b" } }', "One", siteAt(source, 9, "artifact.chart"))};`,
			`const items = ${phased('channel("items"', "One", siteAt(source, 10, "channel"))};`,
		]);
	});

	it("leaves alone what sends nothing, and gives a steer and the methods of a channel the phase alone", () => {
		const source = [
			'phase("One");',
			'const scout = agent("scout", { model: model("provider/fast") });',
			'const later = future(async () => scout.ask("Later."));',
			'const steered = await scout.steer("Careful.");',
			'const followed = await scout.steer("Again.", "follow_up");',
			'const items = channel<number>("items");',
			"items.send(1);",
			"items.close();",
			"return [later, steered, followed];",
		];
		const body = oneLinePerSource(rewritten(scriptOf(lines(...source))));

		assert.deepEqual(body, [
			`${at('phase("One"', siteAt(source, 1, "phase"))};`,
			`const scout = ${at('agent("scout", { model: model("provider/fast") }', siteAt(source, 2, "agent"))};`,
			`const later = future(async () => ${phased('scout.ask("Later.", ""', "One", siteAt(source, 3, "scout.ask"))});`,
			'const steered = await scout.steer("Careful.", undefined, "One");',
			'const followed = await scout.steer("Again.", "follow_up", "One");',
			`const items = ${phased('channel("items"', "One", siteAt(source, 6, "channel"))};`,
			'items.send(1, "One");',
			'items.close("One");',
			"return [later, steered, followed];",
		]);
	});

	it("gives a typed ask the schema reference it was given, and any other ask an empty one", () => {
		const source = [
			'const scout = agent("scout");',
			'const found = await scout.ask<{ path: string }>("Look.");',
			'const more = await scout.ask("More.");',
		];
		const script = scriptOf(lines(...source));
		const [typed] = someCalls(script.sourceFile, "scout.ask", 2);

		const body = oneLinePerSource(rewritten(script, { schemaRefs: new Map([[typed, "7"]]) }));

		assert.deepEqual(body, [
			`const scout = ${at('agent("scout", undefined', siteAt(source, 1, "agent"))};`,
			`const found = await ${phased('scout.ask("Look.", "7"', "", siteAt(source, 2, "scout.ask"))};`,
			`const more = await ${phased('scout.ask("More.", ""', "", siteAt(source, 3, "scout.ask"))};`,
		]);
	});

	it("rewrites a hole without a body into the form the prelude answers, with the bindings it was given", () => {
		const source = [
			'const scout = agent("scout");',
			'const found = await scout.ask<string>("Look.");',
			`const first = await hole<number>("first", \`Count \${found}.\`);`,
			'const second = await hole<number>("second");',
		];
		const script = scriptOf(lines(...source));
		const [first, second] = someCalls(script.sourceFile, "hole", 2);

		const body = rewritten(script, {
			snapshots: new Map([
				[first, ["scout", "found"]],
				[second, []],
			]),
		});

		const snapshot = new RegExp(`\\{\\s*scout,\\s*found\\s*\\}, "", "${siteAt(source, 3, "hole")}"\\);`);
		assert.match(body, snapshot);
		assert.ok(body.includes(`hole("second", undefined, undefined, {}, "", "${siteAt(source, 4, "hole")}");`), body);
	});

	it("rewrites a hole with a body into the form it runs, the form the effective script is written in", () => {
		const source = ['const scout = agent("scout");', 'const chosen = await hole<number>("pick", "Pick one.", async () => 1);'];
		const script = scriptOf(lines(...source));

		const body = oneLinePerSource(rewritten(script, { snapshots: new Map([[theCall(script.sourceFile, "hole"), ["scout"]]]) }));

		assert.deepEqual(body, [
			`const scout = ${at('agent("scout", undefined', siteAt(source, 1, "agent"))};`,
			`const chosen = await ${phased('hole("pick", "Pick one.", async () => 1, undefined', "", siteAt(source, 2, "hole"))};`,
		]);
	});

	it("gives every call the phase of the marker that covers it, and the one around a block, a branch, or a function that holds another", () => {
		const source = [
			'phase("one");',
			"const out = await helper();",
			'await world.run("echo", [out]);',
			"{",
			"\t// A block of its own.",
			'\tphase("deep");',
			'\tawait world.run("echo", ["deep"]);',
			"}",
			'if (out) phase("single");',
			'else await world.run("echo", ["else"]);',
			"switch (out) {",
			'\tcase "a":',
			'\t\tphase("a");',
			"\t\tbreak;",
			"\tdefault:",
			'\t\tawait world.run("ls");',
			"}",
			"async function helper() {",
			'\tphase("helper");',
			'\treturn "done";',
			"}",
			'await world.run("echo", ["after"]);',
		];
		const body = rewritten(scriptOf(lines(...source)));

		// No block, clause, or function is wrapped now, and a lone marker stays where it is: a call carries
		// the phase of its own place, so what follows a marker in a block is in the phase around it.
		assert.deepEqual(oneLinePerSource(body), [
			`${at('phase("one"', siteAt(source, 1, "phase"))};`,
			"const out = await helper();",
			`${phased('await world.run("echo", [out], undefined', "one", siteAt(source, 3, "world.run"))};`,
			"{",
			"// A block of its own.",
			`${at('phase("deep"', siteAt(source, 6, "phase"))};`,
			`${phased('await world.run("echo", ["deep"], undefined', "deep", siteAt(source, 7, "world.run"))};`,
			"}",
			"if (out)",
			`${at('phase("single"', siteAt(source, 9, "phase"))};`,
			"else",
			`${phased('await world.run("echo", ["else"], undefined', "one", siteAt(source, 10, "world.run"))};`,
			"switch (out) {",
			'case "a":',
			`${at('phase("a"', siteAt(source, 13, "phase"))};`,
			"break;",
			"default:",
			`${phased('await world.run("ls", undefined, undefined', "one", siteAt(source, 16, "world.run"))};`,
			"}",
			"async function helper() {",
			`${at('phase("helper"', siteAt(source, 19, "phase"))};`,
			'return "done";',
			"}",
			`${phased('await world.run("echo", ["after"], undefined', "one", siteAt(source, 22, "world.run"))};`,
		]);
		assert.doesNotThrow(() => new AsyncFunction(body));
	});

	it("compiles the body of a fill where it stands, so that its marker covers the fill and the call after the hole is in the phase around it", () => {
		const text = lines(
			'const out = await hole<number>("pick", "Pick one.", async () => {',
			'\tphase("inside");',
			"\treturn 1;",
			"});",
			'phase("after");',
			'await world.run("ls");',
		);
		const script = scriptOf(text);
		const reported: string[] = [];

		const { js } = emitBody(script.program, script.sourceFile, {
			before: [before(script, { markBody: theCall(script.sourceFile, "hole") })],
			after: [
				createAfterTransformer((_index, node, file) => {
					reported.push(ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printNode(ts.EmitHint.Unspecified, node, file));
				}),
			],
		});

		// The body carries the phases of its own calls and nothing of the script's, which it cannot reach.
		assert.deepEqual(reported, ['async () => {\n    phase("inside", "L2C2");\n    return 1;\n}']);
		assert.ok(js.includes('phase("after", "L5C1");'), js);
		assert.ok(js.includes('await world.run("ls", undefined, undefined, "after", "L6C7");'), js);
		assert.ok(!js.includes(PHASE_VARIABLE), js);
	});

	it("names its parameter after nothing the prelude declares, since the phase of a call is written into the call", () => {
		assert.doesNotMatch(PRELUDE_SOURCE, new RegExp(`\\b${PHASE_VARIABLE}\\b`), "the prelude keeps a phase of its own again");
	});

	it("hands a helper that makes a request the phase of its call, and the helper keeps the one phase the plan gives it when nothing is handed", () => {
		const source = [
			'phase("one");',
			"{",
			'\tawait world.run("echo", ["block without a marker"]);',
			"}",
			"async function helper() {",
			'\treturn world.run("echo", ["helper"]);',
			"}",
			"await helper();",
			'phase("two");',
			'await world.run("echo", ["two"]);',
		];

		assert.deepEqual(oneLinePerSource(rewritten(scriptOf(lines(...source)))), [
			`${at('phase("one"', siteAt(source, 1, "phase"))};`,
			"{",
			`${phased('await world.run("echo", ["block without a marker"], undefined', "one", siteAt(source, 3, "world.run"))};`,
			"}",
			`async function helper(${PHASE_VARIABLE}) {`,
			`${PHASE_VARIABLE} = typeof ${PHASE_VARIABLE} === "string" ? ${PHASE_VARIABLE} : "one";`,
			`${handed('return world.run("echo", ["helper"], undefined', siteAt(source, 6, "world.run"))};`,
			"}",
			'await helper("one");',
			`${at('phase("two"', siteAt(source, 9, "phase"))};`,
			`${phased('await world.run("echo", ["two"], undefined', "two", siteAt(source, 10, "world.run"))};`,
		]);
	});

	it("leaves a function alone that makes no request, or none a marker of its own does not cover", () => {
		const source = [
			'const scout = agent("scout");',
			"const twice = (n: number) => n * 2;",
			"function make(): Agent {",
			'\treturn agent("maker");',
			"}",
			'phase("one");',
			"await make().ask(String(twice(2)));",
			'await scout.ask("done");',
		];

		assert.deepEqual(oneLinePerSource(rewritten(scriptOf(lines(...source)))), [
			`const scout = ${at('agent("scout", undefined', siteAt(source, 1, "agent"))};`,
			"const twice = (n) => n * 2;",
			"function make() {",
			`${at('return agent("maker", undefined', siteAt(source, 4, "agent"))};`,
			"}",
			`${at('phase("one"', siteAt(source, 6, "phase"))};`,
			`await ${phased('make().ask(String(twice(2)), ""', "one", siteAt(source, 7, "make"))};`,
			`await ${phased('scout.ask("done", ""', "one", siteAt(source, 8, "scout.ask"))};`,
		]);
	});

	it("gives a function that several phases call the phase of its caller for a parameter, and ends every call of it with the phase of the call site", () => {
		const source = [
			'const scout = agent("scout");',
			"async function ask(text: string) {",
			"\treturn scout.ask(text);",
			"}",
			"async function twice(text: string) {",
			"\tawait ask(text);",
			`\tawait ask(\`\${text} again\`);`,
			"}",
			'phase("one");',
			'await ask("from one");',
			'await twice("from one, twice");',
			'phase("two");',
			'await ask("from two");',
		];

		// Nothing is handed from a place the plan cannot name, so the function keeps "" then.
		assert.deepEqual(oneLinePerSource(rewritten(scriptOf(lines(...source)))), [
			`const scout = ${at('agent("scout", undefined', siteAt(source, 1, "agent"))};`,
			`async function ask(text, ${PHASE_VARIABLE}) {`,
			`${PHASE_VARIABLE} = typeof ${PHASE_VARIABLE} === "string" ? ${PHASE_VARIABLE} : "";`,
			`${handed('return scout.ask(text, ""', siteAt(source, 3, "scout.ask"))};`,
			"}",
			`async function twice(text, ${PHASE_VARIABLE}) {`,
			// `twice` is called from one phase only, which it keeps when nothing is handed.
			`${PHASE_VARIABLE} = typeof ${PHASE_VARIABLE} === "string" ? ${PHASE_VARIABLE} : "one";`,
			`await ask(text, ${PHASE_VARIABLE});`,
			`await ask(\`\${text} again\`, ${PHASE_VARIABLE});`,
			"}",
			`${at('phase("one"', siteAt(source, 9, "phase"))};`,
			'await ask("from one", "one");',
			'await twice("from one, twice", "one");',
			`${at('phase("two"', siteAt(source, 12, "phase"))};`,
			'await ask("from two", "two");',
		]);
	});

	it("gives a class method and an object-literal function the same parameter, and an arrow function of one expression a block to hold it", () => {
		const source = [
			'const scout = agent("scout");',
			"class Worker {",
			"\tasync ask(text: string) {",
			"\t\treturn scout.ask(text);",
			"\t}",
			"}",
			"const tasks = {",
			"\task: (text: string) => scout.ask(text),",
			"};",
			'phase("work");',
			'await new Worker().ask("from the class");',
			'await tasks.ask("from the object");',
		];

		assert.deepEqual(oneLinePerSource(rewritten(scriptOf(lines(...source)))), [
			`const scout = ${at('agent("scout", undefined', siteAt(source, 1, "agent"))};`,
			"class Worker {",
			`async ask(text, ${PHASE_VARIABLE}) {`,
			`${PHASE_VARIABLE} = typeof ${PHASE_VARIABLE} === "string" ? ${PHASE_VARIABLE} : "work";`,
			`${handed('return scout.ask(text, ""', siteAt(source, 4, "scout.ask"))};`,
			"}",
			"}",
			"const tasks = {",
			`ask: (text, ${PHASE_VARIABLE}) => {`,
			`${PHASE_VARIABLE} = typeof ${PHASE_VARIABLE} === "string" ? ${PHASE_VARIABLE} : "work";`,
			`${handed('return scout.ask(text, ""', siteAt(source, 8, "scout.ask"))};`,
			"},",
			"};",
			`${at('phase("work"', siteAt(source, 10, "phase"))};`,
			'await new Worker().ask("from the class", "work");',
			'await tasks.ask("from the object", "work");',
		]);
	});

	it("ends the call of a function with a rest parameter with a wrapper, which the function takes off its rest array", () => {
		const source = [
			'const scout = agent("scout");',
			"async function collect(...texts: string[]) {",
			"\treturn Promise.all(texts.map((text) => scout.ask(text)));",
			"}",
			'phase("one");',
			'await collect("from one");',
			'await collect("from one", "twice");',
		];
		const body = rewritten(scriptOf(lines(...source)));

		assert.ok(body.includes("async function collect(...texts) {"), body);
		assert.ok(
			body.includes(
				`const ${PHASE_VARIABLE} = texts.length > 0 && typeof texts[texts.length - 1]?.${PHASE_VARIABLE} === "string" ? texts.pop().${PHASE_VARIABLE} : "one";`,
			),
			body,
		);
		assert.ok(body.includes(`scout.ask(text, "", ${PHASE_VARIABLE}, "${siteAt(source, 3, "scout.ask")}")`), body);
		assert.ok(body.includes(`collect("from one", { ${PHASE_VARIABLE}: "one" })`), body);
		assert.ok(body.includes(`collect("from one", "twice", { ${PHASE_VARIABLE}: "one" })`), body);
	});

	it("writes undefined for an optional parameter a call of a function left out, so that the phase lands after the ones the script wrote", () => {
		const source = [
			'const scout = agent("scout");',
			'async function helper(text = "default", suffix?: string) {',
			"\treturn scout.ask(suffix ?? text);",
			"}",
			'phase("one");',
			"await helper();",
			'await helper("given");',
			'await helper("given", "suffixed");',
		];

		assert.deepEqual(oneLinePerSource(rewritten(scriptOf(lines(...source)))), [
			`const scout = ${at('agent("scout", undefined', siteAt(source, 1, "agent"))};`,
			`async function helper(text = "default", suffix, ${PHASE_VARIABLE}) {`,
			`${PHASE_VARIABLE} = typeof ${PHASE_VARIABLE} === "string" ? ${PHASE_VARIABLE} : "one";`,
			`${handed('return scout.ask(suffix ?? text, ""', siteAt(source, 3, "scout.ask"))};`,
			"}",
			`${at('phase("one"', siteAt(source, 5, "phase"))};`,
			'await helper(undefined, undefined, "one");',
			'await helper("given", undefined, "one");',
			'await helper("given", "suffixed", "one");',
		]);
	});

	it("hands the receiver a for await loop makes of a channel the phase of the loop, and leaves a loop over anything else alone", () => {
		const source = [
			'const items = channel<string>("items");',
			'phase("consume");',
			"for await (const item of items) {",
			'\tawait agent("scout").ask(item);',
			"}",
			'for await (const letter of ["a"]) void letter;',
		];
		const body = rewritten(scriptOf(lines(...source)));

		assert.ok(body.includes('for await (const item of items[Symbol.asyncIterator]("consume")) {'), body);
		assert.ok(
			body.includes(
				`${at('agent("scout", undefined', siteAt(source, 4, "agent"))}.${phased('ask(item, ""', "consume", siteAt(source, 4, "agent"))};`,
			),
			body,
		);
		assert.match(
			body,
			/for await \(const letter of \["a"\]\)\s+void letter;/,
			"a loop over anything but a channel is left as it is",
		);
	});

	it("rewrites a facade call nested in the arguments of another", () => {
		const source = [
			'report(await agent("scout").ask<string>("Look."));',
			'return await world.run("echo", [String(await files.read("README.md").then((text) => text.length))]);',
		];
		const body = oneLinePerSource(rewritten(scriptOf(lines(...source))));
		const ask = `${at('agent("scout", undefined', siteAt(source, 1, "agent"))}.${phased('ask("Look.", ""', "", siteAt(source, 1, "agent"))}`;

		assert.deepEqual(body, [
			`report(await ${ask}, undefined, "", "${siteAt(source, 1, "report")}");`,
			`return await world.run("echo", [String(await files.read("README.md", "", "${siteAt(source, 2, "files.read")}").then((text) => text.length))], undefined, "", "${siteAt(source, 2, "world.run")}");`,
		]);
	});

	it("leaves a call of a method the script declares itself alone, even one named ask", () => {
		const source = [
			"class Own {",
			"\task(instructions: string) {",
			"\t\treturn instructions;",
			"\t}",
			"}",
			'const own = new Own().ask("mine");',
			"return own;",
		];
		const script = scriptOf(lines(...source));

		assert.equal(classifyFacadeCall(theCall(script.sourceFile, "new Own().ask"), script.checker, FACADE_PATH), undefined);
		assert.deepEqual(oneLinePerSource(rewritten(script)), [
			"class Own {",
			"ask(instructions) {",
			"return instructions;",
			"}",
			"}",
			'const own = new Own().ask("mine");',
			"return own;",
		]);
	});
});

describe("createAfterTransformer", () => {
	it("hands over the body of the marked hole as the emitter prints it, and puts it where the marker stood", () => {
		const text = lines(
			'const chosen = await hole<number>("pick", "Pick one.", async () => {',
			"interface Note { why: string }",
			'const note: Note = { why: "first" };',
			"return note.why.length;",
			"});",
		);
		const script = scriptOf(text);
		const reported: { index: number; javascript: string; file: string }[] = [];
		const onMarker: MarkerReporter = (index, node, file) => {
			const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
			reported.push({ index, javascript: printer.printNode(ts.EmitHint.Unspecified, node, file), file: file.fileName });
		};

		const { js } = emitBody(script.program, script.sourceFile, {
			before: [before(script, { markBody: theCall(script.sourceFile, "hole") })],
			after: [createAfterTransformer(onMarker)],
		});

		assert.equal(reported.length, 1);
		assert.equal(reported[0]?.index, 0);
		assert.equal(reported[0]?.file, "/virtual/workflow.ts");
		// The types are gone, and with them the interface; what is left is the JavaScript of the fill.
		assert.equal(reported[0]?.javascript, 'async () => {\n    const note = { why: "first" };\n    return note.why.length;\n}');
		assert.ok(js.includes('hole("pick", "Pick one.", async () => {'), js);
		assert.ok(!js.includes(FILL_BODY_MARKER), js);
	});

	it("reports nothing when no body was marked", () => {
		const text = lines('const scout = agent("scout");', 'const found = await scout.ask<string>("Look.");');
		const script = scriptOf(text);
		let reported = 0;
		const onMarker: MarkerReporter = () => {
			reported++;
		};

		const { js } = emitBody(script.program, script.sourceFile, {
			before: [before(script)],
			after: [createAfterTransformer(onMarker)],
		});

		assert.equal(reported, 0);
		assert.ok(!js.includes(FILL_BODY_MARKER), js);
	});
});
