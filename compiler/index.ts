/**
 * The entry of the compiler: it turns a workflow script, or the fill of one of its holes, into what
 * the runtime runs.
 *
 * A script is checked by TypeScript and by the rules of the analyzer, every typed ask gets the
 * schema its answer is validated against, and the script is emitted as the body of an async
 * function whose facade calls carry what the sandbox needs. A fill is compiled in place, where its
 * hole stands, against the whole script.
 *
 * Also here: the two facades a script is checked against, and the mapping of a stack frame of the
 * running script back into the script.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { analyzeScript, assignedOutside, classifyFacadeCall, type FacadeCallKind } from "./analyze.ts";
import {
	createProgram,
	declaredNames,
	emitBody,
	parseLocation,
	scriptDiagnostics,
	scriptStart,
	sortDiagnostics,
} from "./program.ts";
import { typeToSchema } from "./schema.ts";
import { createAfterTransformer, createBeforeTransformer, FILL_BODY_MARKER, PHASE_VARIABLE } from "./transform.ts";
import type { CompiledScript, CompileResult, Diagnostic, SavedArg, SavedMetadata, ScriptSource } from "./types.ts";

/** The facade declarations, as the package ships them. */
const FACADE_PATH = fileURLToPath(new URL("../facade.d.ts", import.meta.url));

/** The declarations only a run has, from the marker that opens them to the marker that closes them. */
const RUN_ONLY_BLOCK = /\/\* @run-only:start \*\/[\s\S]*?\/\* @run-only:end \*\//g;

/** The comment a saved workflow starts with: `/* pi-subflow`, a new line, then JSON up to the comment's end. */
const METADATA_BLOCK = /^[ \t]*\/\*[ \t]*pi-subflow[ \t]*\r?\n([\s\S]*?)[ \t]*\*\//;

/** The rule a metadata comment breaks when it cannot be read. It follows the rule diagnostics. */
const METADATA_CODE = "9013";

/** The rule a script breaks that uses a name the compiler reserves for its own. */
const RESERVED_CODE = "9014";

/**
 * The names the compiler writes into what it emits: the marker that holds the body of a fill
 * between its two transformers, and the parameter a function takes the phase of its caller under.
 * A script that uses one anywhere is refused, since a binding of the script could then stand where
 * the compiler reads its own name.
 */
const COMPILER_NAMES: readonly string[] = [FILL_BODY_MARKER, PHASE_VARIABLE];

/** The rule a fill breaks when it assigns to a binding of the script. */
const FILL_ASSIGNMENT_CODE = "9015";

/** The rule a type argument breaks when it has no schema, the same rule the analyzer reports. */
const SCHEMA_CODE = "9010";

/** The argument types a saved workflow may declare. */
const ARGUMENT_TYPES: ReadonlySet<string> = new Set(["string", "number", "boolean", "json"]);

/** The head of the body of a filled hole, as `compileHoleFill` writes it into the effective script. */
const FILL_HEAD = "async () => {\n";

/**
 * What closes the body of a filled hole after the fill: a line break, the brace of the body, and
 * the parenthesis of the hole call.
 */
const FILL_TAIL = "\n})";

let facadeText: string | undefined;

function readFacade(): string {
	facadeText ??= readFileSync(FACADE_PATH, "utf8");
	return facadeText;
}

/** The facade of a workflow script: the declarations of `facade.d.ts` as the package ships them. */
export function runFacadeSource(): string {
	return readFacade();
}

/** The facade of a snippet: the same declarations without the blocks that only a run has. */
export function evalFacadeSource(): string {
	return readFacade().replace(RUN_ONLY_BLOCK, "");
}

let facadeGlobals: ReadonlySet<string> | undefined;

/**
 * The names the facade declares as globals, such as `log`, `args`, and `world`. The sandbox runs
 * a script in one scope with all of them, a snippet as much as a run, so a script can declare
 * none of them at its top level, and no binding with such a name can be handed to the fill of a
 * hole.
 */
export function facadeGlobalNames(): ReadonlySet<string> {
	facadeGlobals ??= declaredNames(runFacadeSource());
	return facadeGlobals;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the metadata block a saved workflow starts with. The block is left in the text: it is a
 * comment, so the compiler keeps it and nothing else sees it.
 *
 * A script that starts with no such block has no metadata. One that starts with a block that
 * cannot be read gets a diagnostic instead, so that a run never starts with arguments nobody
 * validated. Fields the block does not hold are left out, and so are the ones the record knows
 * nothing about.
 */
function readMetadata(text: string): { metadata?: SavedMetadata } | { diagnostic: Diagnostic } {
	const block = METADATA_BLOCK.exec(text);
	if (block === null) return {};
	const body = block[1] ?? "";
	const column = body.length - body.trimStart().length + 1;
	const fail = (message: string): { diagnostic: Diagnostic } => ({
		diagnostic: { line: 2, column, code: METADATA_CODE, message },
	});

	let parsed: unknown;
	try {
		parsed = JSON.parse(body.trim());
	} catch (error) {
		return fail(`The metadata comment holds no valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(parsed)) return fail("The metadata comment must hold one JSON object.");

	const { name } = parsed;
	if (typeof name !== "string" || name.length === 0) return fail('The metadata needs a "name" that is a non-empty string.');
	const metadata: SavedMetadata = { name, description: "" };
	const { description, whenToUse, args } = parsed;
	if (description !== undefined) {
		if (typeof description !== "string") return fail('The "description" of the metadata must be a string.');
		metadata.description = description;
	}
	if (whenToUse !== undefined) {
		if (typeof whenToUse !== "string") return fail('The "whenToUse" of the metadata must be a string.');
		metadata.whenToUse = whenToUse;
	}
	if (args !== undefined) {
		if (!isRecord(args)) return fail('The "args" of the metadata must be an object, with one declaration per argument.');
		const declared: Record<string, SavedArg> = {};
		for (const [key, value] of Object.entries(args)) {
			const problem = argumentOf(key, value, declared);
			if (problem !== undefined) return fail(problem);
		}
		metadata.args = declared;
	}
	return { metadata };
}

/** Reads the declaration of one argument into `declared`, and returns what is wrong with it, if anything. */
function argumentOf(key: string, value: unknown, declared: Record<string, SavedArg>): string | undefined {
	const where = `The argument "${key}" of the metadata`;
	if (!isRecord(value) || typeof value.type !== "string" || !ARGUMENT_TYPES.has(value.type)) {
		return `${where} needs a "type" that is one of ${[...ARGUMENT_TYPES].join(", ")}.`;
	}
	const { description, required } = value;
	if (description !== undefined && typeof description !== "string") {
		return `${where} has a "description" that is not a string.`;
	}
	if (required !== undefined && typeof required !== "boolean") {
		return `${where} has a "required" that is not true or false.`;
	}
	declared[key] = {
		type: value.type as SavedArg["type"],
		...(description !== undefined ? { description } : {}),
		...(required !== undefined ? { required } : {}),
		...(Object.hasOwn(value, "default") ? { default: value.default } : {}),
	};
	return undefined;
}

/** What `build` may change about the way a script is compiled. */
interface BuildOptions {
	/**
	 * Names the schema reference of a typed ask. `ordinal` counts the typed asks in source order,
	 * starting at 0, which is also the reference a script is given by default.
	 */
	referenceFor?: (call: ts.CallExpression, ordinal: number) => string;
	/**
	 * The hole call, by the offset it starts at in the script, whose body is a fill: `onBody` gets
	 * the JavaScript it was emitted to, and `onSource` its body as the script wrote it, with the
	 * checker that read it, before anything is emitted.
	 */
	capture?: {
		start: number;
		onBody: (node: ts.ArrowFunction | ts.FunctionExpression, sourceFile: ts.SourceFile) => void;
		onSource?: (body: ts.ArrowFunction | ts.FunctionExpression, checker: ts.TypeChecker) => void;
	};
}

/** The facade calls of a script of one kind, in source order. */
function facadeCalls(
	sourceFile: ts.SourceFile,
	checker: ts.TypeChecker,
	facadePath: string,
	kind: FacadeCallKind,
): ts.CallExpression[] {
	const found: ts.CallExpression[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && classifyFacadeCall(node, checker, facadePath) === kind) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return found;
}

/** Where a node of a wrapper file stands in the script it holds. */
function offsetInScript(node: ts.Node): number {
	const sourceFile = node.getSourceFile();
	return node.getStart(sourceFile) - scriptStart(sourceFile);
}

/** A diagnostic of the script as the compiler returns it: it says that it stands in the script and names the script. */
function inScript(source: ScriptSource, diagnostic: Diagnostic): Diagnostic {
	return { ...diagnostic, text: "script", path: source.path };
}

/**
 * Compiles one script: it reads the metadata, checks the script, derives the schemas, and emits
 * the body. Everything that can be wrong with the script is reported as diagnostics; whatever
 * cannot be is thrown.
 */
async function build(source: ScriptSource, mode: "run" | "eval", options: BuildOptions = {}): Promise<CompileResult> {
	const read = readMetadata(source.text);
	if ("diagnostic" in read) return { ok: false, diagnostics: [inScript(source, read.diagnostic)] };
	// The transformers use names of their own. A script that uses one too could not be told apart.
	const used = COMPILER_NAMES.find((name) => source.text.includes(name));
	if (used !== undefined) {
		const at = source.text.indexOf(used);
		return {
			ok: false,
			diagnostics: [
				inScript(source, {
					line: lineOf(source.text, at),
					column: columnOf(source.text, at),
					code: RESERVED_CODE,
					message: `${used} is a name the compiler uses; give what the script declares here another name.`,
				}),
			],
		};
	}

	const facadePath = FACADE_PATH;
	const { program, sourceFile, checker } = createProgram({
		script: source,
		mode,
		facadeSource: mode === "run" ? runFacadeSource() : evalFacadeSource(),
		facadePath,
	});
	const analysis = analyzeScript(sourceFile, checker, facadePath, mode, facadeGlobalNames());
	const diagnostics = sortDiagnostics([...scriptDiagnostics(program, sourceFile), ...analysis.diagnostics]);
	if (diagnostics.length > 0) return { ok: false, diagnostics: diagnostics.map((diagnostic) => inScript(source, diagnostic)) };

	// Every ask with a type argument gets a schema, under the reference its answer is validated by.
	const schemaRefs = new Map<ts.CallExpression, string>();
	const schemas: Record<string, unknown> = {};
	const failures: Diagnostic[] = [];
	let ordinal = 0;
	for (const call of facadeCalls(sourceFile, checker, facadePath, "ask")) {
		const typeNode = call.typeArguments?.[0];
		if (typeNode === undefined) continue;
		const reference = options.referenceFor?.(call, ordinal) ?? String(ordinal);
		ordinal++;
		const result = typeToSchema(checker, checker.getTypeFromTypeNode(typeNode));
		if (!result.ok) {
			// The wrapper's 0-based line is the script's 1-based line.
			const { line, character } = ts.getLineAndCharacterOfPosition(sourceFile, typeNode.getStart(sourceFile));
			failures.push({ line, column: character + 1, code: SCHEMA_CODE, message: result.message });
			continue;
		}
		if (Object.hasOwn(schemas, reference)) {
			throw new Error(`Two typed asks of ${source.path} share the schema reference "${reference}".`);
		}
		schemaRefs.set(call, reference);
		schemas[reference] = result.schema;
	}
	if (failures.length > 0) {
		return { ok: false, diagnostics: sortDiagnostics(failures).map((diagnostic) => inScript(source, diagnostic)) };
	}

	// The hole calls without a body, by the offset each one ends at, which is what pairs them with the analyzer's holes.
	const unfilled = new Map(
		facadeCalls(sourceFile, checker, facadePath, "hole")
			.filter((call) => call.arguments.length < 3)
			.map((call) => [call.getEnd() - scriptStart(sourceFile), call] as const),
	);
	// A hole without a body hands its fill the bindings the analyzer saw around it: those that have
	// a value where the hole runs and a name the fill can read. The analyzer's list is the snapshot.
	const snapshots = new Map<ts.CallExpression, readonly string[]>();
	for (const hole of analysis.holes) {
		const call = unfilled.get(hole.end);
		if (call !== undefined)
			snapshots.set(
				call,
				hole.bindings.map((binding) => binding.name),
			);
	}

	// A fill is compiled with its hole marked, so that the `after` transformer hands its body over.
	const captured: { node: ts.ArrowFunction | ts.FunctionExpression; sourceFile: ts.SourceFile }[] = [];
	let markBody: ts.CallExpression | undefined;
	const { capture } = options;
	if (capture !== undefined) {
		markBody = facadeCalls(sourceFile, checker, facadePath, "hole").find((call) => offsetInScript(call) === capture.start);
		if (markBody === undefined) throw new Error(`No hole of ${source.path} starts at offset ${capture.start}.`);
		const written = markBody.arguments[2];
		if (capture.onSource !== undefined && (ts.isArrowFunction(written) || ts.isFunctionExpression(written))) {
			capture.onSource(written, checker);
		}
	}
	const before = createBeforeTransformer({
		schemaRefs,
		snapshots,
		markBody,
		callPhases: analysis.callPhases,
		phaseFunctions: analysis.phaseFunctions,
		checker,
		facadePath,
	});
	const after =
		markBody === undefined ? [] : [createAfterTransformer((_index, node, file) => captured.push({ node, sourceFile: file }))];
	const emitted = emitBody(program, sourceFile, { before: [before], after });
	if (capture !== undefined) {
		const [body] = captured;
		if (captured.length !== 1 || body === undefined) {
			throw new Error(`The body of the hole at offset ${capture.start} of ${source.path} was emitted ${captured.length} times.`);
		}
		capture.onBody(body.node, body.sourceFile);
	}

	const script: CompiledScript = {
		js: emitted.js,
		sourceMap: emitted.sourceMap,
		preludeLines: 0,
		schemas,
		phases: analysis.phases,
		commands: analysis.commands,
		holes: analysis.holes,
		agentNames: analysis.agentNames,
		agentRefs: analysis.agentRefs,
		models: analysis.models,
		askCount: analysis.askCount,
		scriptHash: createHash("sha256").update(source.text, "utf8").digest("hex"),
	};
	return read.metadata === undefined ? { ok: true, script } : { ok: true, script, metadata: read.metadata };
}

/**
 * Compiles a workflow script (`"run"`) or a snippet (`"eval"`).
 *
 * The script is checked by TypeScript against the facade of the mode and by the rules of the
 * analyzer. When anything is wrong the result holds every diagnostic, in script coordinates; the
 * script does not run. Otherwise it holds the compiled script and, when the text starts with a
 * metadata block, what the block declares.
 *
 * @throws When the path of the script is not the name of a TypeScript file, when the facade cannot
 *   be read, or when the compiler fails in a way that is no fault of the script.
 */
export async function compileScript(source: ScriptSource, mode: "run" | "eval"): Promise<CompileResult> {
	return build(source, mode);
}

/** What `compileHoleFill` compiles. */
export interface HoleFillInput {
	/** The script the run started with. */
	source: ScriptSource;
	/** What compiling `source` produced. */
	script: CompiledScript;
	/** The body of the hole: its statements, nothing around them. */
	fill: ScriptSource;
}

/** What `compileHoleFill` returns: the compiled fill, or the diagnostics that keep it out of the script. */
export type HoleFillResult =
	| {
			ok: true;
			/** The fill as it was given. */
			fillText: string;
			/** The script with the hole call replaced by its filled form. */
			effectiveText: string;
			/** The JavaScript of the body, an async arrow function, for the run that is waiting at the hole. */
			bodyJs: string;
			/** The schemas of the typed asks inside the fill, by reference. */
			schemas: Record<string, unknown>;
			/** The compiled effective script; its schemas hold the references of the script and those of the fill. */
			script: CompiledScript;
	  }
	| { ok: false; diagnostics: Diagnostic[] };

/** The type argument, the name, and the prompt of a hole call, as the script wrote them. */
function holeCallParts(callText: string, holeId: string): { type?: string; name: string; prompt?: string } {
	// The call is parsed on its own, wrapped in parentheses, which needs no program.
	const file = ts.createSourceFile("hole.ts", `(${callText})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const [statement] = file.statements;
	const outer = statement !== undefined && ts.isExpressionStatement(statement) ? statement.expression : undefined;
	const hole =
		outer !== undefined && ts.isParenthesizedExpression(outer) && ts.isCallExpression(outer.expression)
			? outer.expression
			: undefined;
	const name = hole?.arguments[0];
	// The script compiled, so its text does hold the call; anything else means it no longer matches the hole.
	if (file.statements.length !== 1 || hole === undefined || name === undefined) {
		throw new Error(`Hole "${holeId}" is not written as a call a fill can replace.`);
	}
	const text = (node: ts.Node | undefined): string | undefined => node?.getText(file);
	const type = hole.typeArguments?.[0];
	return { type: text(type), name: name.getText(file), prompt: text(hole.arguments[1]) };
}

/** The JavaScript of one function the `after` transformer handed over, as the emitter prints it in its file. */
function printFunction(node: ts.ArrowFunction | ts.FunctionExpression, sourceFile: ts.SourceFile): string {
	const printer = ts.createPrinter({ removeComments: false, newLine: ts.NewLineKind.LineFeed });
	return printer.printNode(ts.EmitHint.Unspecified, node, sourceFile);
}

/** The offset each line of a text starts at; line `n` (counting from one) starts at `starts[n - 1]`. */
function lineStarts(text: string): number[] {
	const starts = [0];
	for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
	return starts;
}

/** The line a position of a text is on, counted from one. */
function lineOf(text: string, offset: number): number {
	let line = 1;
	for (let at = text.indexOf("\n"); at >= 0 && at < offset; at = text.indexOf("\n", at + 1)) line++;
	return line;
}

/** The column a position of a text is at, counted from one. */
function columnOf(text: string, offset: number): number {
	const lineBreak = offset > 0 ? text.lastIndexOf("\n", offset - 1) : -1;
	return offset - lineBreak;
}

/** The position of a node of the wrapper file in the script, 1-based: the wrapper's 0-based line is the script's 1-based line. */
function positionIn(node: ts.Node): { line: number; column: number } {
	const sourceFile = node.getSourceFile();
	const { line, character } = ts.getLineAndCharacterOfPosition(sourceFile, node.getStart(sourceFile));
	return { line, column: character + 1 };
}

/**
 * What `compileHoleFill` splices into a script: the filled form of one hole call, and where each
 * part of it stands in the effective script.
 */
interface Splice {
	/** The script as it was given, and its path. */
	readonly script: string;
	readonly scriptPath: string;
	/** The effective script: the script with the hole call replaced by its filled form. */
	readonly text: string;
	/** The fill, as it was given, and its path. */
	readonly fill: string;
	readonly fillPath: string;
	/** How long the hole call was in the script; the filled form takes its place. */
	readonly call: number;
	/** Where the filled form starts, which is where the hole call started in the script. */
	readonly start: number;
	/** Where the head of the generated body starts: the arrow function that takes the statements of the fill. */
	readonly arrow: number;
	/** Where the fill starts and where it ends; the lines that close the body follow it. */
	readonly body: number;
	readonly end: number;
}

/**
 * The diagnostics of the effective script as the fill is concerned with them, each with the
 * coordinates of the text it is in and the path of that text:
 *
 * - One on the head of the generated body, which is about what the fill returns, one inside the
 *   fill, and one on the lines that close the body, which is about what the fill leaves open,
 *   stands in the fill, at its own line and column.
 * - Any other stands in the script as it was given: before the hole call at the same position,
 *   and after it moved up by what the splice added there.
 *
 * The diagnostics keep their order, which is that of the effective script.
 */
function placed(diagnostics: readonly Diagnostic[], splice: Splice): Diagnostic[] {
	const starts = lineStarts(splice.text);
	// What the splice added after the hole call: the head of the body, the fill, and its closing lines.
	const added = splice.end + FILL_TAIL.length - splice.start - splice.call;
	return diagnostics.map((diagnostic) => {
		const lineStart = starts[diagnostic.line - 1];
		// Past the last line of the effective script a diagnostic stands at its end.
		const offset = lineStart === undefined ? splice.text.length : lineStart + diagnostic.column - 1;
		const moved = (text: string, at: number, where: "script" | "fill", path: string): Diagnostic => ({
			...diagnostic,
			line: lineOf(text, at),
			column: columnOf(text, at),
			text: where,
			path,
		});
		if (offset < splice.arrow) return moved(splice.script, offset, "script", splice.scriptPath);
		if (offset < splice.end + FILL_TAIL.length) {
			return moved(splice.fill, Math.min(Math.max(offset, splice.body), splice.end) - splice.body, "fill", splice.fillPath);
		}
		return moved(splice.script, Math.min(offset - added, splice.script.length), "script", splice.scriptPath);
	});
}

/**
 * Compiles the fill of a hole where the hole stands: the hole call of the script is replaced by
 * its filled form, `hole<T>(<name>, <prompt>, async () => {\n<fill>\n})`, and the whole of that
 * effective script is compiled like any other. The type argument stays: a filled hole is still a
 * hole call, and the rules want every hole call to name its type.
 *
 * Every diagnostic says which text it is in and carries that text's own line and column. One that
 * stands on the head of the generated body, inside the fill, or on the lines that close the body
 * is in the fill: the first is about what the fill returns, and the last about what it leaves
 * open. Any other is in the script as it was given, where the fill broke what follows the hole.
 * The fill is refused either way.
 *
 * The asks inside the fill with a type argument get the references `<holeId>#<n>`, numbered in
 * source order from 0, so that they can never collide with the references of the script.
 *
 * @throws When the script has no such hole, when its text does not match the hole, when the path of
 *   the script is not the name of a TypeScript file, or when the compiler fails in a way that is no
 *   fault of the fill.
 */
export async function compileHoleFill(input: HoleFillInput, holeId: string): Promise<HoleFillResult> {
	const { source, fill } = input;
	const hole = input.script.holes.find((candidate) => candidate.id === holeId);
	if (hole === undefined) throw new Error(`The script has no hole "${holeId}".`);
	const { start, end } = hole;
	if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > source.text.length) {
		throw new Error(`Hole "${holeId}" names a range of the script that a fill cannot replace.`);
	}

	const { type, name, prompt } = holeCallParts(source.text.slice(start, end), holeId);
	const head = `hole${type === undefined ? "" : `<${type}>`}(${name}, ${prompt ?? "undefined"}, ${FILL_HEAD}`;
	const filled = `${head}${fill.text}${FILL_TAIL}`;
	const effectiveText = source.text.slice(0, start) + filled + source.text.slice(end);
	const bodyStart = start + head.length;
	const bodyEnd = bodyStart + fill.text.length;
	const arrowStart = bodyStart - FILL_HEAD.length;
	const splice: Splice = {
		script: source.text,
		scriptPath: source.path,
		text: effectiveText,
		fill: fill.text,
		fillPath: fill.path,
		call: end - start,
		start,
		arrow: arrowStart,
		body: bodyStart,
		end: bodyEnd,
	};

	// The bindings of the script the fill writes to: a fill runs as the body of a wrapper that takes
	// them as parameters, so the write would type-check here and never reach the script.
	const assignments: ts.Identifier[] = [];
	let outside = 0;
	let inside = 0;
	let body: string | undefined;
	const built = await build({ text: effectiveText, path: source.path }, "run", {
		referenceFor: (call) => {
			// Each side numbers its own typed asks from 0.
			const offset = offsetInScript(call);
			return offset >= bodyStart && offset < bodyEnd ? `${holeId}#${inside++}` : String(outside++);
		},
		capture: {
			start,
			onBody: (node, file) => {
				body = printFunction(node, file);
			},
			onSource: (written, checker) => {
				assignments.push(...assignedOutside(written, checker));
			},
		},
	});
	if (built.ok && assignments.length > 0) {
		return {
			ok: false,
			diagnostics: placed(
				assignments.map((identifier) => ({
					...positionIn(identifier),
					code: FILL_ASSIGNMENT_CODE,
					message:
						`The fill assigns to "${identifier.text}", a binding of the script. A fill gets the bindings ` +
						"around its hole as parameters, so the script never sees the write: " +
						"return a value from the fill instead, and let the script assign it.",
				})),
				splice,
			),
		};
	}
	if (!built.ok) return { ok: false, diagnostics: placed(built.diagnostics, splice) };
	if (body === undefined) throw new Error(`The body of hole "${holeId}" was not emitted.`);

	const prefix = `${holeId}#`;
	const schemas = Object.fromEntries(Object.entries(built.script.schemas).filter(([reference]) => reference.startsWith(prefix)));
	return { ok: true, fillText: fill.text, effectiveText, bodyJs: body, schemas, script: built.script };
}

/**
 * Maps a position of the code a run executes back into the script it was compiled from.
 *
 * Both positions are 1-based. `line` and `column` are those of a stack frame of `codemode.js`, the
 * file the sandbox runs, in which the JavaScript of the script starts at line `preludeLines + 1`.
 * The result is `undefined` when nothing maps there.
 */
export function mapLocation(script: CompiledScript, line: number, column: number): { line: number; column: number } | undefined {
	return parseLocation(script, line - (script.preludeLines ?? 0), column);
}
