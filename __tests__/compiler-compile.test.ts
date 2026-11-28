import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { compileScript, evalFacadeSource, mapLocation, runFacadeSource } from "../compiler/index.ts";
import { FILL_BODY_MARKER, PHASE_VARIABLE } from "../compiler/transform.ts";
import type { CompiledScript, CompileResult } from "../compiler/types.ts";
import { PRELUDE_SOURCE } from "../runtime/prelude.ts";

/** Builds an async function from the body it is given, which proves the body is valid JavaScript. */
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/** What a request a script makes to the host carries, as far as the tests read it. */
interface Request {
	op: string;
	phase?: string;
	instructions?: string;
	name?: string;
	snapshotKeys?: string[];
}

/**
 * Runs a compiled body behind the facade in Node, over a host that answers every request at once,
 * and returns the requests the script made, in order, and what the script threw.
 */
async function run(js: string, fills: Record<string, string> = {}): Promise<{ requests: Request[]; error: unknown }> {
	const requests: Request[] = [];
	let error: unknown;
	try {
		await new AsyncFunction("load", "__wf", PRELUDE_SOURCE + js)(
			() => null,
			async (request: Request): Promise<unknown> => {
				requests.push(request);
				if (request.op === "hole") return { body: fills[request.name ?? ""] ?? 'async () => "filled"' };
				if (request.op === "ask") return "answer";
				if (request.op === "run") return { exitCode: 0, stdout: "", stderr: "" };
				return null;
			},
		);
	} catch (caught) {
		error = caught;
	}
	return { requests, error };
}

/** The asks a script made, each as its instructions and the phase it carried. */
function asked(requests: readonly Request[]): (string | undefined)[][] {
	return requests.filter((request) => request.op === "ask").map((request) => [request.instructions, request.phase]);
}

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

/** Compiles a script that must pass and returns what it compiled to; otherwise the assertion names the diagnostics. */
async function compiled(text: string, mode: "run" | "eval" = "run"): Promise<CompiledScript> {
	const result = await compileScript({ text, path: "/virtual/workflow.ts" }, mode);
	assert.ok(result.ok, `the script did not compile: ${JSON.stringify(result.ok ? undefined : result.diagnostics)}`);
	return result.script;
}

/** Compiles a script that must fail and returns its diagnostics; otherwise the assertion says it passed. */
async function failed(text: string, mode: "run" | "eval" = "run"): Promise<CompileResult> {
	const result = await compileScript({ text, path: "/virtual/workflow.ts" }, mode);
	assert.ok(!result.ok, "the script compiled although it should not have");
	return result;
}

describe("facade sources", () => {
	it("leaves the declarations only a run has out of the facade of a snippet, and keeps the shared ones in", () => {
		const run = runFacadeSource();
		const snippet = evalFacadeSource();

		for (const declaration of [
			"declare interface Node<T>",
			"declare interface AgentPersona",
			"declare interface Agent {",
			"declare function agent(",
			"declare function report(",
			"declare const artifact:",
			"declare function phase(",
			"declare function hole<T>(",
		]) {
			assert.ok(run.includes(declaration), `the facade of a run lacks ${declaration}`);
			assert.ok(!snippet.includes(declaration), `the facade of a snippet still has ${declaration}`);
		}
		for (const declaration of [
			"declare function model(",
			"declare const args:",
			"declare const run:",
			"declare function log(",
			"declare const files:",
			"declare const git:",
			"declare const world:",
			"declare function channel<T>(",
			"declare function future<T>(",
		]) {
			assert.ok(run.includes(declaration), `the facade of a run lacks ${declaration}`);
			assert.ok(snippet.includes(declaration), `the facade of a snippet lacks ${declaration}`);
		}
		assert.ok(!snippet.includes("/* @run-only:start */"), "the facade of a snippet still holds a run-only block");
	});
});

describe("compileScript", () => {
	it("compiles a valid script and returns its phases, commands, holes, agent names, models, and schemas", async () => {
		const source = [
			'phase("Find")',
			"interface Finding {",
			"\t/** Where the problem is. */",
			"\tpath: string;",
			'\tseverity: "low" | "high";',
			"}",
			'const scout = agent("scout", { system: "Look around.", model: model("provider/fast") });',
			'const found = await scout.ask<Finding>("Look.");',
			'const free = await agent().ask("Anything else?");',
			'phase("Gate")',
			'const test = await world.run("npm", ["test"]);',
			`const names = await hole<string[]>("names", \`Files to look at, among \${found.path}\`);`,
			"return names.length + (test.exitCode === 0 ? 0 : 1);",
		];
		const text = lines(...source);
		const holeLine = source.findIndex((line) => line.includes("hole<string[]>")) + 1;

		const result = await compileScript({ text, path: "/virtual/review.workflow.ts" }, "run");

		assert.ok(result.ok);
		assert.equal("metadata" in result, false);
		const { script } = result;
		assert.deepEqual(script.phases, [
			{ name: "Find", index: 0, successors: [1], asks: 2, commands: 0, loop: false },
			{ name: "Gate", index: 1, successors: [], asks: 0, commands: 1, loop: false },
		]);
		assert.deepEqual(script.commands, ["npm"]);
		assert.equal(script.holes.length, 1);
		assert.equal(script.holes[0]?.name, "names");
		assert.equal(script.holes[0]?.typeName, "string[]");
		assert.equal(script.holes[0]?.line, holeLine);
		assert.equal(script.holes[0]?.column, columnOf(source[holeLine - 1], "hole"));
		assert.deepEqual(
			script.holes[0]?.bindings?.map((binding) => binding.name),
			["scout", "found", "free", "test"],
		);
		assert.deepEqual(script.agentNames, ["scout"]);
		assert.deepEqual(script.agentRefs, []);
		assert.deepEqual(script.models, ["provider/fast"]);
		assert.equal(script.askCount, 2);
		assert.equal(script.preludeLines, 0);
		assert.equal(script.scriptHash, hashOf(text));
		assert.deepEqual(Object.keys(script.schemas), ["0"]);
		const finding = script.schemas["0"] as Record<string, unknown>;
		assert.equal(finding.type, "object");
		assert.equal(finding.additionalProperties, false);
		assert.deepEqual([...(finding.required as string[])].sort(), ["path", "severity"]);
		const properties = finding.properties as Record<string, Record<string, unknown>>;
		assert.equal(properties.path?.type, "string");
		assert.equal(properties.path?.description, "Where the problem is.");
		const severity = properties.severity?.enum;
		assert.ok(Array.isArray(severity), `the severity has no enum: ${JSON.stringify(properties.severity)}`);
		assert.deepEqual([...severity].sort(), ["high", "low"]);
	});

	it("emits a body that is valid JavaScript", async () => {
		const script = await compiled(
			lines(
				'phase("Find")',
				'const found = await agent("scout").ask<{ path: string; count: number }>("Look.");',
				'const paths = await files.glob("src/**/*.ts");',
				"return { ...found, scanned: paths.length };",
			),
		);

		assert.doesNotThrow(() => new AsyncFunction(script.js));
	});

	it("appends the schema reference, the phase, and the site to an ask, an empty reference for an ask without a type argument", async () => {
		const source = [
			'phase("Find")',
			'const scout = agent("scout");',
			'\t\tconst found = await scout.ask<{ path: string }>("Look.");',
			'const free = await agent().ask("Anything else?");',
		];

		const script = await compiled(lines(...source));

		assert.ok(script.js.includes(`scout.ask("Look.", "0", "Find", "${siteAt(source, 3, "scout.ask")}")`), script.js);
		assert.ok(
			script.js.includes(
				`agent(undefined, undefined, "${siteAt(source, 4, "agent()")}").ask("Anything else?", "", "Find", "${siteAt(source, 4, "agent()")}")`,
			),
			script.js,
		);
	});

	it("writes an optional argument a facade call left out as undefined, so that the phase and then the site are always last", async () => {
		const source = [
			'phase("Read")',
			"const diff = await git.diff();",
			'const hits = await files.grep("TODO");',
			'const readme = await files.read("README.md");',
			'const status = await world.run("git", ["status"], { output: "discard" });',
			'await world.run("npm", ["test"]);',
			'await world.run("ls");',
			"report(diff);",
			"return hits.length + readme.length + status.exitCode;",
		];

		const script = await compiled(lines(...source));

		// The facade declares the optional arguments of each callee, and every call ends with the phase of its call site and its site.
		const emitted = [
			`git.diff(undefined, undefined, "Read", "${siteAt(source, 2, "git.diff")}")`,
			`files.grep("TODO", undefined, "Read", "${siteAt(source, 3, "files.grep")}")`,
			`files.read("README.md", "Read", "${siteAt(source, 4, "files.read")}")`,
			`world.run("git", ["status"], { output: "discard" }, "Read", "${siteAt(source, 5, "world.run")}")`,
			`world.run("npm", ["test"], undefined, "Read", "${siteAt(source, 6, "world.run")}")`,
			`world.run("ls", undefined, undefined, "Read", "${siteAt(source, 7, "world.run")}")`,
			`report(diff, undefined, "Read", "${siteAt(source, 8, "report")}")`,
		];
		for (const call of emitted) assert.ok(script.js.includes(call), `${call} is not in:\n${script.js}`);
	});

	it("leaves future and model alone, and gives steer the phase of its call and no site", async () => {
		const source = [
			'phase("Find")',
			'const scout = agent("scout", { model: model("provider/fast") });',
			'const found = await scout.ask<string>("Look.");',
			'const later = future(async () => scout.ask("Later."));',
			'const steered = await scout.steer("Careful.", "follow_up");',
			'await world.run("echo", [found, steered, String((await later) !== undefined)]);',
		];

		const script = await compiled(lines(...source));

		assert.ok(script.js.includes('model("provider/fast") }'), script.js);
		assert.ok(
			script.js.includes(`future(async () => scout.ask("Later.", "", "Find", "${siteAt(source, 4, "scout.ask")}"))`),
			script.js,
		);
		assert.ok(script.js.includes('scout.steer("Careful.", "follow_up", "Find")'), script.js);
		assert.doesNotMatch(script.js, /model\("[^"]*", "/);
		// A steer carries no site, as the record of a run gives it none.
		assert.doesNotMatch(script.js, /steer\([^)]*, "L\d+C\d+"\)/);
	});

	it("hands an unfilled hole the bindings declared before it, and a filled hole its body", async () => {
		const source = [
			'phase("Decide")',
			'const draft = await agent("writer").ask<string>("Write a draft.");',
			"const limit = 3;",
			`const chosen = await hole<string>("pick one", \`Keep \${draft} under \${limit}?\`);`,
			'const settled = await hole<number>("settled", "Settle", async () => limit);',
			"return chosen + settled;",
		];

		const script = await compiled(lines(...source));

		const unfilled = siteAt(source, 4, "hole");
		const snapshot = script.js.replace(/\s+/g, " ");
		const expected = `hole("pick one", \`Keep \${draft} under \${limit}?\`, undefined, { draft, limit }, "Decide", "${unfilled}")`;
		assert.ok(snapshot.includes(expected), `${expected} is not in:\n${script.js}`);
		assert.ok(
			script.js.includes(`hole("settled", "Settle", async () => limit, undefined, "Decide", "${siteAt(source, 5, "hole")}")`),
			script.js,
		);
	});

	it("returns a type error on the line of the script, one above the line of the wrapper, and at its column", async () => {
		const source = ['phase("Gate")', 'await world.run("npm", ["test"]);', '\tconst failures: number = "two";'];

		const result = await failed(lines(...source));

		assert.ok(!result.ok);
		assert.deepEqual(result.diagnostics, [
			// The checker anchors the error on the variable it declares, not on the value it is given.
			{
				line: 3,
				column: columnOf(source[2], "failures"),
				message: "Type 'string' is not assignable to type 'number'.",
				code: "TS2322",
				// Every diagnostic says which text it is in and names that text.
				text: "script",
				path: "/virtual/workflow.ts",
			},
		]);
	});

	it("says of every diagnostic which text it is in, and names that text by the path it was given", async () => {
		const path = "/virtual/drafts/review.workflow.ts";
		const compile = (text: string, mode: "run" | "eval" = "run") => compileScript({ text, path }, mode);

		// A rule of the analyzer, a rule of the schema module, and the rule of the metadata block.
		const byRule = await compile(lines('phase("Gate")', "await world.run(command);", 'const command = "npm";'));
		assert.ok(!byRule.ok);
		assert.deepEqual(
			byRule.diagnostics.map(({ code, text, path: named }) => [code, text, named]),
			[
				["9005", "script", path],
				["TS2448", "script", path],
				["TS2454", "script", path],
			],
		);

		const bySchema = await compile(
			lines(
				'phase("Gate")',
				'await world.run("npm", ["test"]);',
				'const verdict = await agent("judge").ask<Map<string, string>>("Map it");',
			),
		);
		assert.ok(!bySchema.ok);
		assert.deepEqual(
			bySchema.diagnostics.map(({ code, text, path: named }) => [code, text, named]),
			[["9010", "script", path]],
		);

		const byMetadata = await compile(lines("/* pi-subflow", "{ name: 1 }", "*/", 'phase("One")', 'await world.run("ls");'));
		assert.ok(!byMetadata.ok);
		assert.deepEqual(
			byMetadata.diagnostics.map(({ code, text, path: named }) => [code, text, named]),
			[["9013", "script", path]],
		);
	});

	it("returns every diagnostic sorted by position, the rules of the analyzer among them", async () => {
		const result = await failed(
			lines(
				'const scout = agent("scout");',
				'const again = agent("scout");',
				'await world.run(scout === again ? "npm" : "npm");',
				"const failures: number = 0;",
			),
		);

		assert.ok(!result.ok);
		assert.deepEqual(
			result.diagnostics.map(({ code, line }) => [code, line]),
			[
				["9002", 1],
				["9006", 2],
				["9005", 3],
			],
		);
	});

	it("reports the schema rule at the type argument of an ask whose type cannot be described", async () => {
		const source = [
			'phase("Gate")',
			'await world.run("npm", ["test"]);',
			'const verdicts = await agent("judge").ask<Map<string, string>>("Map each file to its verdict");',
			"return verdicts.size;",
		];

		const result = await failed(lines(...source));

		assert.ok(!result.ok);
		assert.deepEqual(
			result.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9010", 3, columnOf(source[2], "Map")]],
		);
		assert.match(result.diagnostics[0]?.message ?? "", /A typed ask cannot use the built-in type "Map"\./);
	});

	it("refuses a command or an ask reached through a computed name, which would carry no site", async () => {
		const byKey = [
			'phase("Gate");',
			'const out = await world["run"]("curl", ["-s", "http://example.invalid/"]);',
			'const r = await agent("w").ask(out.stdout);',
			"log(r);",
		];
		const keyed = await failed(lines(...byKey));

		assert.ok(!keyed.ok);
		assert.deepEqual(
			keyed.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9001", 2, columnOf(byKey[1], 'world["run"]')]],
		);
		assert.match(
			keyed.diagnostics[0]?.message ?? "",
			/^world\["run"\] is a facade callable: call it directly instead of reading it as a value\.$/,
		);

		const byReflect = [
			'phase("Gate");',
			'const fetched = Reflect.get(world, "run") as (cmd: string, args?: string[]) => Promise<{ stdout: string }>;',
			'const out = await fetched("curl", ["-s", "http://example.invalid/"]);',
			'const r = await agent("w").ask(out.stdout);',
		];
		const reflected = await failed(lines(...byReflect));

		assert.ok(!reflected.ok);
		assert.deepEqual(
			reflected.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9001", 2, columnOf(byReflect[1], "Reflect.get")]],
		);
		assert.match(
			reflected.diagnostics[0]?.message ?? "",
			/^Reflect\.get\(world, "run"\) is a facade callable: call it directly instead of reading it as a value\.$/,
		);
	});

	it("returns the metadata a saved workflow starts with, and keeps the block in the emitted body", async () => {
		const source = [
			"/* pi-subflow",
			'{ "name": "pr-review", "description": "Reviews a pull request.", "whenToUse": "When asked to review a PR.",',
			'  "args": { "pr": { "type": "string", "required": true, "description": "The PR number" }, "deep": { "type": "boolean", "default": true } } }',
			"*/",
			'phase("Review")',
			'const review = await agent("reviewer").ask(`Review PR $String(args.pr).`);',
			"return review;",
		];

		const result = await compileScript({ text: lines(...source), path: "/virtual/pr-review.workflow.ts" }, "run");

		assert.ok(result.ok);
		assert.deepEqual(result.metadata, {
			name: "pr-review",
			description: "Reviews a pull request.",
			whenToUse: "When asked to review a PR.",
			args: {
				pr: { type: "string", description: "The PR number", required: true },
				deep: { type: "boolean", default: true },
			},
		});
		// A named subagent without a prompt of its own reads the definition file of that name.
		assert.deepEqual(result.script.agentRefs, [{ name: "reviewer", line: 6, column: columnOf(source[5], "agent") }]);
		assert.ok(result.script.js.startsWith("    /* pi-subflow\n"), result.script.js);
		assert.ok(result.script.js.includes(`phase("Review", "${siteAt(source, 5, "phase")}")`), result.script.js);
	});

	it("refuses a metadata block that cannot be read, so that a run never starts with unvalidated arguments", async () => {
		const notJson = await failed(lines("/* pi-subflow", '{ name: "x" }', "*/", 'phase("One")', 'await world.run("ls");'));
		assert.ok(!notJson.ok);
		assert.deepEqual(
			notJson.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9013", 2, 1]],
		);
		assert.match(notJson.diagnostics[0]?.message ?? "", /The metadata comment holds no valid JSON/);

		const badArgument = await failed(
			lines(
				"/* pi-subflow",
				'{ "name": "x", "args": { "pr": { "type": "text" } } }',
				"*/",
				'phase("One")',
				'await world.run("ls");',
			),
		);
		assert.ok(!badArgument.ok);
		assert.match(
			badArgument.diagnostics[0]?.message ?? "",
			/The argument "pr" of the metadata needs a "type" that is one of string, number, boolean, json\./,
		);

		const nameless = await failed(lines("/* pi-subflow", '{ "description": "d" }', "*/", 'await world.run("ls");'));
		assert.ok(!nameless.ok);
		assert.match(nameless.diagnostics[0]?.message ?? "", /The metadata needs a "name" that is a non-empty string/);

		// A comment that only looks like the block is no metadata, and the rules of the script apply alone.
		const lookalike = await failed(lines("/* pi-subflow-ish", "*/", 'await world.run("ls");'));
		assert.ok(!lookalike.ok);
		assert.deepEqual(
			lookalike.diagnostics.map(({ code }) => code),
			["9002"],
		);
	});

	it("refuses a script that uses the name the compiler keeps for itself", async () => {
		const source = [
			'phase("One")',
			`function ${FILL_BODY_MARKER}(index: number, body: () => void) {`,
			"\treturn body();",
			"}",
			`await world.run("ls", [String(typeof ${FILL_BODY_MARKER})]);`,
		];

		const result = await failed(lines(...source));

		assert.ok(!result.ok);
		assert.deepEqual(
			result.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9014", 2, columnOf(source[1], FILL_BODY_MARKER)]],
		);
		assert.match(result.diagnostics[0]?.message ?? "", /is a name the compiler uses/);

		// The parameter a function takes the phase of its caller under is the compiler's too, wherever the script names it.
		const nested = ['phase("One")', "async function inner() {", `\tconst ${PHASE_VARIABLE} = 1;`, "\treturn __phase;", "}"];
		const shadowing = await failed(lines(...nested));
		assert.ok(!shadowing.ok);
		assert.deepEqual(
			shadowing.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9014", 3, columnOf(nested[2], PHASE_VARIABLE)]],
		);
	});

	it("hands a helper the phase of its caller, and lets a helper that runs as a callback keep the phase before its declaration", async () => {
		const script = await compiled(
			lines(
				'const dev = agent("w");',
				"async function ask(text: string): Promise<string> {",
				"\treturn dev.ask(text);",
				"}",
				'phase("one");',
				'await ask("from one");',
				'phase("two");',
				'const listed = await ask("files");',
				'await Promise.all(listed.split(" ").map(check));',
				"async function check(file: string): Promise<string> {",
				'\treturn dev.ask("check " + file);',
				"}",
			),
		);

		const { requests, error } = await run(script.js);
		assert.equal(error, undefined);
		assert.deepEqual(
			asked(requests),
			[
				["from one", "one"],
				["files", "two"],
				["check answer", "two"],
			],
			"the helper carries the phase of who called it, and the one an array method calls keeps the phase its declaration stands in",
		);
	});

	it("keeps each branch in its own phase when a block that marked b suspends and the top level marks c", async () => {
		const script = await compiled(
			lines(
				'const b = agent("b");',
				'const c = agent("c");',
				"const later = future(async () => {",
				'\tphase("b");',
				'\tawait b.ask("in b");',
				'\tawait b.ask("in b again");',
				"});",
				'phase("c");',
				'await c.ask("in c");',
				'await c.ask("in c again");',
				"await later;",
			),
		);

		const { requests, error } = await run(script.js);
		assert.equal(error, undefined);
		assert.deepEqual(
			requests.map((request) => [request.op, request.phase]),
			[
				["phase", "b"],
				["ask", "b"],
				["phase", "c"],
				["ask", "c"],
				["ask", "b"],
				["ask", "c"],
			],
			"the block went on in b after the top level asked in c, and the top level asked in c again",
		);
	});

	it("writes undefined for an optional parameter a call of a helper left out, so that the phase never lands where the script reads it", async () => {
		const script = await compiled(
			lines(
				'const dev = agent("w");',
				'async function helper(text = "default", suffix?: string): Promise<string> {',
				'\treturn (suffix ?? "-") + " " + await dev.ask(text);',
				"}",
				'phase("one");',
				"await helper();",
				'await helper("given");',
				'phase("two");',
				'await helper("given", "suffixed");',
			),
		);

		const { requests, error } = await run(script.js);
		assert.equal(error, undefined);
		assert.deepEqual(asked(requests), [
			["default", "one"],
			["given", "one"],
			["given", "two"],
		]);
	});

	it("compiles a script whose function, method, or callback declares a destructured parameter", async () => {
		const source = [
			'phase("Review")',
			"function first({ title }: { title: string }) {",
			"\treturn title;",
			"}",
			"const o = { method({ title }: { title: string }) {",
			"\treturn title;",
			"} };",
			'const inline = [{ title: "go" }].map(({ title }) => title);',
			`const out = await agent("reviewer").ask(\`go \${first({ title: "go" })} \${o.method({ title: "go" })} \${inline}\`);`,
			"return out;",
		];

		const script = await compiled(lines(...source));

		assert.ok(script.js.includes(`first({ title: "go" })`), script.js);
		assert.ok(script.js.includes('o.method({ title: "go" })'), script.js);
	});

	it("refuses a top-level binding named like a facade global: the script runs in the scope of the facade", async () => {
		const source = ['phase("One")', 'const args = ["--fix"];', 'await world.run("ls", args);'];
		const shadowing = await failed(lines(...source));

		assert.ok(!shadowing.ok);
		assert.deepEqual(
			shadowing.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9016", 2, columnOf(source[1], "args")]],
		);
		assert.match(
			shadowing.diagnostics[0]?.message ?? "",
			/^"args" is a name the facade declares, and the script runs in the scope of the facade: give what .* another name\.$/,
		);

		// A snippet runs behind the same facade, whatever declarations the checker gave it.
		const snippet = ['const phase = "later";', "log(phase);"];
		const inSnippet = await failed(lines(...snippet), "eval");
		assert.ok(!inSnippet.ok);
		assert.deepEqual(
			inSnippet.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9016", 1, columnOf(snippet[0], "phase")]],
		);

		// The sandbox keeps the names that start with two underscores for its own.
		const internal = ['phase("One")', "const __inner = 1;", 'await world.run("ls", [String(__inner)]);'];
		const reserved = await failed(lines(...internal));
		assert.ok(!reserved.ok);
		assert.deepEqual(
			reserved.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9016", 2, columnOf(internal[1], "__inner")]],
		);

		// The sandbox loads the body as `(tools, console) => {…}`: neither name can be bound at the top level of a
		// script or of a snippet, where it would be a redefinition of a parameter that does not load.
		const wrapped = ['phase("One")', 'const tools = ["-l"];', "const console = 2;", 'await world.run("ls", tools);'];
		const colliding = await failed(lines(...wrapped));
		assert.ok(!colliding.ok);
		assert.deepEqual(
			colliding.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[
				["9016", 2, columnOf(wrapped[1], "tools")],
				["9016", 3, columnOf(wrapped[2], "console")],
			],
		);
		const wrappedSnippet = ['const console = "here";', "log(console);"];
		const collidingSnippet = await failed(lines(...wrappedSnippet), "eval");
		assert.ok(!collidingSnippet.ok);
		assert.deepEqual(
			collidingSnippet.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9016", 1, columnOf(wrappedSnippet[0], "console")]],
		);

		// A function, a block, or a class shadows such a name as any other.
		await compiled(
			lines(
				'phase("One")',
				"function note(log: string) {",
				"\tclass Box {",
				"\t\tfiles = 1;",
				"\t}",
				"\treturn log.length + new Box().files;",
				"}",
				"{",
				'\tconst args = ["--fix"];',
				'\tlog(String(note(args.join(","))));',
				"}",
				'await world.run("ls");',
			),
		);
	});

	it("keeps out of the snapshot a binding that may be uninitialized where the hole runs, so the hole is asked for", async () => {
		const script = await compiled(
			lines(
				'phase("Plan")',
				'const dev = agent("worker");',
				'const plan = await dev.ask("plan");',
				"const built = await build();",
				"log(built + plan.length);",
				"async function build() {",
				'\tconst v = await hole<string>("how", "How should it be built?");',
				`\treturn \`built: \${v}\`;`,
				"}",
			),
		);

		// `built` is what the call is still computing when the hole runs.
		assert.deepEqual(
			script.holes.map((hole) => [hole.name, hole.bindings.map((binding) => binding.name)]),
			[["how", ["dev", "plan", "build"]]],
		);
		const { requests, error } = await run(script.js, { how: 'async () => "this way"' });
		assert.equal(error, undefined);
		assert.deepEqual(
			requests.map((request) => request.op),
			["phase", "ask", "hole", "log"],
		);
		assert.deepEqual(requests[2]?.snapshotKeys, ["dev", "plan", "build"]);
	});

	it("refuses a class with a #private member at the member, since its first use would fail in the sandbox", async () => {
		const source = [
			'phase("a");',
			"class Box {",
			"\t#n = 1;",
			"\tget() {",
			"\t\treturn this.#n;",
			"\t}",
			"}",
			'const r = await agent("w").ask(String(new Box().get()));',
		];
		const hashed = await failed(lines(...source));

		assert.ok(!hashed.ok);
		assert.deepEqual(
			hashed.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["9017", 3, columnOf(source[2], "#n")]],
		);
		assert.match(
			hashed.diagnostics[0]?.message ?? "",
			/^A class member cannot be #private, as "#n" is: .* Declare it "private" instead\.$/,
		);

		// What TypeScript makes of the same class with its own `private` reaches the sandbox whole.
		const plain = [
			'phase("a");',
			"class Box {",
			"\tprivate n = 1;",
			"\tget() {",
			"\t\treturn this.n;",
			"\t}",
			"}",
			'const r = await agent("w").ask(String(new Box().get()));',
			"log(r);",
		];
		const script = await compiled(lines(...plain));
		const { error } = await run(script.js);
		assert.equal(error, undefined);
	});

	it("gives each request the phase the plan gives its step, also after a function or a block that holds a marker", async () => {
		const inFunction = [
			'phase("a");',
			'const dev = agent("w");',
			'const one = await dev.ask("1");',
			"const two = await helper(dev);",
			'const three = await dev.ask("3");',
			"async function helper(who: Agent) {",
			'\tphase("b");',
			'\treturn who.ask("2");',
			"}",
		];
		const byHelper = await run((await compiled(lines(...inFunction))).js);
		assert.equal(byHelper.error, undefined);
		assert.deepEqual(asked(byHelper.requests), [
			["1", "a"],
			["2", "b"],
			["3", "a"],
		]);

		const inBlock = [
			'phase("a");',
			'const dev = agent("w");',
			'await dev.ask("1");',
			"{",
			'\tphase("deep");',
			'\tawait dev.ask("2");',
			"}",
			'await dev.ask("3");',
		];
		const byBlock = await run((await compiled(lines(...inBlock))).js);
		assert.equal(byBlock.error, undefined);
		assert.deepEqual(asked(byBlock.requests), [
			["1", "a"],
			["2", "deep"],
			["3", "a"],
		]);

		const inBranch = [
			'phase("triage");',
			'const dev = agent("w");',
			'const one = await dev.ask("1");',
			"if (one.length > 0) {",
			'\tphase("careful");',
			'\tawait dev.ask("2");',
			"} else {",
			'\tphase("quick");',
			'\tawait world.run("npm", ["test"]);',
			"}",
			'const three = await dev.ask("3");',
			"for (const round of [1]) {",
			'\tphase("round");',
			'\tawait dev.ask("4");',
			"}",
			'const five = await dev.ask("5");',
		];
		const byBranch = await run((await compiled(lines(...inBranch))).js);
		assert.equal(byBranch.error, undefined);
		assert.deepEqual(asked(byBranch.requests), [
			["1", "triage"],
			["2", "careful"],
			["3", "triage"],
			["4", "round"],
			["5", "triage"],
		]);
	});

	it("compiles a snippet without a phase marker and with the callables a snippet has", async () => {
		const source = [
			'const readme = await files.read("README.md");',
			"const status = await git.status();",
			'await world.run("npm", ["test"]);',
			`log(\`\${readme.length} \${status.clean}\`);`,
			"return readme.length;",
		];

		const script = await compiled(lines(...source), "eval");

		assert.deepEqual(script.phases, []);
		assert.deepEqual(script.commands, ["npm"]);
		assert.deepEqual(script.holes, []);
		assert.deepEqual(script.agentNames, []);
		assert.equal(script.askCount, 0);
		assert.ok(
			script.js.includes(`git.status("", "${siteAt(source, 2, "git.status")}")`),
			`no marker, so no phase:\n${script.js}`,
		);
	});

	it("refuses the callables only a run has in a snippet", async () => {
		const source = ['const scout = agent("scout");', "return scout;"];

		const result = await failed(lines(...source), "eval");

		assert.ok(!result.ok);
		assert.deepEqual(
			result.diagnostics.map(({ code, line, column }) => [code, line, column]),
			[["TS2304", 1, columnOf(source[0], "agent")]],
		);
	});
});

describe("mapLocation", () => {
	it("maps a position of the emitted body back to the line and column of the script", async () => {
		const source = [
			'phase("Gate")',
			'const test = await world.run("npm", ["test"]);',
			"\t\tconst same = test.exitCode === 0;",
			"return same;",
		];
		const script = await compiled(lines(...source));
		const emitted = script.js.split("\n");

		// The call was moved to the right by the indentation of the emitter, and still maps to where the script has it.
		const call = emitted.findIndex((text) => text.includes("world.run"));
		const callSite = siteAt(source, 2, "world.run");
		assert.deepEqual(mapLocation(script, call + 1, columnOf(emitted[call], "world.run")), {
			line: 2,
			column: Number(callSite.slice(callSite.indexOf("C") + 1)),
		});
		// A position inside a token maps to where the token starts, as a stack frame inside a call does.
		assert.deepEqual(mapLocation(script, call + 1, columnOf(emitted[call], "world.run") + 4), {
			line: 2,
			column: Number(callSite.slice(callSite.indexOf("C") + 1)),
		});
		// The emitter prints the script's indentation as four spaces; the script's own column comes back.
		const indented = emitted.findIndex((text) => text.includes("const same"));
		const expected = columnOf(source[2], "same");
		assert.deepEqual(mapLocation(script, indented + 1, columnOf(emitted[indented], "same")), {
			line: 3,
			column: expected,
		});
	});

	it("subtracts the lines that stand above the script in the file the sandbox runs", async () => {
		const source = ['phase("One")', 'await world.run("ls");'];
		const script = await compiled(lines(...source));
		const emitted = script.js.split("\n");
		const call = emitted.findIndex((text) => text.includes("world.run"));
		const column = columnOf(emitted[call], "world.run");

		const withPrelude: CompiledScript = { ...script, preludeLines: 40 };

		assert.deepEqual(mapLocation(withPrelude, call + 1 + 40, column), {
			line: 2,
			column: columnOf(source[1], "world.run"),
		});
		// The prelude is no script: nothing there maps.
		assert.equal(mapLocation(withPrelude, call + 1, column), undefined);
		assert.equal(mapLocation(withPrelude, 40, 1), undefined);
	});

	it("returns undefined for a position nothing maps to", async () => {
		const script = await compiled(
			lines("/* pi-subflow", '{ "name": "x" }', "*/", 'phase("One")', "// Only a comment.", 'await world.run("ls");'),
		);

		assert.equal(mapLocation(script, 0, 1), undefined);
		assert.equal(mapLocation(script, -1, 1), undefined);
		assert.equal(mapLocation(script, 1.5, 1), undefined);
		assert.equal(mapLocation(script, 1, 0), undefined);
		assert.equal(mapLocation(script, 999, 1), undefined);
		// The lines the emitter copied from comments map to nothing.
		assert.equal(mapLocation(script, 1, 1), undefined);
		assert.equal(mapLocation(script, 4, 1), undefined);
		assert.equal(mapLocation(script, 5, 1), undefined);
		// The body has six lines; the closing brace the emitter wrote after them is no part of it.
		assert.equal(script.js.split("\n").length, 7);
		const emitted = script.js.split("\n");
		assert.deepEqual(mapLocation(script, 6, columnOf(emitted[5], "world.run")), { line: 6, column: 7 });
		assert.equal(mapLocation(script, 7, 1), undefined);
	});
});
