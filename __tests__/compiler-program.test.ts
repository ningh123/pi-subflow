import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import ts from "typescript";

import {
	createProgram,
	emitBody,
	libPaths,
	loadTypeScript,
	parseLocation,
	scriptDiagnostics,
	scriptStart,
} from "../compiler/program.ts";
import type { CompiledScript } from "../compiler/types.ts";

const require = createRequire(import.meta.url);

/** Where the standard library of the installed compiler lives. */
const LIBRARY = join(dirname(require.resolve("typescript/package.json")), "lib");

/** The first line of the file a script is compiled as. */
const WRAPPER_HEAD = "async function __workflow() {\n";

/** A facade small enough for these tests. */
const FACADE_PATH = "/virtual/facade.d.ts";
const FACADE = `
declare function agent(name?: string): { ask(instructions: string): Promise<string> };
declare function hole<T>(name: string, prompt?: string): Promise<T>;
declare const world: { run(cmd: string, args?: string[]): Promise<{ exitCode: number }> };
`;

/** The alphabet source map fields are written with. */
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Joins lines. */
function lines(...text: string[]): string {
	return text.join("\n");
}

/** Compiles a script into a program against the small facade, as `compileScript` does. */
function programOf(text: string, path = "/virtual/workflow.ts", mode: "run" | "eval" = "run") {
	return createProgram({ script: { text, path }, mode, facadeSource: FACADE, facadePath: FACADE_PATH });
}

/** A compiled script with nothing but a source map, which is all `parseLocation` reads. */
function scriptWithMappings(mappings: string): CompiledScript {
	return {
		js: "",
		sourceMap: { version: 3, sources: [], mappings },
		preludeLines: 0,
		schemas: {},
		phases: [],
		commands: [],
		holes: [],
		agentNames: [],
		agentRefs: [],
		models: [],
		askCount: 0,
		scriptHash: "",
	};
}

/** One source map field, decoded with bit shifts; the compiler decodes with arithmetic, so this is a second opinion. */
function vlq(field: string): number[] {
	const values: number[] = [];
	let value = 0;
	let shift = 0;
	for (const character of field) {
		const digit = BASE64.indexOf(character);
		value += (digit & 31) * 2 ** shift;
		shift += 5;
		if ((digit & 32) === 0) {
			values.push(value % 2 === 1 ? -Math.floor(value / 2) : value / 2);
			value = 0;
			shift = 0;
		}
	}
	return values;
}

/** The lines of a source map as absolute positions: for every segment, where it starts in the output and where it comes from. */
function decode(
	mappings: string,
): { generatedColumn: number; sourceLine: number | undefined; sourceColumn: number | undefined }[][] {
	let sourceLine = 0;
	let sourceColumn = 0;
	return mappings.split(";").map((group) => {
		let generatedColumn = 0;
		return group
			.split(",")
			.filter((field) => field !== "")
			.map((field) => {
				const values = vlq(field);
				generatedColumn += values[0] ?? Number.NaN;
				if (values.length === 1) return { generatedColumn, sourceLine: undefined, sourceColumn: undefined };
				sourceLine += values[2] ?? Number.NaN;
				sourceColumn += values[3] ?? Number.NaN;
				return { generatedColumn, sourceLine, sourceColumn };
			});
	});
}

describe("loadTypeScript", () => {
	it("returns the compiler the package depends on", () => {
		const compiler = loadTypeScript();

		assert.equal(compiler.version, ts.version);
		assert.equal(typeof compiler.createSourceFile, "function");
	});
});

describe("libPaths", () => {
	it("names the main ES2022 library file and the files it is built from, all inside the library directory", () => {
		const paths = libPaths(ts);

		assert.equal(paths[0], join(LIBRARY, "lib.es2022.d.ts"));
		assert.ok(paths.length > 1, "only the main library file was named");
		for (const path of paths) {
			assert.ok(existsSync(path), `${path} does not exist`);
			assert.equal(dirname(path), LIBRARY);
		}
		assert.deepEqual([...paths].sort(), [...new Set(paths)].sort(), "a library file was named twice");
		assert.ok(paths.includes(join(LIBRARY, "lib.es2022.array.d.ts")));
		assert.ok(paths.includes(join(LIBRARY, "lib.es2022.string.d.ts")));
		// The DOM and the host objects that `lib.es2022.full` brings along are left out.
		assert.ok(!paths.some((path) => path.includes(".full.")));
	});

	it("names every file a directive of the main library file refers to", () => {
		const main = ts.sys.readFile(join(LIBRARY, "lib.es2022.d.ts")) ?? "";
		const referenced = Array.from(main.matchAll(/\/\/\/\s*<reference\s+lib="(es2022(?:\.[a-z0-9]+)+)"\s*\/>/g), (match) =>
			join(LIBRARY, `lib.${match[1]}.d.ts`),
		);

		assert.ok(referenced.length > 0, "the main library file refers to no file");
		for (const path of referenced) assert.ok(libPaths(ts).includes(path), `${path} is missing`);
	});

	it("throws when the installed compiler carries no main library file", () => {
		const withoutLibrary = {
			...ts,
			sys: {
				...ts.sys,
				readFile: (path: string): string | undefined => (path.endsWith("lib.es2022.d.ts") ? undefined : ts.sys.readFile(path)),
			},
		} as typeof ts;

		assert.throws(() => libPaths(withoutLibrary), /has no lib\.es2022\.d\.ts in .*; install the dependencies again/);
	});
});

describe("createProgram", () => {
	it("wraps the script in the async function and compiles it as a global script", () => {
		const text = 'const a = await agent("a").ask("Look.");\nreturn a;';

		const { program, sourceFile, checker, facadePath } = programOf(text);

		assert.equal(sourceFile.text, `${WRAPPER_HEAD}${text}\n}`);
		assert.equal(sourceFile.fileName, "/virtual/workflow.ts");
		assert.equal(scriptStart(sourceFile), WRAPPER_HEAD.length);
		assert.equal(ts.isExternalModule(sourceFile), false);
		assert.equal(facadePath, FACADE_PATH);
		assert.equal(program.getSourceFile(FACADE_PATH)?.text, FACADE);
		assert.equal(typeof checker.getSymbolAtLocation, "function");
		assert.deepEqual(scriptDiagnostics(program, sourceFile), []);
	});

	it("compiles with the project options, and with nothing but the ES2022 library", () => {
		const { program } = programOf("return 1;");
		const options = program.getCompilerOptions();

		assert.equal(options.strict, true);
		assert.equal(options.target, ts.ScriptTarget.ES2020);
		assert.equal(options.module, ts.ModuleKind.ESNext);
		assert.equal(options.moduleResolution, ts.ModuleResolutionKind.Bundler);
		assert.deepEqual(options.types, []);
		assert.equal(options.noEmitOnError, false);
		assert.equal(options.sourceMap, true);
		assert.equal(options.removeComments, false);
		assert.equal(options.skipLibCheck, true);
		assert.ok(options.lib?.includes("lib.es2022.d.ts"));
		assert.ok(options.lib?.includes("lib.es2022.array.d.ts"));

		const files = program.getSourceFiles().map((file) => file.fileName);
		assert.ok(files.includes(join(LIBRARY, "lib.es2022.d.ts")));
		assert.ok(files.includes(join(LIBRARY, "lib.es2022.error.d.ts")));
		assert.ok(files.includes(join(LIBRARY, "lib.es5.d.ts")));
		assert.ok(!files.some((file) => file.includes("lib.dom")), "the DOM library is in the program");
		assert.ok(!files.some((file) => file.includes("/@types/")), "a package of type declarations is in the program");
	});

	it("reads the script and the facade from memory, whatever lies on disk under their names", () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-subflow-program-"));
		try {
			const path = join(directory, "script.ts");
			const facade = join(directory, "facade.d.ts");
			writeFileSync(path, "this is on disk and is not {{{ TypeScript");
			writeFileSync(facade, "neither is this ;;;");

			const { program, sourceFile } = createProgram({
				script: { text: 'return (await agent("a")).ask("Look.");', path },
				mode: "run",
				facadeSource: FACADE,
				facadePath: facade,
			});

			assert.equal(sourceFile.text, `${WRAPPER_HEAD}return (await agent("a")).ask("Look.");\n}`);
			assert.equal(program.getSourceFile(facade)?.text, FACADE);
			assert.deepEqual(scriptDiagnostics(program, sourceFile), []);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("reads a script of any TypeScript file name as TypeScript, and refuses any other file name", () => {
		// A generic arrow function is not JSX: it is an error in a `.tsx` file and fine in TypeScript.
		const text = "const identity = <T>(value: T) => value;\nreturn identity(1).toFixed(2);";

		for (const path of ["/virtual/draft.workflow.ts", "/virtual/snippet.tsx", "/virtual/a.b.ts"]) {
			const { program, sourceFile } = programOf(text, path);

			assert.deepEqual(scriptDiagnostics(program, sourceFile), [], path);
		}

		// The compiler leaves a file of another name out of the program without a word.
		for (const path of ["/virtual/snippet", "/virtual/snippet.txt", "/virtual/snippet.js", "/virtual/snippet.d.ts"]) {
			assert.throws(() => programOf(text, path), /is not named as a TypeScript file: its name must end in "\.ts" or "\.tsx"/);
		}
	});

	it("refuses the facade of a run for an eval program", () => {
		assert.throws(
			() =>
				createProgram({
					script: { text: "return 1;", path: "/virtual/snippet.ts" },
					mode: "eval",
					facadeSource: "/* @run-only:start */\ndeclare function agent(): void;\n/* @run-only:end */",
					facadePath: FACADE_PATH,
				}),
			/still holds declarations that only a run has/,
		);
	});

	it("refuses a script and a facade that are the same file", () => {
		const same = "/virtual/same.ts";

		assert.throws(
			() => createProgram({ script: { text: "return 1;", path: same }, mode: "run", facadeSource: FACADE, facadePath: same }),
			/cannot be the same file/,
		);
	});
});

describe("scriptDiagnostics", () => {
	it("returns the syntactic and the semantic diagnostics of the script, on the lines of the script and sorted", () => {
		const { program, sourceFile } = programOf(
			lines('const a: number = "x";', "const b = ;", "const c: string = 1;", "const d = missing;"),
		);

		const diagnostics = scriptDiagnostics(program, sourceFile);

		assert.deepEqual(
			diagnostics.map(({ code, line }) => [code, line]),
			[
				["TS2322", 1],
				["TS1109", 2],
				["TS2322", 3],
				["TS2304", 4],
			],
		);
		assert.equal(diagnostics[0]?.column, 7);
		assert.equal(diagnostics[0]?.message, "Type 'string' is not assignable to type 'number'.");
	});

	it("stands a diagnostic that names no position of the script at its first character", () => {
		// A program built by hand, with an option the compiler cannot make sense of.
		const options: ts.CompilerOptions = { strict: true, target: ts.ScriptTarget.ES2020, lib: ["lib.no-such-library.d.ts"] };
		const disk = ts.createCompilerHost(options, true);
		const host: ts.CompilerHost = {
			...disk,
			getSourceFile: (fileName, languageVersionOrOptions) =>
				fileName === "/virtual/workflow.ts"
					? ts.createSourceFile(fileName, `${WRAPPER_HEAD}return 1;\n}`, languageVersionOrOptions)
					: disk.getSourceFile(fileName, languageVersionOrOptions),
		};
		const program = ts.createProgram({ rootNames: ["/virtual/workflow.ts"], options, host });
		const sourceFile = program.getSourceFile("/virtual/workflow.ts");
		assert.ok(sourceFile);

		const diagnostics = scriptDiagnostics(program, sourceFile);

		assert.ok(diagnostics.length > 0, "the option produced no diagnostic");
		assert.deepEqual(
			diagnostics.map(({ line, column }) => [line, column]),
			diagnostics.map(() => [1, 1]),
		);
	});
});

describe("emitBody", () => {
	it("returns what stands between the head of the function and its closing brace", () => {
		const { program, sourceFile } = programOf("const a = 1;\nreturn a;");

		const { js, sourceMap } = emitBody(program, sourceFile, {});

		assert.equal(js, "    const a = 1;\n    return a;\n");
		assert.ok(!js.startsWith("async function"), js);
		assert.ok(!js.includes("use strict"), js);
		assert.ok(!js.includes("//# sourceMappingURL="), js);
		assert.equal(sourceMap.version, 3);
		assert.deepEqual(sourceMap.sources, ["workflow.ts"]);
		// One line of mappings per line of the body, and none for the lines that were cut off.
		assert.equal(decode(sourceMap.mappings).length, 2);
		assert.deepEqual(decode(sourceMap.mappings)[0]?.[0], { generatedColumn: 4, sourceLine: 1, sourceColumn: 0 });
		assert.deepEqual(decode(sourceMap.mappings)[1]?.[0], { generatedColumn: 4, sourceLine: 2, sourceColumn: 0 });
	});

	it("returns an empty body for an empty script", () => {
		const { program, sourceFile } = programOf("");

		const { js, sourceMap } = emitBody(program, sourceFile, {});

		assert.equal(js, "");
		assert.equal(sourceMap.mappings, "");
	});

	it("keeps the comments of the script", () => {
		const { program, sourceFile } = programOf("// A note.\nconst a = 1; /* beside */");

		const { js } = emitBody(program, sourceFile, {});

		assert.equal(js, "    // A note.\n    const a = 1; /* beside */\n");
	});

	it("emits for ES2020, which keeps what that target knows and rewrites what it does not", () => {
		const { program, sourceFile } = programOf("let a = 0;\na ??= 1;\nreturn a?.toString();");

		const { js } = emitBody(program, sourceFile, {});

		assert.ok(js.includes("a?.toString()"), js);
		assert.ok(!js.includes("??="), js);
	});

	it("maps nothing outside the body", () => {
		const { program, sourceFile } = programOf("const a = 1;\nreturn a;");
		const { js, sourceMap } = emitBody(program, sourceFile, {});
		const script: CompiledScript = { ...scriptWithMappings(sourceMap.mappings), js, sourceMap };

		assert.deepEqual(parseLocation(script, 1, 5), { line: 1, column: 1 });
		assert.deepEqual(parseLocation(script, 2, 12), { line: 2, column: 8 });
		assert.equal(parseLocation(script, 0, 1), undefined);
		assert.equal(parseLocation(script, 3, 1), undefined);
	});

	it("applies the transformers it is given", () => {
		const { program, sourceFile } = programOf('return await world.run("ls");');
		const quoted: ts.TransformerFactory<ts.SourceFile> = (context) => {
			const visit = (node: ts.Node): ts.VisitResult<ts.Node> =>
				ts.isStringLiteral(node)
					? context.factory.createStringLiteral(`'${node.text}'`)
					: ts.visitEachChild(node, visit, context);
			return (file) => visit(file) as ts.SourceFile;
		};

		const { js } = emitBody(program, sourceFile, { before: [quoted] });

		assert.equal(js, "    return await world.run(\"'ls'\");\n");
	});

	it("throws when TypeScript skips the output of the file it was handed", () => {
		const { program } = programOf('return await world.run("ls");');
		const facade = program.getSourceFile(FACADE_PATH);
		assert.ok(facade, "the facade is not in the program");

		assert.throws(
			() => emitBody(program, facade, {}),
			/did not emit the JavaScript of \/virtual\/facade\.d\.ts: no reason was given/,
		);
	});

	it("throws when the emitter did not emit the script as the wrapper function", () => {
		const { program, sourceFile } = programOf("return 1;");
		const renamed: ts.TransformerFactory<ts.SourceFile> = (context) => {
			const visit = (node: ts.Node): ts.VisitResult<ts.Node> =>
				ts.isFunctionDeclaration(node) && node.name?.text === "__workflow"
					? context.factory.updateFunctionDeclaration(
							node,
							node.modifiers,
							node.asteriskToken,
							context.factory.createIdentifier("workflowMoved"),
							node.typeParameters,
							node.parameters,
							node.type,
							node.body,
						)
					: ts.visitEachChild(node, visit, context);
			return (file) => visit(file) as ts.SourceFile;
		};

		assert.throws(
			() => emitBody(program, sourceFile, { before: [renamed] }),
			/TypeScript did not emit the script as a function that starts with "async function __workflow"/,
		);
	});

	it("throws when what follows the body is not the closing brace of the function", () => {
		const { program, sourceFile } = programOf("return 1;");
		const withTrailing: ts.TransformerFactory<ts.SourceFile> = (context) => (file) =>
			context.factory.updateSourceFile(file, [
				...file.statements,
				context.factory.createExpressionStatement(context.factory.createIdentifier("trailing")),
			]);

		assert.throws(
			() => emitBody(program, sourceFile, { before: [withTrailing] }),
			/did not close the function it emitted the script as/,
		);
	});

	it("throws when a helper stands above the function, instead of dropping it and letting the script fail where it is used", () => {
		const { program, sourceFile } = programOf("return 1;");
		const withHelper: ts.TransformerFactory<ts.SourceFile> = (context) => (file) =>
			context.factory.updateSourceFile(file, [
				context.factory.createVariableStatement(
					undefined,
					context.factory.createVariableDeclarationList(
						[
							context.factory.createVariableDeclaration(
								context.factory.createIdentifier("__classPrivateFieldGet"),
								undefined,
								undefined,
								context.factory.createArrowFunction(
									undefined,
									undefined,
									[],
									undefined,
									undefined,
									context.factory.createIdentifier("undefined"),
								),
							),
						],
						ts.NodeFlags.Const,
					),
				),
				...file.statements,
			]);

		assert.throws(
			() => emitBody(program, sourceFile, { before: [withHelper] }),
			/put 1 line above the function it emitted the script as, which the body cannot carry \(__classPrivateFieldGet\)/,
		);
	});
});

describe("parseLocation", () => {
	it("reads the fields of a source map as the format writes them", () => {
		// AACA: a segment that starts at column 0 and comes from the first line below the wrapper's head, column 0.
		assert.deepEqual(parseLocation(scriptWithMappings("AACA"), 1, 1), { line: 1, column: 1 });
		// The generated column of every line starts at 0 again, the source position carries on.
		assert.deepEqual(parseLocation(scriptWithMappings("AACA;IAAI"), 2, 5), { line: 1, column: 5 });
		// A negative delta goes back.
		assert.deepEqual(parseLocation(scriptWithMappings("AACI;IAAJ"), 1, 1), { line: 1, column: 5 });
		assert.deepEqual(parseLocation(scriptWithMappings("AACI;IAAJ"), 2, 5), { line: 1, column: 1 });
		// A field of two digits.
		assert.deepEqual(parseLocation(scriptWithMappings("AACgB"), 1, 1), { line: 1, column: 17 });
		// A name index is read and ignored.
		assert.deepEqual(parseLocation(scriptWithMappings("AACAA"), 1, 1), { line: 1, column: 1 });
	});

	it("lets the last segment that starts at or before the column own the position", () => {
		// Line 1: column 0 comes from line 1, column 1 comes from line 2, and column 5 is output that came from nowhere.
		const script = scriptWithMappings("AACA,CACC,I");

		assert.deepEqual(parseLocation(script, 1, 1), { line: 1, column: 1 });
		assert.deepEqual(parseLocation(script, 1, 2), { line: 2, column: 2 });
		assert.deepEqual(parseLocation(script, 1, 5), { line: 2, column: 2 });
		assert.equal(parseLocation(script, 1, 6), undefined);
		assert.equal(parseLocation(script, 1, 60), undefined);
	});

	it("returns undefined for a position no segment covers", () => {
		assert.equal(parseLocation(scriptWithMappings("AACA;;AACA"), 2, 1), undefined);
		assert.equal(parseLocation(scriptWithMappings("AACA;;AACA"), 4, 1), undefined);
		assert.equal(parseLocation(scriptWithMappings(""), 1, 1), undefined);
		assert.equal(parseLocation(scriptWithMappings("AACA"), 0, 1), undefined);
		assert.equal(parseLocation(scriptWithMappings("AACA"), 1, 0), undefined);
		assert.equal(parseLocation(scriptWithMappings("AACA"), 1.5, 1), undefined);
		assert.equal(parseLocation(scriptWithMappings("AACA"), Number.NaN, 1), undefined);
	});

	it("throws on a source map it cannot read", () => {
		assert.throws(() => parseLocation(scriptWithMappings("!"), 1, 1), /not base64/);
		assert.throws(() => parseLocation(scriptWithMappings("g"), 1, 1), /in the middle of a number/);
		assert.throws(() => parseLocation(scriptWithMappings("AA"), 1, 1), /without a position/);
	});
});
