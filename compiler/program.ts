/**
 * The virtual TypeScript program a workflow script is compiled in, and what is built around it:
 * where the installed compiler keeps its library files, how the diagnostics of a script become
 * script coordinates, how the JavaScript and its source map are captured, and how a position in
 * that JavaScript is mapped back into the script.
 *
 * A script is the body of a wrapper file, `async function __workflow() {\n<script>\n}`. The wrapper
 * has one line above the script, so the wrapper's line `n`, counted from zero, is the script's line
 * `n`, counted from one. Every line and column this module reports is 1-based in the script.
 */
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import ts from "typescript";

import type { CompiledScript, Diagnostic, ScriptSource, SourceMap } from "./types.ts";

const require = createRequire(import.meta.url);

/** The first line of the wrapper file a script is compiled as; the script follows it. */
const WRAPPER_HEAD = "async function __workflow() {\n";

/** How the emitter prints the wrapper function, whatever stands above it. */
const WRAPPER_EMITTED_HEAD = "async function __workflow";

/** The start of the comment the emitter appends after the closing brace when a source map is written. */
const SOURCE_MAPPING_COMMENT = "//# sourceMappingURL=";

/** A directive the emitter puts first in a file, as `"use strict";`, which is the only line allowed above the wrapper. */
const DIRECTIVE = /^\s*"(?:[^"\\]|\\.)*";\s*$/;

/** The name a helper function is declared under, as `var __classPrivateFieldGet = …` declares one. */
const HELPER_NAME = /^(?:var|let|const|function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;

/** The main file of the ES2022 standard library. */
const MAIN_LIBRARY = "lib.es2022.d.ts";

/** A `/// <reference lib="es2022.x" />` line of the main library file, which names a file that library is built from. */
const LIBRARY_REFERENCE = /\/\/\/\s*<reference\s+lib="(es2022(?:\.[a-z0-9]+)+)"\s*\/>/g;

/** The marker comment that opens the declarations only a run has; the facade of an eval program must not hold it. */
const RUN_ONLY_START = "/* @run-only:start */";

/** The script kind the two in-memory files are parsed as: TypeScript, whatever their names say. */
const MEMORY_SCRIPT_KIND = ts.ScriptKind.TS;

/** The name of a file the compiler loads as a script: TypeScript, but no declaration file, which holds nothing to run. */
const SCRIPT_FILE_NAME = /(?<!\.d)\.tsx?$/;

/** The alphabet base64 VLQ fields are written with. */
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * One segment of a source map line: the generated column a stretch of output starts at, and the
 * position it was emitted from. A segment without a source marks output that came from nowhere.
 */
interface Mapping {
	readonly generatedColumn: number;
	readonly source?: { readonly index: number; readonly line: number; readonly column: number; readonly name?: number };
}

/** The TypeScript module the compiler uses: the one this package depends on. */
export function loadTypeScript(): typeof import("typescript") {
	return ts;
}

/**
 * The library files a script is compiled against, read from the installed `typescript` package:
 * `lib.es2022.d.ts`, then every `es2022.*` file the directives of that file name.
 */
export function libPaths(ts: typeof import("typescript")): string[] {
	const directory = join(dirname(require.resolve("typescript/package.json")), "lib");
	const main = join(directory, MAIN_LIBRARY);
	const text = ts.sys.readFile(main);
	if (text === undefined) {
		throw new Error(`The typescript package has no ${MAIN_LIBRARY} in ${directory}; install the dependencies again.`);
	}
	const pieces = Array.from(text.matchAll(LIBRARY_REFERENCE), (match) => join(directory, `lib.${match[1]}.d.ts`));
	return [main, ...pieces];
}

/** What `createProgram` compiles: a script, under the facade of one mode. */
export interface ProgramOptions {
	/** The script, compiled as the body of the wrapper file. Its path must be the name of a TypeScript file. */
	script: ScriptSource;
	/** `"run"` for a workflow script, `"eval"` for a snippet, which has a smaller facade. */
	mode: "run" | "eval";
	/** The text of the facade declarations the script is checked against. */
	facadeSource: string;
	/** The path the facade is compiled under, which the facade calls of the script are told by. */
	facadePath: string;
}

/** The program of one script, with the parts of it the other compiler modules work on. */
export interface ScriptProgram {
	program: ts.Program;
	/** The wrapper file, which holds the script from `scriptStart` on. */
	sourceFile: ts.SourceFile;
	checker: ts.TypeChecker;
	/** The path the facade was compiled under, which `classifyFacadeCall` tells facade calls by. */
	facadePath: string;
}

/**
 * Builds the program of a script: the wrapper file and the facade come from memory, the standard
 * library from the installed `typescript` package.
 *
 * @throws When the path of the script is not the name of a TypeScript file, which the compiler
 *   would silently leave out of the program; when the facade of an eval program still holds the
 *   declarations only a run has; when the script and the facade are the same file.
 */
export function createProgram(options: ProgramOptions): ScriptProgram {
	if (options.mode === "eval" && options.facadeSource.includes(RUN_ONLY_START)) {
		throw new Error("The facade of an eval program still holds declarations that only a run has.");
	}
	if (!SCRIPT_FILE_NAME.test(options.script.path)) {
		throw new Error(
			`The script "${options.script.path}" is not named as a TypeScript file: its name must end in ".ts" or ".tsx".`,
		);
	}
	const libraries = libPaths(ts);
	const compilerOptions: ts.CompilerOptions = {
		strict: true,
		target: ts.ScriptTarget.ES2020,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		lib: libraries.map((file) => basename(file)),
		types: [],
		noEmitOnError: false,
		sourceMap: true,
		removeComments: false,
		skipLibCheck: true,
	};
	const files = new Map<string, string>([
		[resolve(options.script.path), `${WRAPPER_HEAD}${options.script.text}\n}`],
		[resolve(options.facadePath), options.facadeSource],
	]);
	if (files.size !== 2) {
		throw new Error(`The script and the facade cannot be the same file: ${options.script.path}`);
	}

	// The base host reads and writes like the compiler does on the command line. It is changed
	// below to answer for the two in-memory files first, and never to write anything.
	const host = ts.createCompilerHost(compilerOptions, true);
	const readFromDisk = host.getSourceFile.bind(host);
	const existsOnDisk = host.fileExists;
	const readTextFromDisk = host.readFile;
	host.getSourceFile = (fileName, languageVersionOrOptions) => {
		const text = files.get(resolve(fileName));
		// Parsed with the newest syntax the compiler knows: the target decides what is emitted, not what is read.
		return text === undefined
			? readFromDisk(fileName, languageVersionOrOptions)
			: ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, MEMORY_SCRIPT_KIND);
	};
	host.fileExists = (fileName) => files.has(resolve(fileName)) || existsOnDisk(fileName);
	host.readFile = (fileName) => files.get(resolve(fileName)) ?? readTextFromDisk(fileName);
	host.getDefaultLibLocation = () => dirname(libraries[0]);
	host.writeFile = () => {};

	const { facadePath, script } = options;
	const program = ts.createProgram({ rootNames: [facadePath, script.path], options: compilerOptions, host });
	const sourceFile = program.getSourceFile(script.path);
	if (sourceFile === undefined) {
		throw new Error(`The script ${script.path} could not be read into the compiler program.`);
	}
	return { program, sourceFile, checker: program.getTypeChecker(), facadePath };
}

/** Where the script begins in its wrapper file: the offset of its first character. */
export function scriptStart(sourceFile: ts.SourceFile): number {
	const endOfHead = sourceFile.text.indexOf("\n");
	return endOfHead < 0 ? sourceFile.text.length : endOfHead + 1;
}

/**
 * The names a text declares values under at its top level, read as TypeScript without a program:
 * the functions, the classes, the enums, and the variables it declares there. A declaration file
 * is what this is for, the facade of a script among others, whose globals a script cannot declare
 * at its own top level.
 */
export function declaredNames(text: string): ReadonlySet<string> {
	const sourceFile = ts.createSourceFile("declarations.d.ts", text, ts.ScriptTarget.Latest, true, MEMORY_SCRIPT_KIND);
	const names = new Set<string>();
	const variables = (list: ts.VariableDeclarationList): void => {
		for (const declaration of list.declarations) {
			if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
		}
	};
	for (const statement of sourceFile.statements) {
		if (ts.isVariableStatement(statement)) variables(statement.declarationList);
		else if (
			(ts.isFunctionDeclaration(statement) ||
				ts.isClassDeclaration(statement) ||
				ts.isEnumDeclaration(statement) ||
				ts.isModuleDeclaration(statement)) &&
			statement.name !== undefined &&
			ts.isIdentifier(statement.name)
		) {
			names.add(statement.name.text);
		}
	}
	return names;
}

/**
 * Returns the diagnostics of a script in a stable order: by line, then column, then code, then
 * message. The list is copied; the one given is left alone.
 */
export function sortDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
	return [...diagnostics].sort(
		(left, right) =>
			left.line - right.line ||
			left.column - right.column ||
			left.code.localeCompare(right.code) ||
			left.message.localeCompare(right.message),
	);
}

/** One compiler diagnostic as the script sees it. A diagnostic that names no position of the script stands at its first character. */
function toDiagnostic(diagnostic: ts.Diagnostic, sourceFile: ts.SourceFile): Diagnostic {
	const code = `TS${diagnostic.code}`;
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
	if (diagnostic.file === undefined || diagnostic.file !== sourceFile || diagnostic.start === undefined) {
		return { line: 1, column: 1, message, code };
	}
	// The wrapper's 0-based line is the script's 1-based line.
	const { line, character } = ts.getLineAndCharacterOfPosition(sourceFile, diagnostic.start);
	return { line, column: character + 1, message, code };
}

/**
 * The syntactic, semantic, and configuration diagnostics of a script, in script coordinates and in
 * a stable order. A problem of the configuration names no position and stands at line 1, column 1.
 */
export function scriptDiagnostics(program: ts.Program, sourceFile: ts.SourceFile): Diagnostic[] {
	return sortDiagnostics(
		[
			...program.getOptionsDiagnostics(),
			...program.getGlobalDiagnostics(),
			...program.getSyntacticDiagnostics(sourceFile),
			...program.getSemanticDiagnostics(sourceFile),
		].map((diagnostic) => toDiagnostic(diagnostic, sourceFile)),
	);
}

/** The JavaScript of a script, cut down to the body of the wrapper function, with the source map of that body. */
export interface EmittedBody {
	/** The body of the async function: line 1 is the first statement of the script. */
	js: string;
	/** Maps a position of `js` (line 1 is the first line of `js`) to a position of the wrapper file. */
	sourceMap: SourceMap;
}

/**
 * Emits a script with the given transformers and returns the JavaScript of its body and the source
 * map of that body.
 *
 * @throws When TypeScript skips the output or reports an error while emitting, which it does not
 *   do for a script that has no diagnostics left; and when it puts a helper function above the
 *   wrapper, which the analyzer refuses a script for before this is reached.
 */
export function emitBody(program: ts.Program, sourceFile: ts.SourceFile, transformers: ts.CustomTransformers): EmittedBody {
	let javascript: string | undefined;
	let mapText: string | undefined;
	// The emitter writes the map and the JavaScript as two files, each through this callback.
	const emitted = program.emit(
		sourceFile,
		(fileName, text) => {
			if (fileName.endsWith(".map")) mapText ??= text;
			else javascript ??= text;
		},
		undefined,
		false,
		transformers,
	);
	if (emitted.emitSkipped || javascript === undefined || mapText === undefined) {
		throw new Error(`TypeScript did not emit the JavaScript of ${sourceFile.fileName}: ${messagesOf(emitted.diagnostics)}`);
	}
	const errors = emitted.diagnostics.filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
	if (errors.length > 0) {
		throw new Error(`TypeScript reported errors while emitting ${sourceFile.fileName}: ${messagesOf(errors)}`);
	}
	const { js, firstLine, lines } = cutBody(javascript);
	return { js, sourceMap: rebaseSourceMap(mapText, firstLine, lines) };
}

function messagesOf(diagnostics: readonly ts.Diagnostic[]): string {
	const messages = diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
	return messages.length === 0 ? "no reason was given" : messages.join("; ");
}

/** The body cut out of an emitted file: its text, the emitted line it starts on, and how many lines it has. */
interface CutBody {
	js: string;
	firstLine: number;
	lines: number;
}

/**
 * Cuts the emitted file down to the body of the wrapper function. Above the body stand the lines
 * the emitter puts first, the directives, and then the head of the function; below it the closing
 * brace and the comment that names the source map. Neither belongs to the body.
 *
 * A helper function the emitter puts up there belongs to no body the sandbox loads: the analyzer
 * refuses what needs one, so one found here is a construct it does
 * not know, and the script is refused rather than left to fail where the helper is first used.
 */
function cutBody(text: string): CutBody {
	const lines = text.split("\n");
	const head = lines.findIndex((line) => line.startsWith(WRAPPER_EMITTED_HEAD));
	if (head < 0) {
		throw new Error(`TypeScript did not emit the script as a function that starts with "${WRAPPER_EMITTED_HEAD}".`);
	}
	const helpers = lines
		.slice(0, head)
		.filter((line) => line.trim() !== "" && !DIRECTIVE.test(line))
		.map((line) => HELPER_NAME.exec(line)?.[1] ?? line.trim());
	if (helpers.length > 0) {
		throw new Error(
			`TypeScript put ${helpers.length} line${helpers.length === 1 ? "" : "s"} above the function it emitted the script as, ` +
				`which the body cannot carry (${[...new Set(helpers)].join(", ")}): ` +
				"the script uses a construct the sandbox has no helpers for.",
		);
	}
	// The source map comment, and whatever is blank, follows the closing brace.
	let last = lines.length - 1;
	while (last > head && (lines[last].trim() === "" || lines[last].startsWith(SOURCE_MAPPING_COMMENT))) last--;
	if (!lines[last].endsWith("}")) {
		throw new Error("TypeScript did not close the function it emitted the script as.");
	}
	const body = lines.slice(head + 1, last);
	return { js: body.length === 0 ? "" : `${body.join("\n")}\n`, firstLine: head + 1, lines: body.length };
}

/**
 * Rewrites a source map of the emitted file so that it describes the body alone: only the mappings
 * of the `lines` lines the body starts at are kept, and their deltas are computed afresh, so the
 * map stands on its own and maps nothing outside the body. The source positions are left as they
 * are: they point into the wrapper file, whose line `n`, counted from zero, is the script's line
 * `n`, counted from one.
 */
function rebaseSourceMap(mapText: string, firstLine: number, lines: number): SourceMap {
	const map: unknown = JSON.parse(mapText);
	if (typeof map !== "object" || map === null || typeof (map as SourceMap).mappings !== "string") {
		throw new Error("The source map TypeScript produced could not be read.");
	}
	const { mappings, ...rest } = map as SourceMap;
	return { ...rest, mappings: encodeMappings(decodeMappings(mappings).slice(firstLine, firstLine + lines)) };
}

function decodeVlq(field: string): number[] {
	const values: number[] = [];
	let at = 0;
	while (at < field.length) {
		// Arithmetic rather than bit shifts, so a field can hold any number JavaScript can.
		let value = 0;
		let place = 1;
		let digit: number;
		do {
			if (at >= field.length) throw new Error("A segment of the source map ends in the middle of a number.");
			const character = field[at++];
			digit = BASE64_ALPHABET.indexOf(character);
			if (digit < 0) throw new Error(`A segment of the source map holds "${character}", which is not base64.`);
			value += (digit & 31) * place;
			place *= 32;
		} while (digit & 32);
		const negative = value % 2 === 1;
		value = Math.floor(value / 2);
		values.push(negative ? -value : value);
	}
	if (values.length === 0) throw new Error("A segment of the source map is empty.");
	return values;
}

function encodeVlq(value: number): string {
	// The sign travels in the lowest bit.
	let remaining = value < 0 ? -value * 2 + 1 : value * 2;
	let field = "";
	do {
		let digit = remaining % 32;
		remaining = Math.floor(remaining / 32);
		if (remaining > 0) digit += 32;
		field += BASE64_ALPHABET[digit];
	} while (remaining > 0);
	return field;
}

/** The lines of a source map's `mappings` field, each as the segments it holds, in absolute values. */
function decodeMappings(mappings: string): Mapping[][] {
	const lines: Mapping[][] = [];
	let index = 0;
	let line = 0;
	let column = 0;
	let name = 0;
	for (const group of mappings.split(";")) {
		const segments: Mapping[] = [];
		let generatedColumn = 0;
		for (const field of group.split(",")) {
			if (field.length === 0) continue;
			const values = decodeVlq(field);
			generatedColumn += values[0];
			if (values.length === 1) {
				segments.push({ generatedColumn });
				continue;
			}
			if (values.length < 4) throw new Error("A segment of the source map names a source without a position.");
			index += values[1];
			line += values[2];
			column += values[3];
			if (values.length >= 5) name += values[4];
			segments.push({ generatedColumn, source: { index, line, column, name: values.length >= 5 ? name : undefined } });
		}
		lines.push(segments);
	}
	return lines;
}

/** The inverse of `decodeMappings`: the lines as deltas from the segment before, as the source map format stores them. */
function encodeMappings(lines: readonly Mapping[][]): string {
	let index = 0;
	let line = 0;
	let column = 0;
	let name = 0;
	return lines
		.map((segments) => {
			let generatedColumn = 0;
			return segments
				.map((segment) => {
					let field = encodeVlq(segment.generatedColumn - generatedColumn);
					generatedColumn = segment.generatedColumn;
					const source = segment.source;
					if (source !== undefined) {
						field += encodeVlq(source.index - index) + encodeVlq(source.line - line) + encodeVlq(source.column - column);
						index = source.index;
						line = source.line;
						column = source.column;
						if (source.name !== undefined) {
							field += encodeVlq(source.name - name);
							name = source.name;
						}
					}
					return field;
				})
				.join(",");
		})
		.join(";");
}

/**
 * Maps a position in the JavaScript of a script back to the script.
 *
 * Both positions are 1-based. `line` 1 is the first line of `script.js`, so a caller who has the
 * line of a stack frame in a file that holds more than the script subtracts what stands above it
 * first. The result is `undefined` when nothing maps to the position: a line without mappings, a
 * column before the first segment of its line, or output that the compiler made up.
 */
export function parseLocation(
	script: CompiledScript,
	line: number,
	column: number,
): { line: number; column: number } | undefined {
	if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 1) return undefined;
	const segments = decodeMappings(script.sourceMap.mappings)[line - 1];
	if (segments === undefined) return undefined;
	// The last segment that starts at or before the column owns the position.
	let owner: Mapping | undefined;
	for (const segment of segments) {
		if (segment.generatedColumn > column - 1) break;
		owner = segment;
	}
	if (owner?.source === undefined) return undefined;
	return { line: owner.source.line, column: owner.source.column + 1 };
}
