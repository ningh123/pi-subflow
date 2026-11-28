/**
 * Types the compiler modules share with each other and with the runtime: what a compiled script
 * carries, what went wrong, and what a saved workflow declares.
 *
 * This module has no imports so every other module can depend on it.
 */

/**
 * A problem in a script, in script coordinates (1-based). `code` is "TS<nnnn>" or a rule diagnostic.
 *
 * `line` and `column` count from the start of the text the diagnostic is in, which `text` names:
 * the script that was compiled, or the fill of a hole, which `compileHoleFill` checks where its
 * hole stands and reports in its own coordinates. `path` is the name of that text, as the
 * `ScriptSource` it came in with gives it. The compiler sets both on every diagnostic it returns;
 * a caller that makes a diagnostic of its own can leave them out, which says the script and names no file.
 */
export interface Diagnostic {
	line: number;
	column: number;
	message: string;
	code: string;
	text?: "script" | "fill";
	path?: string;
}

/** A phase as the analyzer inferred it. `successors` and `loop` describe the graph; `asks` and `commands` count the steps it owns. */
export interface PhaseInfo {
	name: string;
	index: number;
	successors: number[];
	asks: number;
	commands: number;
	loop: boolean;
}

/** A hole site: where it stands, what it asks for, and which bindings a fill sees. `start` and `end` are offsets of the whole call in the script text. */
export interface HoleInfo {
	id: string;
	name: string;
	typeName: string;
	line: number;
	column: number;
	start: number;
	end: number;
	bindings: { name: string; type: string }[];
}

/** An `agent(…)` call whose name is written out and that carries no system prompt of its own, so it reads a definition file. */
export interface AgentRef {
	name: string;
	line: number;
	column: number;
}

/** A script to compile: its text and the file name diagnostics should name. */
export interface ScriptSource {
	text: string;
	path: string;
}

/** The source map the TypeScript emitter produced for the JavaScript of a script. */
export interface SourceMap {
	version: number;
	file?: string;
	sources: string[];
	names?: string[];
	mappings: string;
}

/**
 * The result of compiling one script. `js` is the body of an async function. `schemas` holds the
 * JSON Schema of every typed ask, keyed by its reference. `preludeLines` is
 * set by the runtime when it assembles the code it runs, not by the compiler.
 */
export interface CompiledScript {
	js: string;
	sourceMap: SourceMap;
	preludeLines: number;
	schemas: Record<string, unknown>;
	phases: PhaseInfo[];
	commands: string[];
	holes: HoleInfo[];
	agentNames: string[];
	agentRefs: AgentRef[];
	models: string[];
	askCount: number;
	scriptHash: string;
}

/** The metadata block a saved workflow starts with. */
export interface SavedArg {
	type: "string" | "number" | "boolean" | "json";
	description?: string;
	required?: boolean;
	default?: unknown;
}

export interface SavedMetadata {
	name: string;
	description: string;
	whenToUse?: string;
	args?: Record<string, SavedArg>;
}

export type CompileResult =
	| { ok: true; script: CompiledScript; metadata?: SavedMetadata }
	| { ok: false; diagnostics: Diagnostic[] };
