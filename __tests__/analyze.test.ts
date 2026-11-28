import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import ts from "typescript";

import { type Analysis, analyzeScript, classifyFacadeCall, type FacadeCallKind } from "../compiler/analyze.ts";

const SCRIPT_PATH = "/virtual/workflow.ts";
const WORKFLOW_FACADE_PATH = "/virtual/facade.d.ts";
const SNIPPET_FACADE_PATH = "/virtual/facade.eval.d.ts";
const WRAPPER_HEAD = "async function __workflow() {\n";

const require = createRequire(import.meta.url);
const TYPESCRIPT_LIB = join(dirname(require.resolve("typescript/package.json")), "lib");

/** The callables a snippet shares with a workflow script. */
const SHARED_FACADE = `
declare class ModelRef {
	private constructor();
	private readonly modelRef: never;
}
declare function model(id: string): ModelRef;
declare const args: Readonly<Record<string, unknown>>;
declare const run: { readonly id: string };
declare function log(message: string): void;
declare const files: {
	glob(pattern: string): Promise<string[]>;
	read(path: string): Promise<string>;
	grep(pattern: string, glob?: string): Promise<{ path: string; line: number; text: string }[]>;
};
declare const git: {
	changedFiles(base?: string): Promise<string[]>;
	diff(base?: string, path?: string): Promise<string>;
	status(): Promise<{ clean: boolean }>;
	log(count?: number): Promise<{ hash: string; subject: string }[]>;
};
declare const world: {
	run(cmd: string, args?: string[], opts?: { timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
};
declare interface Channel<T> extends AsyncIterable<T> {
	send(item: T): void;
	close(): void;
}
declare function channel<T>(name?: string): Channel<T>;
declare function future<T>(body: () => Promise<T>): Promise<T>;
`;

/** The callables only a workflow script has; the snippet facade leaves them out. */
const WORKFLOW_ONLY_FACADE = `
declare interface AgentPersona {
	system?: string;
	model?: string | ModelRef;
	mcp?: boolean;
	maxToolCalls?: number;
	worktree?: boolean;
}
declare interface Agent {
	ask<T = string>(instructions: string): Promise<T>;
	steer(message: string, mode?: "steer" | "follow_up"): Promise<"delivered" | "queued" | "missed">;
}
declare function agent(name?: string, persona?: string | AgentPersona): Agent;
declare function report(item: unknown, artifactId?: string): void;
declare function phase(name: string): void;
declare interface ArtifactOptions {
	title?: string;
	description?: string;
	primary?: boolean;
}
declare interface ArtifactField {
	field: string;
	label?: string;
	unit?: string;
}
declare interface ChartSpec extends ArtifactOptions {
	x: ArtifactField;
	y: ArtifactField | ArtifactField[];
}
declare interface TableSpec extends ArtifactOptions {
	columns: ArtifactField[];
}
declare interface MetricsSpec extends ArtifactOptions {
	metrics: ArtifactField[];
}
declare interface BoardSpec extends ArtifactOptions {
	key: string;
	status: string;
	columns: string[];
}
declare const artifact: {
	file(id: string, path: string, opts?: ArtifactOptions): Promise<{ id: string; version: number }>;
	markdown(id: string, content: string, opts?: ArtifactOptions): Promise<{ id: string; version: number }>;
	chart(id: string, spec: ChartSpec): void;
	table(id: string, spec: TableSpec): void;
	metrics(id: string, spec: MetricsSpec): void;
	board(id: string, spec: BoardSpec): void;
};
declare function hole<T>(name: string, prompt?: string): Promise<T>;
declare function hole<T>(name: string, prompt: string, body: () => Promise<T>): Promise<T>;
`;

interface Compiled {
	readonly program: ts.Program;
	readonly sourceFile: ts.SourceFile;
	readonly checker: ts.TypeChecker;
	readonly facadePath: string;
}

/** Joins script lines; a line that needs indentation carries its own tabs so columns stay easy to count. */
function lines(...script: string[]): string {
	return script.join("\n");
}

/** Builds the program a script compiles in: the wrapped script and the facade it is checked against, both in memory. */
function compile(script: string, mode: "run" | "eval" = "run"): Compiled {
	const facadePath = mode === "run" ? WORKFLOW_FACADE_PATH : SNIPPET_FACADE_PATH;
	const files = new Map<string, string>([
		[SCRIPT_PATH, `${WRAPPER_HEAD}${script}\n}`],
		[facadePath, mode === "run" ? `${SHARED_FACADE}${WORKFLOW_ONLY_FACADE}` : SHARED_FACADE],
	]);
	const options: ts.CompilerOptions = {
		strict: true,
		noEmit: true,
		target: ts.ScriptTarget.ES2020,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		lib: ["lib.es2022.d.ts"],
		types: [],
		skipLibCheck: true,
	};
	const host: ts.CompilerHost = {
		getSourceFile: (fileName, languageVersionOrOptions) => {
			const text = files.get(fileName) ?? ts.sys.readFile(fileName);
			return text === undefined ? undefined : ts.createSourceFile(fileName, text, languageVersionOrOptions);
		},
		getDefaultLibFileName: () => join(TYPESCRIPT_LIB, "lib.es2022.d.ts"),
		getDefaultLibLocation: () => TYPESCRIPT_LIB,
		writeFile: () => {},
		getCurrentDirectory: () => "/virtual",
		getDirectories: () => [],
		fileExists: (fileName) => files.has(fileName) || ts.sys.fileExists(fileName),
		readFile: (fileName) => files.get(fileName) ?? ts.sys.readFile(fileName),
		getCanonicalFileName: (fileName) => fileName,
		useCaseSensitiveFileNames: () => true,
		getNewLine: () => "\n",
	};
	// The facade is ambient and nothing references it, so it has to be a root of the program.
	const program = ts.createProgram([facadePath, SCRIPT_PATH], options, host);
	const sourceFile = program.getSourceFile(SCRIPT_PATH);
	assert.ok(sourceFile, "the script is part of the program");
	return { program, sourceFile, checker: program.getTypeChecker(), facadePath };
}

function analyze(script: string, mode: "run" | "eval" = "run", reserved?: ReadonlySet<string>): Analysis {
	const { checker, sourceFile, facadePath } = compile(script, mode);
	return analyzeScript(sourceFile, checker, facadePath, mode, reserved ?? new Set());
}

/** Analyzes a script that passes both the checker and the analyzer. */
function clean(script: string, reserved?: ReadonlySet<string>): Analysis {
	const { program, sourceFile } = compile(script);
	const errors = ts
		.getPreEmitDiagnostics(program, sourceFile)
		.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
	assert.deepEqual(errors, []);
	const analysis = analyze(script, "run", reserved);
	assert.deepEqual(analysis.diagnostics, []);
	return analysis;
}

/** The names of the bindings the first hole of an analysis sees. */
function names(analysis: Analysis): (string | undefined)[] {
	assert.equal(analysis.holes.length, 1, "the script has exactly one unfilled hole");
	return analysis.holes[0]?.bindings.map((binding) => binding.name) ?? [];
}

/** The 1-based column of the first `text` on line `line` of a script, counted from one; the assertion says when there is none. */
function columnIn(script: readonly string[], line: number, text: string): number {
	const at = script[line - 1]?.indexOf(text) ?? -1;
	assert.ok(at >= 0, `line ${line} of the script has no ${text}: ${script[line - 1]}`);
	return at + 1;
}

/** The [code, line, column] of every diagnostic, in the order the analyzer sorted them. */
function positions(analysis: Analysis): (string | number)[][] {
	return analysis.diagnostics.map(({ code, line, column }) => [code, line, column]);
}

/** What classifyFacadeCall says about every call in a script, by the text of its callee. */
function kindsByCallee(script: string): Map<string, FacadeCallKind | undefined> {
	const { checker, sourceFile, facadePath } = compile(script);
	const kinds = new Map<string, FacadeCallKind | undefined>();
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node)) kinds.set(node.expression.getText(sourceFile), classifyFacadeCall(node, checker, facadePath));
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return kinds;
}

/**
 * What the analysis says of every call and every `for await` over a channel in a script, in source
 * order: the call, the phases the plan gives it, whether it reads what its function was handed,
 * and how the function it calls takes the phase.
 */
function phasesOfCalls(script: string, mode: "run" | "eval" = "run"): (string | boolean | undefined)[][] {
	const { checker, sourceFile, facadePath } = compile(script, mode);
	const analysis = analyzeScript(sourceFile, checker, facadePath, mode, new Set());
	const found: (string | boolean | undefined)[][] = [];
	const visit = (node: ts.Node): void => {
		const phase = analysis.callPhases.get(node);
		if (phase !== undefined) {
			found.push([
				ts.isForOfStatement(node) ? "for await" : node.getText(sourceFile),
				phase.names.join("|"),
				phase.inherited,
				// How the function the call hands its phase to takes it, when it calls one that takes it.
				phase.callee === undefined ? undefined : analysis.phaseFunctions.get(phase.callee)?.how,
			]);
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return found;
}

/**
 * The functions that take the phase of their caller, in source order: their name, how they take
 * it, and the phase they keep when no caller hands them one.
 */
function phasesOfFunctions(script: string): (string | undefined)[][] {
	const { checker, sourceFile, facadePath } = compile(script);
	const analysis = analyzeScript(sourceFile, checker, facadePath, "run", new Set());
	const nameOf = (node: ts.Node): string | undefined => {
		for (let current = node; current !== undefined && !ts.isSourceFile(current); current = current.parent) {
			const name = (current as ts.NamedDeclaration).name;
			if (name !== undefined && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name))) return name.text;
		}
		return undefined;
	};
	return [...analysis.phaseFunctions].map(([node, given]) => [nameOf(node), given.how, given.fallback]);
}

describe("classifyFacadeCall", () => {
	it("names the facade callable each kind of call invokes", () => {
		const kinds = kindsByCallee(
			lines(
				'const dev = agent("dev");',
				'dev.ask("Review");',
				'dev.steer("Focus on the diff");',
				'phase("plan");',
				'log("Starting");',
				'report({ ok: true }, "trend");',
				'artifact.markdown("summary", "text");',
				'artifact.chart("trend", { x: { field: "x" }, y: { field: "y" } });',
				'files.read("README.md");',
				"git.status();",
				'world.run("npm", ["test"]);',
				'hole<string>("gap", "Fill it");',
				'channel<number>("results");',
				"future(async () => 1);",
				'model("acme/fast");',
			),
		);

		assert.deepEqual(
			[...kinds],
			[
				["agent", "agent"],
				["dev.ask", "ask"],
				["dev.steer", "steer"],
				["phase", "phase"],
				["log", "log"],
				["report", "report"],
				["artifact.markdown", "artifact.markdown"],
				["artifact.chart", "artifact.chart"],
				["files.read", "files"],
				["git.status", "git"],
				["world.run", "world.run"],
				["hole", "hole"],
				["channel", "channel"],
				["future", "future"],
				["model", "model"],
			],
		);
	});

	it("names the methods of a channel, every event of which makes a request", () => {
		const kinds = kindsByCallee(lines('const results = channel<number>("results");', "results.send(1);", "results.close();"));

		assert.equal(kinds.get("results.send"), "send");
		assert.equal(kinds.get("results.close"), "close");
	});

	it("leaves a same-named method of a script class, and a script binding, alone", () => {
		const kinds = kindsByCallee(
			lines(
				"class Fake {",
				"\task(instructions: string) {",
				"\t\treturn instructions.length;",
				"\t}",
				"\tsend(item: number) {",
				"\t\treturn item;",
				"\t}",
				"}",
				"const log = (message: string) => message.length;",
				"const fake = new Fake();",
				'const results = channel<number>("results");',
				'fake.ask("Review");',
				'log("Starting");',
				"fake.send(1);",
				"void results;",
			),
		);

		assert.equal(kinds.get("fake.ask"), undefined);
		assert.equal(kinds.get("log"), undefined);
		assert.equal(kinds.get("fake.send"), undefined);
	});
});

describe("analyzeScript rules", () => {
	it("reports 9001 at each facade callable that is read as a value", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				"const spawn = agent;",
				'const dev = agent("dev");',
				"const doAsk = dev.ask;",
				"const read = files.read;",
				'const results = channel<number>("results");',
				"const send = results.send;",
				'await dev.ask("Plan it");',
			),
		);

		assert.deepEqual(positions(analysis), [
			["9001", 2, 15],
			["9001", 4, 15],
			["9001", 5, 14],
			["9001", 7, 14],
		]);
	});

	it("reports 9001 at a facade callable that is taken by destructuring, and none from a script's own object", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const scout = agent("scout");',
				'const results = channel<number>("results");',
				"const { read } = files;",
				"const { ask } = scout;",
				"const { send: push } = results;",
				"const { answer } = { answer: 1 };",
				'await read("README.md");',
				'await scout.ask("Plan it");',
			),
		);

		assert.deepEqual(positions(analysis), [
			["9001", 4, 9],
			["9001", 5, 9],
			["9001", 6, 9],
		]);
	});

	it("reports 9001 at a facade callable that a destructured parameter reads, in any kind of function", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				"function byDeclaration({ read }: typeof files) {",
				'\treturn read("README.md");',
				"}",
				'const byArrow = ({ read }: typeof files) => read("README.md");',
				"class Holder {",
				"\tbyMethod({ read }: typeof files) {",
				'\t\treturn read("README.md");',
				"\t}",
				"}",
				"const byCallback = [{ read: 1 }].map(({ read }) => read);",
				"function own({ read }: { read: (path: string) => string }) {",
				'\treturn read("README.md");',
				"}",
				"const byName = own({ read: (path) => path });",
				'await agent("dev").ask("Plan it");',
			),
		);

		// A member of a type the script declares itself is left alone, wherever the pattern stands.
		assert.deepEqual(positions(analysis), [
			["9001", 2, 26],
			["9001", 5, 20],
			["9001", 7, 13],
		]);
	});

	it("reports 9001 at a facade callable reached through a computed access or through Reflect.get", () => {
		const source = [
			'phase("plan");',
			'const dev = agent("dev");',
			'const results = channel<number>("results");',
			'const name = "ask";',
			'const run = await world["run"]("npm", ["test"]);',
			'const paths = await files["glob"]("**");',
			'const hits = results["send"](1);',
			'const read = Reflect.get(files, "read");',
			"const any = Reflect.get(dev, name);",
			'const copy = Reflect.get({ read: 1 }, "read");',
			'await dev.ask("Plan it");',
		];
		const analysis = analyze(lines(...source));

		assert.deepEqual(positions(analysis), [
			["9001", 5, columnIn(source, 5, 'world["run"]')],
			["9001", 6, columnIn(source, 6, 'files["glob"]')],
			["9001", 7, columnIn(source, 7, 'results["send"]')],
			["9001", 8, columnIn(source, 8, "Reflect.get")],
			["9001", 9, columnIn(source, 9, "Reflect.get")],
		]);
		const messages = analysis.diagnostics.map((diagnostic) => diagnostic.message);
		assert.match(messages[0] ?? "", /^world\["run"\] is a facade callable: call it directly instead of reading it as a value\.$/);
		assert.match(messages[3] ?? "", /^Reflect\.get\(files, "read"\) is a facade callable: /);
		assert.match(
			messages[4] ?? "",
			/^Reflect\.get\(dev, name\) can read the facade callable "ask", "steer": call .* as dev\.ask\(…\)\.$/,
		);
	});

	it("reports 9001 at a facade callable that a rest element, a spread, or a destructuring assignment hands out", () => {
		const source = [
			'phase("plan");',
			'const dev = agent("dev");',
			"const { ...rest } = files;",
			"const copied = { ...dev };",
			"const merged = { ...{ read: 1 } };",
			"let read: unknown;",
			"({ read } = files);",
			"const box = {} as { nested: typeof files };",
			"({ nested: { read } } = box);",
			"({ nested: { read } } = {} as { nested: { read: number } });",
			'await dev.ask("Plan it");',
		];
		const analysis = analyze(lines(...source));

		assert.deepEqual(positions(analysis), [
			["9001", 3, columnIn(source, 3, "...rest")],
			["9001", 4, columnIn(source, 4, "...dev")],
			["9001", 7, columnIn(source, 7, "read")],
			["9001", 9, columnIn(source, 9, "read")],
		]);
		assert.match(analysis.diagnostics[0]?.message ?? "", /^\.\.\.rest takes the facade callable "glob", "read", "grep": /);
	});

	it("reports 9001 at a facade callable or object that is bound, called indirectly, or passed on", () => {
		const source = [
			'phase("plan");',
			'const dev = agent("dev");',
			"const bound = dev.ask.bind(dev);",
			'const called = agent.call(undefined, "other");',
			'const applied = (files.read).apply(["README.md"]);',
			"const holder = { go: dev.ask };",
			"const held = world;",
			"const list = [git];",
			'const typed = (x: typeof files) => x.read(x ? "a" : "b");',
			"const passed = typed(files);",
			'await dev.ask("Plan it");',
		];
		const analysis = analyze(lines(...source));

		assert.deepEqual(positions(analysis), [
			["9001", 3, columnIn(source, 3, "dev.ask")],
			["9001", 4, columnIn(source, 4, "agent")],
			["9001", 5, columnIn(source, 5, "files.read")],
			["9001", 6, columnIn(source, 6, "dev.ask")],
			["9001", 7, columnIn(source, 7, "world")],
			["9001", 8, columnIn(source, 8, "git")],
			["9001", 10, columnIn(source, 10, "files)")],
		]);
		assert.match(
			analysis.diagnostics[1]?.message ?? "",
			/^agent is a facade callable: call it directly instead of reading it as a value\.$/,
		);
		assert.match(analysis.diagnostics[4]?.message ?? "", /^world is a facade object: /);
	});

	it("leaves a direct call alone, through parentheses, a cast, or an optional chain, and a member that is no callable", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'const dev = agent("dev");',
				'const readme = await (files.read)("README.md");',
				'const hit = await (files.read as (path: string) => Promise<string>)("README.md");',
				'const later = await files.read?.("README.md");',
				"const persona: AgentPersona = { worktree: true };",
				"const flag = persona.worktree === true;",
				'const out = await (dev).ask("Plan it");',
				'await world.run("echo", [readme, hit, later, String(flag), out]);',
			),
		);

		assert.deepEqual(positions(analysis), []);
	});

	it("reports 9001 at a value that holds facade callables when it is handed to a function of a global object", () => {
		const source = [
			'phase("plan");',
			'const dev = agent("dev");',
			'const results = channel<number>("results");',
			"const values = Object.values(dev);",
			"const copied = Object.assign({}, dev);",
			"const keys = Reflect.ownKeys(results);",
			'const asked = await Promise.all([dev.ask("a")]);',
			"const helper = (who: Agent) => who;",
			"const kept = helper(dev);",
			"const wrapped = { dev, asked, kept };",
			"const listed = [results];",
			'const out = await dev.ask("Plan it");',
		];
		const analysis = analyze(lines(...source));

		// A function of the script, an object literal, or an array keeps the members under names that resolve to the facade.
		assert.deepEqual(positions(analysis), [
			["9001", 4, columnIn(source, 4, "dev)")],
			["9001", 5, columnIn(source, 5, "dev)")],
			["9001", 6, columnIn(source, 6, "results)")],
		]);
		assert.match(
			analysis.diagnostics[0]?.message ?? "",
			/^dev hands out the facade callable "ask", "steer" to Object\.values: call them directly instead\.$/,
		);
	});

	it("reports 9002 at the first line of a script without a phase marker", () => {
		const analysis = analyze('await agent("dev").ask("Plan it");');

		assert.deepEqual(positions(analysis), [["9002", 1, 1]]);
	});

	it("reports 9003 at a phase whose name is not a string literal", () => {
		const analysis = analyze(lines('const name = "plan";', "phase(name);", 'await agent("dev").ask("Plan it");'));

		assert.deepEqual(positions(analysis), [["9003", 2, 1]]);
	});

	it("reports 9003 at a phase marker that is not a statement of its own", () => {
		const analysis = analyze(lines('phase("plan");', 'const marker = phase("plan");', 'await agent("dev").ask("Plan it");'));

		assert.deepEqual(positions(analysis), [["9003", 2, 16]]);
	});

	it("reports 9003 at a phase marker inside an array-method callback", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const items = await agent("dev").ask<string[]>("List items");',
				"items.forEach((item) => {",
				'\tphase("check");',
				'\tawait world.run("npm", ["test", item]);',
				"});",
			),
		);

		assert.deepEqual(positions(analysis), [["9003", 4, 2]]);
	});

	it("reports 9003 at a phase marker inside an array method called through its name in brackets", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const items = await agent("dev").ask<string[]>("List items");',
				'items["forEach"](async (item) => {',
				'\tphase("check");',
				'\tawait world.run("npm", ["test", item]);',
				"});",
			),
		);

		assert.deepEqual(positions(analysis), [["9003", 4, 2]]);
	});

	it("reports 9004 at a phase that owns no ask and no world.run", () => {
		const analysis = analyze(
			lines('phase("plan");', 'await agent("dev").ask("Plan it");', 'phase("idle");', 'log("Nothing to do");'),
		);

		assert.deepEqual(positions(analysis), [["9004", 3, 1]]);
	});

	it("owns the steps after a phase marker that carries a label", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'await agent("dev").ask("Plan it");',
				'outer: phase("check");',
				'await world.run("npm", ["test"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1], asks: 1, commands: 0, loop: false },
			{ name: "check", index: 1, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("owns the steps after a phase marker that carries two labels", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'await agent("dev").ask("Plan it");',
				'first: second: phase("check");',
				'await world.run("npm", ["test"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1], asks: 1, commands: 0, loop: false },
			{ name: "check", index: 1, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("reports 9005 at a world.run whose command is not a string literal", () => {
		const analysis = analyze(lines('phase("build");', 'const command = "npm";', 'await world.run(command, ["test"]);'));

		assert.deepEqual(positions(analysis), [["9005", 3, 7]]);
	});

	it("reports 9006 at the second agent call that passes the same literal name", () => {
		const analysis = analyze(lines('phase("work");', 'await agent("builder").ask("One");', 'await agent("builder").ask("Two");'));

		assert.deepEqual(positions(analysis), [["9006", 3, 7]]);
	});

	it("reports 9007 at an artifact id that is not a valid string literal", () => {
		const analysis = analyze(
			lines('phase("write");', 'await artifact.markdown("summary report", "text");', 'await agent("writer").ask("Write");'),
		);

		assert.deepEqual(positions(analysis), [["9007", 2, 7]]);
	});

	it("reports 9007 at an id used with two kinds", () => {
		const analysis = analyze(
			lines(
				'phase("write");',
				'artifact.chart("out", { x: { field: "x" }, y: { field: "y" } });',
				'await artifact.markdown("out", "text");',
				'await agent("writer").ask("Write");',
			),
		);

		assert.deepEqual(positions(analysis), [["9007", 3, 7]]);
	});

	it("reports 9007 at the 33rd artifact id", () => {
		const publications = Array.from({ length: 33 }, (_, index) => `await artifact.markdown("note-${index + 1}", "text");`);
		const analysis = analyze(lines('phase("write");', 'await agent("writer").ask("Write");', ...publications));

		assert.deepEqual(positions(analysis), [["9007", 35, 7]]);
	});

	it("reports 9007 at the second artifact declared primary", () => {
		const analysis = analyze(
			lines(
				'phase("write");',
				'await agent("writer").ask("Write");',
				'await artifact.file("report", "out/report.pdf", { primary: true });',
				'await artifact.markdown("summary", "text", { primary: true });',
			),
		);

		assert.deepEqual(positions(analysis), [["9007", 4, 7]]);
	});

	it("reports 9007 at a preset declared inside a loop", () => {
		const analysis = analyze(
			lines(
				'phase("write");',
				'await agent("writer").ask("Write");',
				'for (const kind of ["trend"]) {',
				'\tartifact.chart("trend", { x: { field: "x" }, y: { field: "y" } });',
				"}",
			),
		);

		assert.deepEqual(positions(analysis), [["9007", 4, 2]]);
	});

	it("reports 9007 at a report whose tag is not a literal, names nothing, or names a content artifact", () => {
		const analysis = analyze(
			lines(
				'phase("report");',
				'const found = await agent("finder").ask<string[]>("Find");',
				"report({ count: found.length }, found[0]);",
				'report({ count: 1 }, "missing");',
				'await artifact.markdown("summary", "text");',
				'report({ count: 2 }, "summary");',
			),
		);

		assert.deepEqual(positions(analysis), [
			["9007", 3, 1],
			["9007", 4, 1],
			["9007", 6, 1],
		]);
	});

	it("reports 9008 at a model id that is not a string literal", () => {
		const analysis = analyze(
			lines(
				'phase("work");',
				'const id = "acme/fast";',
				'await agent("dev", { model: id }).ask("One");',
				'await agent("deep", { model: model(id) }).ask("Two");',
				'await agent("wide", { model: "acme/wide" }).ask("Three");',
			),
		);

		assert.deepEqual(positions(analysis), [
			["9008", 3, 29],
			["9008", 4, 30],
		]);
		assert.deepEqual(analysis.models, ["acme/wide"]);
	});

	it("reads the model of a persona written through a wrapper such as as const", () => {
		const analysis = analyze(
			lines(
				'phase("work");',
				'const id = "acme/fast";',
				"const persona = { model: id } as const;",
				'const one = agent("one", persona);',
				'const two = agent("two", { model: id } as const);',
				'const three = agent("three", ({ model: id }));',
				'const plain = { model: "acme/plain" } as const;',
				'const four = agent("four", plain);',
				'await Promise.all([one.ask("a"), two.ask("b"), three.ask("c"), four.ask("d")]);',
			),
		);

		assert.deepEqual(positions(analysis), [
			["9008", 3, 26],
			["9008", 5, 35],
			["9008", 6, 40],
		]);
		assert.deepEqual(analysis.models, ["acme/plain"]);
	});

	it("reports 9009 at each nondeterministic or unavailable global", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				"const now = Date.now();",
				"const start = new Date();",
				"const roll = Math.random();",
				"const began = performance.now();",
				'await fetch("https://example.com");',
				'setTimeout(() => log("late"), 10);',
				'queueMicrotask(() => log("soon"));',
				"new WeakRef({});",
				'new FinalizationRegistry(() => log("gone"));',
				'log(globalThis.eval("1 + 1"));',
				'const make = Function("return 1");',
				'const types = await import("./types");',
				"const dated = new Date(2026, 0, 1);",
				"log(dated.getFullYear());",
				'await agent("dev").ask("Plan it");',
			),
		);

		assert.deepEqual(positions(analysis), [
			["9009", 2, 13],
			["9009", 3, 15],
			["9009", 4, 14],
			["9009", 5, 15],
			["9009", 6, 7],
			["9009", 7, 1],
			["9009", 8, 1],
			["9009", 9, 1],
			["9009", 10, 1],
			["9009", 11, 5],
			["9009", 12, 14],
			["9009", 13, 21],
		]);
	});

	it("sees the references inside a template literal of the script", () => {
		// The placeholders are joined here, so that the linter does not take them for ones left in a string of the test.
		const analysis = analyze(
			lines('phase("plan");', "const note = `at $" + "{Date.now()} by $" + "{agent}`;", 'await agent("dev").ask(note);'),
		);

		assert.deepEqual(positions(analysis), [
			["9009", 2, 20],
			["9001", 2, 37],
		]);
	});

	it("does not report 9009 for a binding the script declares under such a name", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				"const fetch = 1;",
				"const setTimeout = fetch;",
				"class WeakRef {}",
				"const one = new WeakRef();",
				'await agent("dev").ask("Plan it");',
			),
		);

		assert.deepEqual(positions(analysis), []);
	});

	it("reports 9016 at a top-level binding named like a facade global, and none inside a function or a block", () => {
		const source = [
			'phase("work");',
			'const log = ["start"];',
			'const args = ["--fix"];',
			"function agent() {}",
			"class report {}",
			"const { artifact, model } = { artifact: 1, model: 2 };",
			"let run = 1;",
			"{",
			'\tconst log = ["inner"];',
			'\tlog.push("x");',
			"}",
			"function keep(channel: string, phase: unknown) {",
			"\treturn channel + String(phase);",
			"}",
			'const note = keep("c", 1);',
			'await world.run("ls", [note]);',
			"artifact + model + run + log.length;",
		];
		const analysis = analyze(lines(...source), "run", new Set(["log", "args", "agent", "report", "artifact", "model", "run"]));

		assert.deepEqual(positions(analysis), [
			["9016", 2, columnIn(source, 2, "log")],
			["9016", 3, columnIn(source, 3, "args")],
			["9016", 4, columnIn(source, 4, "agent")],
			["9016", 5, columnIn(source, 5, "report")],
			["9016", 6, columnIn(source, 6, "artifact")],
			["9016", 6, columnIn(source, 6, "model")],
			["9016", 7, columnIn(source, 7, "run")],
		]);
		assert.match(
			analysis.diagnostics[0]?.message ?? "",
			/^"log" is a name the facade declares, and the script runs in the scope of the facade: give what .* another name\.$/,
		);
	});

	it("reports 9016 at a top-level binding whose name starts with two underscores, which the sandbox keeps", () => {
		const source = [
			"const __count = 0;",
			"function __helper() {}",
			"const __pi = 3;",
			"function inner() {",
			"\tconst __local = 1;",
			"\treturn __local;",
			"}",
			'phase("a");',
			'await agent("dev").ask("Plan it");',
		];
		const analysis = analyze(lines(...source), "run", new Set());

		assert.deepEqual(positions(analysis), [
			["9016", 1, columnIn(source, 1, "__count")],
			["9016", 2, columnIn(source, 2, "__helper")],
			["9016", 3, columnIn(source, 3, "__pi")],
		]);
		assert.match(
			analysis.diagnostics[0]?.message ?? "",
			/^"__count" starts with two underscores, which the sandbox keeps for its own names: /,
		);
	});

	it("reports 9016 at a top-level binding named tools or console, which the sandbox declares around the script, and none inside a function or a block", () => {
		// The sandbox loads the body as `(tools, console) => {…}`, so a binding of the top level with either name is a
		// redefinition of a parameter: `const` and `class` do not load at all, and `var` and a function shadow the parameter.
		// Every script ends with a phase that owns an ask, so that 9004 says nothing here.
		const tail = ['phase("work");', 'await agent("dev").ask("Plan it");'];
		const scoped = [
			'const tools = ["read"];',
			"class console {}",
			"{",
			'\tconst tools = ["inner"];',
			"\tconst console = { log: tools.length };",
			"\tlog(console.log);",
			"}",
			"function keep(tools: string[], console: number) {",
			"\treturn tools.length + console;",
			"}",
			...tail,
		];
		const loose = ["var tools = 1;", "function console(message: string) {}", ...tail];
		const destructured = ["const { tools, console } = { tools: 1, console: 2 };", ...tail];

		const first = analyze(lines(...scoped), "run", new Set());
		assert.deepEqual(positions(first), [
			["9016", 1, columnIn(scoped, 1, "tools")],
			["9016", 2, columnIn(scoped, 2, "console")],
		]);
		assert.match(
			first.diagnostics[0]?.message ?? "",
			/^"tools" is one of the names the sandbox declares around the script \("tools" and "console"\), so no binding of the top level can have it: give what .* another name\.$/,
		);
		assert.deepEqual(positions(analyze(lines(...loose), "run", new Set())), [
			["9016", 1, columnIn(loose, 1, "tools")],
			["9016", 2, columnIn(loose, 2, "console")],
		]);
		assert.deepEqual(positions(analyze(lines(...destructured), "run", new Set())), [
			["9016", 1, columnIn(destructured, 1, "tools")],
			["9016", 1, columnIn(destructured, 1, "console")],
		]);
	});

	it("reports 9017 at a #private member, an accessor property, a decorator, and a using declaration", () => {
		const source = [
			'phase("work");',
			'const dev = agent("dev");',
			"class Box {",
			"\t#count = 0;",
			"\taccessor size = 1;",
			"\tget #double() {",
			"\t\treturn this.#count * 2;",
			"\t}",
			"\tset count(v: number) {",
			"\t\tthis.#count = v;",
			"\t}",
			"\thas(other: Box) {",
			"\t\treturn #count in other;",
			"\t}",
			"}",
			"function frozen(target: unknown) {",
			"\treturn target;",
			"}",
			"@frozen",
			"class Sealed {",
			"\t@frozen",
			"\treadonly n = 1;",
			"}",
			"{",
			"\tusing handle = { [Symbol.dispose]() {} };",
			"}",
			'const out = await dev.ask("Plan it");',
		];
		const analysis = analyze(lines(...source));

		// A use of a private member is no report of its own: the member was reported where it is declared.
		assert.deepEqual(positions(analysis), [
			["9017", 4, columnIn(source, 4, "#count")],
			["9017", 5, columnIn(source, 5, "accessor")],
			["9017", 6, columnIn(source, 6, "#double")],
			["9017", 13, columnIn(source, 13, "#count")],
			["9017", 19, columnIn(source, 19, "@frozen")],
			["9017", 21, columnIn(source, 21, "@frozen")],
			["9017", 25, columnIn(source, 25, "using")],
		]);
		const messages = analysis.diagnostics.map((diagnostic) => diagnostic.message);
		assert.match(messages[0] ?? "", /^A class member cannot be #private, as "#count" is: .* Declare it "private" instead\.$/);
		assert.match(messages[1] ?? "", /^A property cannot be declared "accessor", as "size" is: /);
		assert.match(messages[3] ?? "", /^A "#count in …" check cannot be used: /);
		assert.match(messages[4] ?? "", /^A decorator cannot be used, as the one on "Sealed" is: /);
		assert.match(messages[6] ?? "", /^A "using" declaration cannot be used: /);
	});

	it("leaves a class with TypeScript-private members, parameter properties, and static blocks alone", () => {
		const analysis = clean(
			lines(
				'phase("work");',
				'const dev = agent("dev");',
				"class Box {",
				"\tprivate count = 0;",
				"\tstatic made = 0;",
				"\tconstructor(readonly size: number, private depth = 1) {}",
				"\tget total() {",
				"\t\treturn this.size + this.depth;",
				"\t}",
				"}",
				"const out = await dev.ask(String(new Box(2).size));",
			),
		);

		assert.deepEqual(positions(analysis), []);
	});

	it("reports 9010 at a type argument outside the schema subset, with the message of the schema module", () => {
		const analysis = analyze(lines('phase("plan");', 'await agent("dev").ask<() => void>("Plan it");'));

		assert.deepEqual(positions(analysis), [["9010", 2, 24]]);
		assert.ok(analysis.diagnostics[0].message.length > 0);
	});

	it("reports 9011 at a hole without an explicit type argument", () => {
		const analysis = analyze(
			lines('phase("plan");', 'const gap = await hole("pick one", "Pick");', 'await agent("dev").ask("Plan it");'),
		);

		assert.deepEqual(positions(analysis), [["9011", 2, 19]]);
	});

	it("reports 9011 at a hole whose name is not a string literal", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const name = "pick";',
				"const gap = await hole<string>(name);",
				'await agent("dev").ask("Plan it");',
			),
		);

		assert.deepEqual(positions(analysis), [["9011", 3, 19]]);
	});

	it("reports 9011 at a hole whose name another hole already has", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const one = await hole<string>("pick", "Pick one");',
				'const two = await hole<string>("pick", "Pick two");',
				'await agent("dev").ask("Plan it");',
			),
		);

		assert.deepEqual(positions(analysis), [["9011", 3, 19]]);
	});

	it("reports 9011 at a hole named after a phase", () => {
		const analysis = analyze(
			lines('phase("plan");', 'const one = await hole<string>("plan", "Pick one");', 'await agent("dev").ask("Plan it");'),
		);

		assert.deepEqual(positions(analysis), [["9011", 2, 19]]);
	});

	it("reports 9011 at a hole that is not awaited inline", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'await hole<string>("pick", "Pick one");',
				'const both = await Promise.all([hole<string>("pick", "Pick two")]);',
				'await agent("dev").ask("Plan it");',
			),
		);

		assert.deepEqual(positions(analysis), [
			["9011", 2, 7],
			["9011", 3, 33],
		]);
	});

	it("reports 9011 at a hole inside an array-method callback", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const items = await agent("dev").ask<string[]>("List items");',
				"await Promise.all(",
				"\titems.map(async (item) => {",
				'\t\tconst picked = await hole<string>("pick", "Pick one");',
				"\t\treturn picked.length;",
				"\t}),",
				");",
			),
		);

		assert.deepEqual(positions(analysis), [["9011", 5, 24]]);
	});

	it("reports 9011 at a hole inside an array method called through its name in brackets", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const items = await agent("dev").ask<string[]>("List items");',
				"await Promise.all(",
				'\titems["map"](async (item) => {',
				'\t\tconst picked = await hole<string>("pick", "Pick one");',
				"\t\treturn picked.length;",
				"\t}),",
				");",
			),
		);

		assert.deepEqual(positions(analysis), [["9011", 5, 24]]);
	});

	it("reports 9012 at a filled hole whose body reads a binding declared after it", () => {
		const source = [
			'phase("plan");',
			'const first = await hole<string>("pick", "Pick one", async () => {',
			"\treturn second.length;",
			"});",
			'const second = await agent("dev").ask("Second");',
		];
		const analysis = analyze(lines(...source));

		// The report stands where the body reads the binding.
		assert.deepEqual(positions(analysis), [["9012", 3, columnIn(source, 3, "second")]]);
	});

	it("passes a filled hole that keeps its type argument, which is the form a fill is written in", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'const picked = await hole<string>("pick", "Pick one", async () => "chosen");',
				'await agent("dev").ask(picked);',
			),
		);

		assert.deepEqual(analysis.holes, []);
	});

	it("reports 9011 at a filled hole written without a type argument", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const picked = await hole("pick", "Pick one", async () => "chosen");',
				'await agent("dev").ask(picked);',
			),
		);

		assert.deepEqual(positions(analysis), [["9011", 2, 22]]);
	});

	it("reports 9012 at a filled hole whose body reads the binding the hole itself computes", () => {
		const source = [
			'phase("plan");',
			'const found = await agent("dev").ask("Find");',
			'const chosen = await hole<string>("outer", "Pick one", async () => {',
			"\treturn chosen.length;",
			"});",
		];
		const analysis = analyze(lines(...source));

		assert.deepEqual(positions(analysis), [["9012", 4, columnIn(source, 4, "chosen")]]);
	});

	it("reports 9012 at a filled hole whose body reads a binding that may still be uninitialized where the hole runs", () => {
		const source = [
			'phase("build");',
			'const dev = agent("builder");',
			'await dev.ask("Plan");',
			"const made = await make();",
			"log(made);",
			"async function make() {",
			`\treturn await hole<string>("how", "How?", async () => \`\${made}\`);`,
			"}",
		];
		const analysis = analyze(lines(...source));

		assert.deepEqual(positions(analysis), [["9012", 7, columnIn(source, 7, "made}")]]);
		assert.equal(
			analysis.diagnostics[0]?.message ?? "",
			`The body of the hole reads "made", which may have no value when the hole runs: ` +
				`the function "make" can run before it is declared.`,
		);
	});

	it("reports 9012 at a filled hole whose body reads a binding that has the name of a facade global", () => {
		const source = [
			'phase("review");',
			"async function review(log: string) {",
			'\tconst verdict = await hole<string>("verdict", "Verdict?", async () => log.length);',
			"\treturn verdict;",
			"}",
			'const dev = agent("reviewer");',
			'const out = await review("app.log");',
			"await dev.ask(out);",
		];
		const analysis = analyze(lines(...source), "run", new Set(["log"]));

		assert.deepEqual(positions(analysis), [["9012", 3, columnIn(source, 3, "log.length")]]);
		assert.equal(
			analysis.diagnostics[0]?.message ?? "",
			'The body of the hole reads "log", which a fill cannot read: the facade has a global of that name, ' +
				"which the fill would read instead. Give the binding another name.",
		);
	});

	it("does not count the ask of a script class as a step", () => {
		const analysis = analyze(
			lines(
				"class Fake {",
				"\task(instructions: string) {",
				"\t\treturn instructions.length;",
				"\t}",
				"}",
				'phase("plan");',
				"const fake = new Fake();",
				'fake.ask("Review");',
			),
		);

		assert.equal(analysis.askCount, 0);
		assert.deepEqual(positions(analysis), [["9004", 6, 1]]);
	});
});

describe("analyzeScript structure", () => {
	it("reads linear phases off a clean script", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'await agent("planner").ask("Plan the change");',
				'phase("build");',
				'await agent("builder").ask("Build it");',
				'await world.run("npm", ["test"]);',
				'phase("verify");',
				'const ok = await agent("verifier").ask<{ ok: boolean }>("Verify");',
				"return ok;",
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1], asks: 1, commands: 0, loop: false },
			{ name: "build", index: 1, successors: [2], asks: 1, commands: 1, loop: false },
			{ name: "verify", index: 2, successors: [], asks: 1, commands: 0, loop: false },
		]);
		assert.deepEqual(analysis.commands, ["npm"]);
		assert.deepEqual(analysis.agentNames, ["planner", "builder", "verifier"]);
		assert.deepEqual(analysis.models, []);
		assert.deepEqual(analysis.holes, []);
		assert.equal(analysis.askCount, 3);
	});

	it("lets both branches of an if precede the phase that follows it", () => {
		const analysis = clean(
			lines(
				'const risky = String(args.risky) === "yes";',
				'phase("triage");',
				'await agent("triager").ask("Look at it");',
				"if (risky) {",
				'\tphase("careful");',
				'\tawait world.run("npm", ["run", "slow"]);',
				"} else {",
				'\tphase("quick");',
				'\tawait world.run("npm", ["test"]);',
				"}",
				'phase("finish");',
				'await agent("finisher").ask("Wrap up");',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "triage", index: 0, successors: [1, 2], asks: 1, commands: 0, loop: false },
			{ name: "careful", index: 1, successors: [3], asks: 0, commands: 1, loop: false },
			{ name: "quick", index: 2, successors: [3], asks: 0, commands: 1, loop: false },
			{ name: "finish", index: 3, successors: [], asks: 1, commands: 0, loop: false },
		]);
	});

	it("draws a loop edge from the last marker of a loop body to its first marker", () => {
		const analysis = clean(
			lines(
				'phase("collect");',
				'const found = await agent("scout").ask<string[]>("Find files");',
				"for (const file of found) {",
				'\tawait agent("fixer").ask("Fix it");',
				'\tphase("verify");',
				'\tawait world.run("npm", ["test", file]);',
				'\tphase("collect");',
				"}",
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "collect", index: 0, successors: [1], asks: 2, commands: 0, loop: false },
			{ name: "verify", index: 1, successors: [0], asks: 0, commands: 1, loop: true },
		]);
	});

	it("marks a phase whose marker opens the loop body as a loop, keeps no self edge, and lets it precede what follows", () => {
		const analysis = clean(
			lines(
				'phase("start");',
				'await world.run("echo", ["go"]);',
				"for (let round = 0; round < 3; round++) {",
				'\tphase("round");',
				'\tawait agent("worker").ask("One round");',
				"}",
				'phase("end");',
				'await world.run("echo", ["done"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "start", index: 0, successors: [1, 2], asks: 0, commands: 1, loop: false },
			{ name: "round", index: 1, successors: [2], asks: 1, commands: 0, loop: true },
			{ name: "end", index: 2, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("stops the flow of a block at a return", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'const ok = await agent("planner").ask<boolean>("Is it fine?");',
				"if (!ok) {",
				'\tphase("fix");',
				'\tawait world.run("npm", ["fix"]);',
				'\treturn "fixed";',
				"}",
				'phase("done");',
				'await world.run("npm", ["test"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1, 2], asks: 1, commands: 0, loop: false },
			{ name: "fix", index: 1, successors: [], asks: 0, commands: 1, loop: false },
			{ name: "done", index: 2, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("unions the branches of a try statement", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				"try {",
				'\tawait agent("planner").ask("Plan");',
				'\tphase("build");',
				'\tawait world.run("npm", ["test"]);',
				"} catch {",
				'\tphase("recover");',
				'\tawait world.run("npm", ["run", "recover"]);',
				"}",
				'phase("done");',
				'await world.run("echo", ["done"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1, 2], asks: 1, commands: 0, loop: false },
			{ name: "build", index: 1, successors: [2, 3], asks: 0, commands: 1, loop: false },
			{ name: "recover", index: 2, successors: [3], asks: 0, commands: 1, loop: false },
			{ name: "done", index: 3, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("unions the clauses of a switch", () => {
		const analysis = clean(
			lines(
				'phase("triage");',
				'await agent("triager").ask("Look at it");',
				"const mode = String(args.mode);",
				"switch (mode) {",
				'\tcase "a":',
				'\t\tphase("alpha");',
				'\t\tawait world.run("echo", ["a"]);',
				"\t\tbreak;",
				"\tdefault:",
				'\t\tphase("other");',
				'\t\tawait world.run("echo", ["c"]);',
				"}",
				'phase("done");',
				'await world.run("echo", ["done"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "triage", index: 0, successors: [1, 2], asks: 1, commands: 0, loop: false },
			{ name: "alpha", index: 1, successors: [3], asks: 0, commands: 1, loop: false },
			{ name: "other", index: 2, successors: [3], asks: 0, commands: 1, loop: false },
			{ name: "done", index: 3, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("follows a labeled continue into the next turn of the outer loop and a labeled break out of it", () => {
		const analysis = clean(
			lines(
				'phase("start");',
				'await world.run("echo", ["go"]);',
				"outer: for (const a of [1]) {",
				"\tfor (const b of [1]) {",
				'\t\tphase("inner");',
				'\t\tawait world.run("echo", ["i"]);',
				"\t\tif (b) continue outer;",
				'\t\tphase("tail");',
				'\t\tawait world.run("echo", ["t"]);',
				"\t}",
				'\tphase("after");',
				'\tawait world.run("echo", ["af"]);',
				"\tbreak outer;",
				"}",
				'phase("end");',
				'await world.run("echo", ["e"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "start", index: 0, successors: [1, 3, 4], asks: 0, commands: 1, loop: false },
			{ name: "inner", index: 1, successors: [2, 3, 4], asks: 0, commands: 1, loop: true },
			{ name: "tail", index: 2, successors: [1, 3], asks: 0, commands: 1, loop: false },
			{ name: "after", index: 3, successors: [4], asks: 0, commands: 1, loop: true },
			{ name: "end", index: 4, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("runs the body of a do statement before its expression and ends a loop at a break", () => {
		const analysis = clean(
			lines(
				'phase("start");',
				'await world.run("echo", ["go"]);',
				"do {",
				'\tphase("once");',
				'\tawait world.run("echo", ["1"]);',
				"} while (false);",
				"let rounds = 0;",
				"while (rounds < 3) {",
				'\tphase("poll");',
				'\tawait world.run("echo", ["p"]);',
				"\tif (rounds === 1) break;",
				"\trounds++;",
				"}",
				'phase("end");',
				'await world.run("echo", ["done"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "start", index: 0, successors: [1], asks: 0, commands: 1, loop: false },
			{ name: "once", index: 1, successors: [2, 3], asks: 0, commands: 1, loop: true },
			{ name: "poll", index: 2, successors: [3], asks: 0, commands: 1, loop: true },
			{ name: "end", index: 3, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("counts a hoisted helper declared below the markers for the phase that calls it", () => {
		const analysis = clean(
			lines(
				'phase("one");',
				"await runOne();",
				'phase("two");',
				"await runTwo();",
				"async function runOne() {",
				'\tawait agent("first").ask("one");',
				"}",
				"async function runTwo() {",
				'\tawait world.run("two", []);',
				"}",
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "one", index: 0, successors: [1], asks: 1, commands: 0, loop: false },
			{ name: "two", index: 1, successors: [], asks: 0, commands: 1, loop: false },
		]);
		assert.deepEqual(analysis.commands, ["two"]);
	});

	it("counts the steps of a helper function for every phase that calls it", () => {
		const analysis = clean(
			lines(
				"async function lint(file: string) {",
				'\tawait world.run("npm", ["run", "lint", file]);',
				"}",
				"async function check(file: string) {",
				"\tawait lint(file);",
				"}",
				'phase("scan");',
				'const changed = await agent("scout").ask<string[]>("List changed files");',
				'phase("lint");',
				"for (const file of changed) {",
				"\tawait check(file);",
				"}",
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "scan", index: 0, successors: [1], asks: 1, commands: 0, loop: false },
			{ name: "lint", index: 1, successors: [], asks: 0, commands: 1, loop: false },
		]);
		assert.deepEqual(analysis.commands, ["npm"]);
	});

	it("follows a call into a function that has a marker of its own", () => {
		const analysis = clean(
			lines(
				"async function review() {",
				'\tphase("review");',
				'\tawait agent("reviewer").ask("Review");',
				"}",
				'phase("plan");',
				'await agent("planner").ask("Plan");',
				"await review();",
				'phase("done");',
				'await world.run("npm", ["test"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "review", index: 0, successors: [2], asks: 1, commands: 0, loop: false },
			{ name: "plan", index: 1, successors: [0, 2], asks: 1, commands: 0, loop: false },
			{ name: "done", index: 2, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("follows a call through an alias of a named function, for the steps it owns and for the marker inside it", () => {
		const analysis = clean(
			lines(
				"async function review() {",
				'\tphase("review");',
				'\tawait agent("reviewer").ask("Review");',
				"}",
				"const check = review;",
				'phase("plan");',
				'\tawait agent("planner").ask("Plan");',
				"await check();",
				'phase("done");',
				'\tawait world.run("npm", ["test"]);',
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "review", index: 0, successors: [2], asks: 1, commands: 0, loop: false },
			{ name: "plan", index: 1, successors: [0, 2], asks: 1, commands: 0, loop: false },
			{ name: "done", index: 2, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("counts the steps of a class method, an object-literal method, and a function property for the calling phase", () => {
		const analysis = clean(
			lines(
				'const dev = agent("dev");',
				"class Worker {",
				"\tasync build(what: string) {",
				`\t\treturn dev.ask(\`Build \${what}\`);`,
				"\t}",
				"}",
				"const worker = new Worker();",
				"const tasks = {",
				"\tasync test() {",
				'\t\treturn world.run("npm", ["test"]);',
				"\t},",
				'\treview: async () => dev.ask("Review it"),',
				"};",
				"async function finish() {",
				'\tawait world.run("npm", ["run", "finish"]);',
				"}",
				"const task = finish;",
				'phase("work");',
				'await worker.build("it");',
				"await tasks.test();",
				"await tasks.review();",
				"await task();",
			),
		);

		assert.deepEqual(analysis.phases, [{ name: "work", index: 0, successors: [], asks: 2, commands: 2, loop: false }]);
		assert.deepEqual(analysis.commands, ["npm"]);
		assert.equal(analysis.askCount, 2);
	});

	it("counts the steps of a method for a phase that calls it through another function, and not for one that does not", () => {
		const analysis = clean(
			lines(
				'const dev = agent("dev");',
				"class Worker {",
				"\tasync review(file: string) {",
				`\t\treturn dev.ask(\`Review \${file}\`);`,
				"\t}",
				"}",
				"const worker = new Worker();",
				"async function all(files: string[]) {",
				"\tfor (const file of files) await worker.review(file);",
				"}",
				'phase("plan");',
				'\tconst files = await dev.ask<string[]>("Files");',
				'phase("review");',
				"await all(files);",
			),
		);

		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1], asks: 1, commands: 0, loop: false },
			{ name: "review", index: 1, successors: [], asks: 1, commands: 0, loop: false },
		]);
	});

	it("lists the distinct commands in order of appearance and counts them for their phase", () => {
		const analysis = clean(
			lines(
				'phase("build");',
				'await world.run("npm", ["test"]);',
				'await world.run("git", ["status"]);',
				'await world.run("npm", ["run", "build"]);',
				'await world.run("git", ["status"]);',
			),
		);

		assert.deepEqual(analysis.commands, ["npm", "git"]);
		assert.equal(analysis.phases[0].commands, 4);
	});

	it("records an unfilled hole with its id, position, offsets, type, and the bindings declared before it", () => {
		const script = lines(
			'phase("decide");',
			'const draft = await agent("writer").ask<string>("Write a draft");',
			"const limit = 3;",
			"interface Choice { pick: string }",
			'const choice = await hole<Choice>("pick one", "Pick one");',
			"log(choice.pick);",
			"const later = 1;",
		);
		const analysis = clean(script);
		const call = 'hole<Choice>("pick one", "Pick one")';
		const start = script.indexOf(call);

		assert.equal(start, script.indexOf("hole<Choice>"));
		assert.deepEqual(analysis.holes, [
			{
				id: `hole#${createHash("sha256").update("L5C22").digest("hex").slice(0, 8)}`,
				name: "pick one",
				typeName: "Choice",
				line: 5,
				column: 22,
				start,
				end: start + call.length,
				bindings: [
					{ name: "draft", type: "string" },
					{ name: "limit", type: "3" },
				],
			},
		]);
	});

	it("lists the script's functions and parameters among the bindings of a hole", () => {
		const script = lines(
			"async function gather(target: string) {",
			'\tphase("gather");',
			"\tconst size = target.length;",
			'\tconst list = await hole<string[]>("list", "List them");',
			'\tawait world.run("echo", [target]);',
			"\treturn list.length;",
			"}",
			'await gather("src");',
		);
		const analysis = clean(script);

		assert.equal(analysis.holes.length, 1);
		assert.deepEqual(
			analysis.holes[0].bindings.map((binding) => binding.name),
			["gather", "target", "size"],
		);
		assert.equal(analysis.holes[0].bindings[0].type, "(target: string) => Promise<number>");
	});

	it("leaves the binding the outer hole computes out of the bindings of a hole nested in it", () => {
		const analysis = clean(
			lines(
				'phase("decide");',
				'const found = await agent("dev").ask<string>("Find");',
				"const limit = 3;",
				'const chosen = await hole<string>("outer", "Pick one", async () => {',
				'\treturn await hole<string>("inner", "Pick too");',
				"});",
				"log(chosen);",
			),
		);

		assert.deepEqual(
			analysis.holes.map((hole) => [hole.name, hole.line, hole.column, hole.bindings.map((binding) => binding.name)]),
			[["inner", 5, 15, ["found", "limit"]]],
		);
	});

	it("leaves out the binding whose arrow function holds the hole", () => {
		const analysis = clean(
			lines(
				'phase("decide");',
				"const limit = 3;",
				"const run = async () => {",
				'\tconst gap = await hole<string>("gap", "Pick one");',
				"\treturn gap.length;",
				"};",
				'await agent("dev").ask("Find");',
			),
		);

		assert.deepEqual(analysis.holes[0].bindings, [{ name: "limit", type: "3" }]);
	});

	it("leaves out of the snapshot a binding that may still be uninitialized where the hole runs", () => {
		const calledFirst = clean(
			lines(
				'phase("build");',
				'const dev = agent("builder");',
				'const plan = await dev.ask<string>("Plan");',
				"const made = await make();",
				"const late = 1;",
				"log(made + plan + String(late));",
				"async function make() {",
				'\tconst options = await dev.ask<string[]>("Options");',
				'\tconst v = await hole<string>("how", "How?");',
				"\treturn v;",
				"}",
			),
		);
		// `made` is what the call computes, `late` stands after the call: neither has a value where the hole runs.
		assert.deepEqual(names(calledFirst), ["dev", "plan", "make", "options"]);

		const inBlock = clean(
			lines(
				'phase("build");',
				'const dev = agent("builder");',
				'const plan = await dev.ask<string>("Plan");',
				"{",
				"\tconst out = await make();",
				"\tconst late = 1;",
				"\tlog(out + plan + String(late));",
				"\tasync function make() {",
				'\t\tconst v = await hole<string>("how", "How?");',
				"\t\treturn v;",
				"\t}",
				"}",
			),
		);
		// A hoisted `function` declared in a block counts the same: `out` is what its call computes, `late` stands after it.
		assert.deepEqual(names(inBlock), ["dev", "plan", "make"]);

		const nested = clean(
			lines(
				'phase("build");',
				'const dev = agent("builder");',
				'const early = await dev.ask<string>("Early");',
				"const out = await outer();",
				"const late = 1;",
				"log(out + early + String(late));",
				"async function outer() {",
				"\tconst inner = async () => {",
				'\t\tconst v = await hole<string>("how", "How?");',
				"\t\treturn v;",
				"\t};",
				"\treturn inner();",
				"}",
			),
		);
		assert.deepEqual(names(nested), ["dev", "early", "outer"]);

		const recursive = clean(
			lines(
				'phase("walk");',
				'const dev = agent("walker");',
				"await walk(2);",
				"async function walk(depth: number) {",
				"\tif (depth > 0) return walk(depth - 1);",
				'\tconst v = await hole<string>("leaf", "Leaf?");',
				"\treturn dev.ask(v);",
				"}",
			),
		);
		assert.deepEqual(names(recursive), ["dev", "walk", "depth"]);
	});

	it("keeps a binding every call has passed, and drops the outer ones when the function is passed on as a value", () => {
		const calledAfter = clean(
			lines(
				'phase("build");',
				'const dev = agent("builder");',
				'const early = await dev.ask<string>("Early");',
				"const out = await make();",
				"const late = 1;",
				"log(out + early + String(late));",
				"async function make() {",
				'\tconst v = await hole<string>("how", "How?");',
				"\treturn v;",
				"}",
			),
		);
		assert.deepEqual(names(calledAfter), ["dev", "early", "make"]);

		const handedAround = clean(
			lines(
				'phase("build");',
				'const dev = agent("builder");',
				'const early = await dev.ask<string>("Early");',
				"const out = await runIt(make);",
				"log(out + early);",
				"async function make() {",
				'\tconst v = await hole<string>("how", "How?");',
				"\treturn v;",
				"}",
				"async function runIt(fn: () => Promise<string>) {",
				"\treturn fn();",
				"}",
			),
		);
		// Where `make` runs from cannot be told, so nothing it did not declare itself is handed to its hole.
		assert.deepEqual(names(handedAround), ["make"]);
	});

	it("leaves out of the snapshot a binding a switch can jump past, and one that has the name of a facade global", () => {
		const jumped = clean(
			lines(
				'phase("triage");',
				'const dev = agent("triager");',
				"const mode = String(args.mode);",
				"switch (mode) {",
				'\tcase "a":',
				"\t\tconst skipped = 1;",
				"\t\tlog(String(skipped));",
				"\t\tbreak;",
				"\tdefault:",
				'\t\tconst v = await hole<string>("mode", "Which?");',
				"\t\tawait dev.ask(v + mode);",
				"}",
			),
		);
		assert.deepEqual(names(jumped), ["dev", "mode"]);

		const named = clean(
			lines(
				'phase("review");',
				"async function review(dev: Agent, log: string) {",
				`\tconst verdict = await hole<string>("verdict", \`Review \${log}.\`);`,
				"\treturn verdict;",
				"}",
				'const dev = agent("reviewer");',
				'const out = await review(dev, "app.log");',
				"await dev.ask(out);",
			),
			new Set(["log"]),
		);
		// A fill would read the facade's `log` instead of the parameter, so the hole does not pretend to hand it over.
		assert.deepEqual(names(named), ["review", "dev"]);
	});

	it("leaves a filled hole out of the holes and keeps several unfilled ones in order", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'const first = await hole<string>("first", "Pick first", async () => "chosen");',
				'const second = await hole<number>("second", "Pick second");',
				'const third = await hole<boolean>("third");',
				'await world.run("echo", [first, String(second), String(third)]);',
			),
		);

		assert.deepEqual(
			analysis.holes.map((hole) => [hole.name, hole.typeName, hole.line, hole.column]),
			[
				["second", "number", 3, 22],
				["third", "boolean", 4, 21],
			],
		);
		assert.equal(analysis.holes[0].id, `hole#${createHash("sha256").update("L3C22").digest("hex").slice(0, 8)}`);
	});

	it("lists agent names without duplicates and the model ids in order of appearance", () => {
		const analysis = clean(
			lines(
				'phase("work");',
				'const fast = agent("scout", { model: "acme/fast" });',
				'const deep = agent("deep", { model: model("acme/deep") });',
				'const persona = { model: "acme/fast" };',
				'const quick = agent("quick", persona);',
				"const plain = agent();",
				'await Promise.all([fast.ask("a"), deep.ask("b"), quick.ask("c"), plain.ask("d")]);',
			),
		);

		assert.deepEqual(analysis.agentNames, ["scout", "deep", "quick"]);
		assert.deepEqual(analysis.models, ["acme/fast", "acme/deep"]);
	});

	it("reports a persona held in a variable once, however many agents share it", () => {
		const analysis = analyze(
			lines(
				'phase("work");',
				'const id = "acme/fast";',
				"const persona = { model: id };",
				'const one = agent("one", persona);',
				'const two = agent("two", persona);',
				'await Promise.all([one.ask("a"), two.ask("b")]);',
			),
		);

		assert.deepEqual(positions(analysis), [["9008", 3, 26]]);
	});
});

describe("analyzeScript call phases", () => {
	it("gives every call site the phase of the marker that covers it", () => {
		const script = lines(
			'const dev = agent("dev");',
			'await dev.ask("before");',
			'phase("one");',
			'await dev.ask("in one");',
			"{",
			'\tphase("deep");',
			'\tawait dev.ask("in deep");',
			"}",
			'await dev.ask("after the block");',
			"async function inner(): Promise<string> {",
			'\tphase("own");',
			'\treturn dev.ask("in inner");',
			"}",
			"await inner();",
			'await dev.ask("after inner");',
		);
		clean(script);

		// A marker carries the phase it opens; what follows a block or a function that holds one is in the phase around it.
		assert.deepEqual(phasesOfCalls(script), [
			['agent("dev")', "", false, undefined],
			['dev.ask("before")', "", false, undefined],
			['phase("one")', "one", false, undefined],
			['dev.ask("in one")', "one", false, undefined],
			['phase("deep")', "deep", false, undefined],
			['dev.ask("in deep")', "deep", false, undefined],
			['dev.ask("after the block")', "one", false, undefined],
			['phase("own")', "own", false, undefined],
			['dev.ask("in inner")', "own", false, undefined],
			['dev.ask("after inner")', "one", false, undefined],
		]);
		assert.deepEqual(phasesOfFunctions(script), [], "a function whose calls a marker of its own covers takes nothing");
	});

	it("gives the call sites of a function every phase that calls it, and lets the function take the phase of its caller", () => {
		const script = lines(
			'const dev = agent("dev");',
			"async function ask(text: string): Promise<string> {",
			"\treturn dev.ask(text);",
			"}",
			"async function twice(text: string): Promise<string[]> {",
			'\treturn Promise.all([ask(text), ask(text + " again")]);',
			"}",
			'phase("one");',
			'await ask("from one");',
			'phase("two");',
			'await twice("from two");',
		);
		const analysis = clean(script);

		assert.deepEqual(
			analysis.phases.map((phase) => [phase.name, phase.asks]),
			[
				["one", 1],
				["two", 1],
			],
		);
		assert.deepEqual(phasesOfCalls(script), [
			['agent("dev")', "", false, undefined],
			["dev.ask(text)", "one|two", true, undefined],
			["ask(text)", "two", true, "parameter"],
			['ask(text + " again")', "two", true, "parameter"],
			['phase("one")', "one", false, undefined],
			['ask("from one")', "one", false, "parameter"],
			['phase("two")', "two", false, undefined],
			['twice("from two")', "two", false, "parameter"],
		]);
		assert.deepEqual(phasesOfFunctions(script), [
			["ask", "parameter", ""],
			["twice", "parameter", "two"],
		]);
	});

	it("lets a function of one phase keep it when no caller hands it another, as a callback of an array method never does", () => {
		const script = lines(
			'const dev = agent("dev");',
			'phase("check");',
			'const files = await dev.ask<string[]>("files");',
			"const checked = await Promise.all(files.map(check));",
			"async function check(file: string): Promise<string> {",
			`\treturn dev.ask(\`Check \${file}\`);`,
			"}",
		);
		clean(script);

		assert.deepEqual(phasesOfCalls(script), [
			['agent("dev")', "", false, undefined],
			['phase("check")', "check", false, undefined],
			['dev.ask<string[]>("files")', "check", false, undefined],
			[`dev.ask(\`Check \${file}\`)`, "check", true, undefined],
		]);
		assert.deepEqual(phasesOfFunctions(script), [["check", "parameter", "check"]]);
	});

	it("lets a class method and an object-literal method take the phase of their caller, and a function hand it on to them", () => {
		const script = lines(
			'const dev = agent("dev");',
			"class Worker {",
			"\tasync review(file: string): Promise<string> {",
			`\t\treturn dev.ask(\`Review \${file}\`);`,
			"\t}",
			"}",
			"const worker = new Worker();",
			"const tasks = {",
			`\treview: async (file: string) => dev.ask(\`Read \${file}\`),`,
			"};",
			"async function all(files: string[]) {",
			"\tfor (const file of files) await worker.review(file);",
			'\tawait tasks.review("last");',
			"}",
			'phase("plan");',
			'const files = await dev.ask<string[]>("Files");',
			'phase("review");',
			"await all(files);",
		);
		clean(script);

		assert.deepEqual(phasesOfCalls(script).slice(1), [
			[`dev.ask(\`Review \${file}\`)`, "review", true, undefined],
			[`dev.ask(\`Read \${file}\`)`, "review", true, undefined],
			["worker.review(file)", "review", true, "parameter"],
			['tasks.review("last")', "review", true, "parameter"],
			['phase("plan")', "plan", false, undefined],
			['dev.ask<string[]>("Files")', "plan", false, undefined],
			['phase("review")', "review", false, undefined],
			["all(files)", "review", false, "parameter"],
		]);
		assert.deepEqual(phasesOfFunctions(script), [
			["review", "parameter", "review"],
			["review", "parameter", "review"],
			["all", "parameter", "review"],
		]);
	});

	it("gives a function whose last parameter is a rest parameter the phase as a wrapper at the end of the arguments", () => {
		const script = lines(
			'const dev = agent("dev");',
			"async function collect(...texts: string[]): Promise<string[]> {",
			"\treturn Promise.all(texts.map((text) => dev.ask(text)));",
			"}",
			'phase("one");',
			'await collect("a");',
			'phase("two");',
			'await collect("b", "c");',
		);
		clean(script);

		assert.deepEqual(phasesOfCalls(script).slice(1), [
			["dev.ask(text)", "one|two", true, undefined],
			['phase("one")', "one", false, undefined],
			['collect("a")', "one", false, "rest"],
			['phase("two")', "two", false, undefined],
			['collect("b", "c")', "two", false, "rest"],
		]);
		assert.deepEqual(phasesOfFunctions(script), [["collect", "rest", ""]]);
	});

	it("leaves a function that cannot take the phase as it is, its call sites then carry no phase, and so does a function that only hands it on", () => {
		const script = lines(
			'const dev = agent("dev");',
			"async function pair(...[first]: string[]): Promise<string> {",
			"\treturn dev.ask(first);",
			"}",
			"async function through(texts: string[]): Promise<string> {",
			'\treturn pair(texts[0] ?? "none");',
			"}",
			'phase("one");',
			'await through(["a"]);',
			'phase("two");',
			'await through(["b"]);',
		);
		clean(script);

		assert.deepEqual(phasesOfCalls(script).slice(1), [
			["dev.ask(first)", "one|two", false, undefined],
			['phase("one")', "one", false, undefined],
			['phase("two")', "two", false, undefined],
		]);
		assert.deepEqual(phasesOfFunctions(script), []);
	});

	it("gives a for await loop over a channel the phase of the loop, and leaves a loop over any other iterable alone", () => {
		const script = lines(
			'const dev = agent("dev");',
			'phase("one");',
			'const items = channel<string>("items");',
			"for await (const item of items) {",
			"\tawait dev.ask(item);",
			"}",
			"async function* pass(source: AsyncIterable<string>) {",
			"\tfor await (const item of source) yield item;",
			"}",
			"async function* named(source: Channel<string>) {",
			"\tfor await (const item of source) yield item;",
			"}",
		);
		clean(script);

		assert.deepEqual(phasesOfCalls(script), [
			['agent("dev")', "", false, undefined],
			['phase("one")', "one", false, undefined],
			['channel<string>("items")', "one", false, undefined],
			["for await", "one", false, undefined],
			["dev.ask(item)", "one", false, undefined],
			["for await", "one", true, undefined],
		]);
		assert.deepEqual(phasesOfFunctions(script), [["named", "parameter", "one"]]);
	});

	it("gives a snippet, which has no marker, no phase for any call site", () => {
		const script = lines(
			'const readme = await files.read("README.md");',
			"for await (const line of channel<string>()) void line;",
		);

		assert.deepEqual(phasesOfCalls(script, "eval"), [
			['files.read("README.md")', "", false, undefined],
			["for await", "", false, undefined],
			["channel<string>()", "", false, undefined],
		]);
	});
});

describe("analyzeScript flow edges", () => {
	it("runs a finally block after every phase the try body left current", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				"try {",
				'\tawait agent("planner").ask("Plan");',
				'\tphase("build");',
				'\tawait world.run("npm", ["test"]);',
				"} finally {",
				'\tphase("cleanup");',
				'\tawait world.run("echo", ["clean"]);',
				"}",
				'phase("done");',
				'await world.run("echo", ["done"]);',
			),
		);

		// The finally block is reached both from where the body ends and from where an exception can leave it.
		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1, 2], asks: 1, commands: 0, loop: false },
			{ name: "build", index: 1, successors: [2], asks: 0, commands: 1, loop: false },
			{ name: "cleanup", index: 2, successors: [3], asks: 0, commands: 1, loop: false },
			{ name: "done", index: 3, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("keeps nothing flowing after the finally of a try that always throws", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				"try {",
				'\tawait agent("planner").ask("Plan");',
				'throw new Error("always");',
				"} finally {",
				'\tphase("cleanup");',
				'\tawait world.run("echo", ["clean"]);',
				"}",
				'phase("done");',
				'await world.run("echo", ["done"]);',
			),
		);

		// The run stops in the finally block: the phase after the try is reachable from nowhere.
		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1], asks: 1, commands: 0, loop: false },
			{ name: "cleanup", index: 1, successors: [], asks: 0, commands: 1, loop: false },
			{ name: "done", index: 2, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("carries a bare continue back to the first marker of the innermost loop body and past the loop", () => {
		const analysis = clean(
			lines(
				'phase("start");',
				'await world.run("echo", ["go"]);',
				'for (const item of ["a", "b"]) {',
				'\tphase("round");',
				'\tawait world.run("echo", [item]);',
				'if (item === "a") continue;',
				'\tphase("tail");',
				'\tawait world.run("echo", ["t"]);',
				"}",
				'phase("end");',
				'await world.run("echo", ["done"]);',
			),
		);

		// A continue is the end of an iteration, so the phase before it loops and the one after leads on.
		assert.deepEqual(analysis.phases, [
			{ name: "start", index: 0, successors: [1, 3], asks: 0, commands: 1, loop: false },
			{ name: "round", index: 1, successors: [2, 3], asks: 0, commands: 1, loop: true },
			{ name: "tail", index: 2, successors: [1, 3], asks: 0, commands: 1, loop: false },
			{ name: "end", index: 3, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("lets a break out of a labeled block precede the phase that follows the block", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'await agent("planner").ask("Plan");',
				'const stop = String(args.stop) === "yes";',
				"retry: {",
				'\tphase("attempt");',
				'\tawait world.run("npm", ["run", "attempt"]);',
				"\tif (stop) break retry;",
				'\tphase("review");',
				'\tawait agent("reviewer").ask("Review it");',
				"}",
				'phase("done");',
				'await world.run("echo", ["done"]);',
			),
		);

		// The phase before the break is followed by the phase after the block as well as the one inside it.
		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [1], asks: 1, commands: 0, loop: false },
			{ name: "attempt", index: 1, successors: [2, 3], asks: 0, commands: 1, loop: false },
			{ name: "review", index: 2, successors: [3], asks: 1, commands: 0, loop: false },
			{ name: "done", index: 3, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});

	it("ends the flow at a continue that no loop of its own takes back", () => {
		// The checker refuses a continue outside a loop; the analyzer itself only has to survive one.
		const analysis = analyze(
			lines(
				'phase("plan");',
				'await agent("planner").ask("Plan");',
				"retry: {",
				"\tcontinue;",
				"}",
				'phase("done");',
				'await world.run("echo", ["done"]);',
			),
		);

		assert.deepEqual(positions(analysis), []);
		// The continue is no end of an iteration: it ends its block, and no phase follows it.
		assert.deepEqual(analysis.phases, [
			{ name: "plan", index: 0, successors: [], asks: 1, commands: 0, loop: false },
			{ name: "done", index: 1, successors: [], asks: 0, commands: 1, loop: false },
		]);
	});
});

describe("agent references", () => {
	it("lists each call that reads a definition file, and none that carries a prompt of its own", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				'const reviewer = agent("reviewer");',
				'const critic = agent("critic", "You review diffs");',
				'const guide = agent("guide", { system: "You review diffs" });',
				'const quick = agent("quick", { model: "provider/model" });',
				"const fast = agent(`fast`);",
				'const role = "You decide";',
				'const arbiter = agent("arbiter", role);',
				'const persona = { model: "provider/model" };',
				'const scout = agent("scout", persona);',
				'const delegate = agent("delegate", makePersona());',
				'const envoy = agent("envoy", makeOptions());',
				'for (const one of [reviewer, critic, guide, quick, fast, arbiter, scout, delegate, envoy]) await one.ask("go");',
				"function makePersona(): { system: string } {",
				'\treturn { system: "You review diffs" };',
				"}",
				"function makeOptions(): { model: string } {",
				'\treturn { model: "provider/model" };',
				"}",
			),
		);

		assert.deepEqual(analysis.agentRefs, [
			{ name: "reviewer", line: 2, column: 18 },
			{ name: "quick", line: 5, column: 15 },
			{ name: "fast", line: 6, column: 14 },
			{ name: "scout", line: 10, column: 15 },
			{ name: "envoy", line: 12, column: 15 },
		]);
		assert.deepEqual(analysis.agentNames, [
			"reviewer",
			"critic",
			"guide",
			"quick",
			"fast",
			"arbiter",
			"scout",
			"delegate",
			"envoy",
		]);
	});

	it("lists no reference, and no name, for a name the compiler cannot read", () => {
		const analysis = clean(
			lines(
				'phase("plan");',
				"for (const i of [1, 2]) {",
				"\tconst judge = agent(`judge-$" + "{i}`);",
				'\tawait judge.ask("Judge");',
				"}",
			),
		);

		assert.deepEqual(analysis.agentRefs, []);
		assert.deepEqual(analysis.agentNames, []);
	});

	it("keeps one reference for a name, however many calls pass it", () => {
		const analysis = analyze(
			lines(
				'phase("plan");',
				'const one = agent("solo");',
				'const two = agent("solo");',
				'await Promise.all([one.ask("a"), two.ask("b")]);',
			),
		);

		assert.deepEqual(positions(analysis), [["9006", 3, 13]]);
		assert.deepEqual(analysis.agentRefs, [{ name: "solo", line: 2, column: 13 }]);
	});
});

describe("analyzeScript in eval mode", () => {
	it("asks for no phase and follows no workflow-only rule", () => {
		const analysis = analyze(
			lines(
				'const readme = await files.read("README.md");',
				"const status = await git.status();",
				'await world.run("npm", ["test"]);',
				"log(readme + String(status.clean));",
			),
			"eval",
		);

		assert.deepEqual(analysis.diagnostics, []);
		assert.deepEqual(analysis.phases, []);
		assert.deepEqual(analysis.commands, ["npm"]);
		assert.deepEqual(analysis.holes, []);
		assert.deepEqual(analysis.agentNames, []);
		assert.deepEqual(analysis.agentRefs, []);
		assert.equal(analysis.askCount, 0);
	});

	it("still reports the rules a snippet shares with a script", () => {
		const analysis = analyze(lines('const command = "npm";', "await world.run(command);", "log(globalThis);"), "eval");

		assert.deepEqual(positions(analysis), [
			["9005", 2, 7],
			["9009", 3, 5],
		]);
	});
});
