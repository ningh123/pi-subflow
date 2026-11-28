/**
 * Saved workflows: the workflow scripts a project or a user keeps, to start again by name.
 *
 * A saved workflow is a TypeScript file whose name ends in `.workflow.ts` and which starts with a
 * block comment that opens with `pi-subflow` and holds JSON: the metadata block the compiler reads
 * too. Its name is the name of its file without the end, and the block names the same workflow.
 * The files of the project, in `.pi/subflows` of the workspace, come before the files of the user,
 * in `subflows` of the agent directory, and hide the ones among them that have the same name.
 *
 * The block is read here without compiling the script, so that a listing is quick. The rules are
 * the rules of the compiler, and a test holds the two together. A file that cannot be used is
 * never thrown at a listing: it is returned as damaged, with the reason, for the doctor. The files
 * are few and small, and a listing answers at once, so they are read without waiting.
 */

import type { Dirent } from "node:fs";
import { readdirSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";

import type { SavedArg, SavedMetadata } from "../compiler/types.ts";
import { ensureDir, pathExists, writeFileAtomic } from "./fs.ts";
import { savedDirs } from "./paths.ts";

/** The end of the file name of a saved workflow. */
const SUFFIX = ".workflow.ts";

/** The comment a saved workflow starts with: `pi-subflow` after `/*`, a new line, then JSON up to the comment's end. */
const METADATA_BLOCK = /^[ \t]*\/\*[ \t]*pi-subflow[ \t]*\r?\n([\s\S]*?)[ \t]*\*\//;

/** The name of a saved workflow, which is the name of its file without the end: one a user can type and every file system keeps. */
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** What `NAME` asks, for a message. */
const NAME_RULE = 'is 1 to 64 characters, a lowercase letter or a digit first, then lowercase letters, digits, ".", "_", or "-"';

/** The names Windows keeps for devices, with or without what follows the first dot; no file can have them. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/;

/** The argument types a saved workflow may declare. */
const ARGUMENT_TYPES: ReadonlySet<string> = new Set(["string", "number", "boolean", "json"]);

/** The longest text of a value in a problem message. */
const DESCRIBED_LENGTH = 80;

/** Where a saved workflow is kept: with the project, or with the user. */
export type SavedScope = "project" | "global";

/** A saved workflow that can be started: what its metadata block declares and where the file is. */
export interface SavedWorkflow {
	/** The name, which is the name of the file without `.workflow.ts`: what `workflow` is given to start it. */
	name: string;
	path: string;
	scope: SavedScope;
	description: string;
	whenToUse?: string;
	/** The declared arguments, by name. */
	args?: Record<string, SavedArg>;
}

/** A file in a directory of saved workflows that cannot be used, with the reason. */
export interface DamagedSavedWorkflow {
	/** The name of the file without `.workflow.ts`, which may be no name a saved workflow can have. */
	name: string;
	path: string;
	scope: SavedScope;
	reason: string;
}

/** A file of a directory of saved workflows: one that can be started, or one that cannot and says why. */
export type SavedWorkflowEntry = SavedWorkflow | DamagedSavedWorkflow;

/** Whether a file of the saved workflows cannot be used. */
export function isDamagedSavedWorkflow(entry: SavedWorkflowEntry): entry is DamagedSavedWorkflow {
	return "reason" in entry;
}

/** What a listing of the saved workflows finds. */
export interface SavedListing {
	/** The workflows that can be started: those of the project by name, then those of the user by name. */
	workflows: SavedWorkflow[];
	/** The files that cannot be used. A file of the project is in here even when it hides a file of the user. */
	damaged: DamagedSavedWorkflow[];
}

/** What `validateSavedArgs` returns: the arguments the script reads, or one message per problem. */
export type SavedArgsValidation = { ok: true; args: Record<string, unknown> } | { ok: false; problems: string[] };

/** What `saveWorkflow` writes. */
export interface NewSavedWorkflow {
	name: string;
	scope: SavedScope;
	/** One paragraph for the model, which reads it in `list_saved`. Empty when left out. */
	description?: string;
	whenToUse?: string;
	/** The arguments the script reads as `args`, by name. */
	args?: Record<string, SavedArg>;
	/** The script. A metadata block it starts with is replaced by the one made here. */
	script: string;
	/** Replace the file that stands at the path already; without it such a file is refused. */
	overwrite?: boolean;
}

/**
 * Reads one saved workflow file. Never throws for a file that cannot be used, not even for one
 * that is not there: the reason is returned instead.
 */
export async function parseSavedWorkflow(path: string, scope: SavedScope): Promise<SavedWorkflowEntry> {
	return readSavedFile(path, scope, () => readTextSync(path));
}

/**
 * Checks given argument values against the arguments a saved workflow declares, before a run
 * starts, and fills in the defaults of the ones that were not given. The
 * result holds every argument the script reads as `args`, or one message per problem.
 *
 * A value has to be of the declared type, and a default is checked like a value: a declaration
 * whose default is of another type is refused here rather than passed into the script. An argument
 * that is required has to be given or to have a default. A name that the workflow does not declare
 * is a problem, so a mistyped name never starts a run with an argument missing. A value that is
 * `undefined` reads as not given.
 */
export function validateSavedArgs(metadata: SavedMetadata, values: unknown): SavedArgsValidation {
	// Anything but an object is one problem on its own: there is no argument to check it against.
	if (values !== undefined && values !== null && !isRecord(values)) {
		return { ok: false, problems: [`The arguments of "${metadata.name}" must be an object; ${describe(values)} was given.`] };
	}
	const given: Record<string, unknown> = isRecord(values) ? values : {};
	const declared = metadata.args ?? {};
	const problems: string[] = [];
	const entries: [string, unknown][] = [];
	for (const [key, argument] of Object.entries(declared)) {
		const name = `argument "${key}" of "${metadata.name}"`;
		const value = Object.hasOwn(given, key) ? given[key] : undefined;
		// An argument that was not given takes its default, and is left out when it has none.
		const filled = value !== undefined || !Object.hasOwn(argument, "default") ? value : argument.default;
		if (filled === undefined) {
			if (argument.required === true) problems.push(`The ${name} is required and was not given.`);
			continue;
		}
		const problem = valueProblem(filled, argument.type);
		if (problem !== undefined) {
			problems.push(`The ${value === undefined ? `default of the ${name}` : name} ${problem}.`);
			continue;
		}
		entries.push([key, filled]);
	}
	for (const key of Object.keys(given)) {
		if (given[key] !== undefined && !Object.hasOwn(declared, key)) {
			problems.push(`${describe(key)} was given, but "${metadata.name}" declares no argument of that name.`);
		}
	}
	return problems.length === 0 ? { ok: true, args: Object.fromEntries(entries) } : { ok: false, problems };
}

/**
 * The saved workflows a project sees: those of the project by name, then those of the user by
 * name. A file of the project hides the file of the user that has the same name. A file that
 * cannot be used is returned in `damaged` with its reason and never throws.
 *
 * Only files whose name ends in `.workflow.ts` are looked at; a hidden one and a directory are not.
 *
 * @throws What `fs` reports when a directory that is there cannot be read.
 */
export async function listSavedWorkflows(cwd: string, agentDir: string): Promise<SavedListing> {
	return listSavedWorkflowsSync(cwd, agentDir);
}

/**
 * The same listing, read without waiting: a listing answers at once and reads the directories on
 * every call, so that what was stored since, by hand or by another process, is in
 * it. The files are few and small.
 *
 * @throws What `fs` reports when a directory that is there cannot be read.
 */
export function listSavedWorkflowsSync(cwd: string, agentDir: string): SavedListing {
	const listing: SavedListing = { workflows: [], damaged: [] };
	const listed = new Set<string>();
	for (const [scope, dir] of directories(cwd, agentDir)) {
		for (const file of savedFileNames(dir)) {
			const entry = readSavedFile(join(dir, file), scope, () => readTextSync(join(dir, file)));
			// Damaged or not, a file of the project stands before the file of the same name of the user.
			if (listed.has(entry.name)) continue;
			listed.add(entry.name);
			if (isDamagedSavedWorkflow(entry)) listing.damaged.push(entry);
			else listing.workflows.push(entry);
		}
	}
	return listing;
}

/**
 * The saved workflow of a name: the file of the project when there is one, and otherwise the file
 * of the user. `undefined` when neither has the name. A file that is there and cannot be used is
 * returned with its reason, and is not passed over for a file of the user. The file is read under
 * the name it really has, so a file that only the case of its letters sets apart from the name is
 * damaged rather than taken under the name that was asked for.
 *
 * @throws An `Error` when the name is not a name a saved workflow can have, so that a name that
 *   holds a path is never joined into one.
 */
export async function findSavedWorkflow(cwd: string, agentDir: string, name: string): Promise<SavedWorkflowEntry | undefined> {
	const problem = nameProblem(name);
	if (problem !== undefined) throw refuseName(name);
	for (const [scope, dir] of directories(cwd, agentDir)) {
		const file = await entryNamed(dir, `${name}${SUFFIX}`);
		if (file === undefined) continue;
		return parseSavedWorkflow(join(dir, file), scope);
	}
	return undefined;
}

/**
 * Writes a saved workflow atomically: the metadata block made from what is given, then the script.
 * The directory of the scope is made when it is not there. Returns the path of the file.
 *
 * The file is read back as what `parseSavedWorkflow` reads before anything is written, so a
 * declaration that is not well formed is refused here and never reaches the disk. A file that
 * stands at the path already is refused unless `overwrite` is set, and the refusal says how to
 * ask for it.
 *
 * `check` is given the script as the file would hold it, with its block, and the path of the
 * file, once everything else was found in order and before anything is written:
 * what it throws is what the call is refused with, and nothing is stored. A caller has the script
 * compiled there, so that what does not compile is stored nowhere.
 *
 * @throws An `Error` when the name is not a name a saved workflow can have, when the scope is
 *   neither `project` nor `global`, when the metadata cannot be read back, or when a file is there
 *   already and `overwrite` is not set; a `TypeError` when a default has no JSON; what `check`
 *   throws; what `fs` reports when the file cannot be written.
 */
export async function saveWorkflow(
	cwd: string,
	agentDir: string,
	workflow: NewSavedWorkflow,
	check?: (script: { text: string; path: string }) => Promise<void>,
): Promise<string> {
	const problem = nameProblem(workflow.name);
	if (problem !== undefined) throw refuseName(workflow.name);
	const scope = workflow.scope;
	if (scope !== "project" && scope !== "global")
		throw new Error(`The scope of a saved workflow is "project" or "global", not ${describe(scope)}.`);
	const [projectDir, globalDir] = savedDirs(cwd, agentDir);
	const dir = scope === "project" ? projectDir : globalDir;
	const path = join(dir, `${workflow.name}${SUFFIX}`);
	const text = savedText(workflow);
	const read = parseSavedText(`${workflow.name}${SUFFIX}`, path, scope, text);
	if (isDamagedSavedWorkflow(read)) throw new Error(`The saved workflow cannot be written: ${read.reason}.`);
	if (workflow.overwrite !== true && (await pathExists(path))) {
		throw new Error(
			`A saved workflow is already at ${path}, which only overwrite: true replaces; it is not overwritten unless asked.`,
		);
	}
	await check?.({ text, path });
	await ensureDir(dir);
	await writeFileAtomic(path, text);
	return path;
}

// Everything below is shared by the functions above.

/** Reads the text of a saved workflow file: the workflow it holds, or the reason it holds none. */
function parseSavedText(file: string, path: string, scope: SavedScope, text: string): SavedWorkflowEntry {
	const name = file.endsWith(SUFFIX) ? file.slice(0, -SUFFIX.length) : file;
	const damaged = (reason: string): DamagedSavedWorkflow => ({ name, path, scope, reason });
	if (!file.endsWith(SUFFIX)) return damaged("its name does not end in .workflow.ts");
	const nameFault = nameProblem(name);
	if (nameFault !== undefined) return damaged(`its name ${nameFault}.`);
	const read = readMetadata(text);
	if ("reason" in read) return damaged(read.reason);
	if (read.metadata.name !== name) return damaged(`its metadata names the workflow ${quote(read.metadata.name)}`);
	const { description, whenToUse, args } = read.metadata;
	return {
		name,
		path,
		scope,
		description,
		...(whenToUse !== undefined ? { whenToUse } : {}),
		...(args !== undefined ? { args } : {}),
	};
}

/**
 * Reads the metadata block a saved workflow starts with, by the rules of the compiler
 * (`compiler/index.ts`): the first thing that is wrong with it is the reason it cannot be read.
 * Fields the block does not hold are left out, and so are the ones the block knows nothing about.
 */
function readMetadata(text: string): { metadata: SavedMetadata } | { reason: string } {
	const block = METADATA_BLOCK.exec(text);
	if (block === null) return { reason: "it does not start with a pi-subflow comment that holds its metadata" };
	let parsed: unknown;
	try {
		parsed = JSON.parse((block[1] ?? "").trim()) as unknown;
	} catch (error) {
		return { reason: `its metadata comment holds no valid JSON: ${messageOf(error)}` };
	}
	if (!isRecord(parsed)) return { reason: "its metadata comment must hold one JSON object" };
	const { name } = parsed;
	if (typeof name !== "string" || name.length === 0) return { reason: 'its metadata has no "name" that is a non-empty string' };
	const metadata: SavedMetadata = { name, description: "" };
	const { description, whenToUse, args } = parsed;
	if (description !== undefined) {
		if (typeof description !== "string") return { reason: 'the "description" of its metadata is not a string' };
		metadata.description = description;
	}
	if (whenToUse !== undefined) {
		if (typeof whenToUse !== "string") return { reason: 'the "whenToUse" of its metadata is not a string' };
		metadata.whenToUse = whenToUse;
	}
	if (args !== undefined) {
		if (!isRecord(args)) return { reason: 'the "args" of its metadata are not an object with one declaration per argument' };
		const entries: [string, SavedArg][] = [];
		for (const [key, value] of Object.entries(args)) {
			const argument = argumentOf(key, value);
			if (typeof argument === "string") return { reason: argument };
			entries.push([key, argument]);
		}
		// From entries, so that a name such as "__proto__" is an argument like any other and not the prototype.
		metadata.args = Object.fromEntries(entries);
	}
	return { metadata };
}

/** The declaration of one argument of the metadata, or the first thing that is wrong with it. */
function argumentOf(key: string, value: unknown): SavedArg | string {
	const name = `the argument "${key}" of its metadata`;
	if (!isRecord(value) || typeof value.type !== "string" || !ARGUMENT_TYPES.has(value.type)) {
		return `${name} has no "type" that is one of ${[...ARGUMENT_TYPES].join(", ")}`;
	}
	const { description, required } = value;
	if (description !== undefined && typeof description !== "string") {
		return `the "description" of ${name} is not a string`;
	}
	if (required !== undefined && typeof required !== "boolean") {
		return `the "required" of ${name} is not true or false`;
	}
	return {
		type: value.type as SavedArg["type"],
		...(description !== undefined ? { description } : {}),
		...(required !== undefined ? { required } : {}),
		...(Object.hasOwn(value, "default") ? { default: value.default } : {}),
	};
}

/** Why `value` is not of an argument type, in words that follow the name of the argument; `undefined` when it is. */
function valueProblem(value: unknown, type: SavedArg["type"]): string | undefined {
	switch (type) {
		case "string":
			return typeof value === "string" ? undefined : `must be a string; ${describe(value)} was given`;
		case "number":
			return typeof value === "number" && Number.isFinite(value) ? undefined : `must be a number; ${describe(value)} was given`;
		case "boolean":
			return typeof value === "boolean" ? undefined : `must be true or false; ${describe(value)} was given`;
		case "json":
			return hasJson(value) ? undefined : "must be a JSON value; what was given cannot be written as JSON";
	}
}

/**
 * The text of a saved workflow file: the metadata block, a blank line, and the script. A block
 * the script starts with is replaced, with the blank lines that followed it.
 */
function savedText(workflow: NewSavedWorkflow): string {
	const metadata: SavedMetadata = { name: workflow.name, description: workflow.description ?? "" };
	if (workflow.whenToUse !== undefined) metadata.whenToUse = workflow.whenToUse;
	if (workflow.args !== undefined) metadata.args = workflow.args;
	// Every slash is written as JSON is allowed to write it, "\/", so that no text of the block can end the comment early.
	const json = JSON.stringify(metadata, null, "\t").replaceAll("/", "\\/");
	const block = METADATA_BLOCK.exec(workflow.script);
	const script = block === null ? workflow.script : workflow.script.slice(block[0].length).replace(/^(?:\r?\n)+/, "");
	return `/* pi-subflow\n${json}\n*/\n\n${script}`;
}

/** The two directories saved workflows are kept in, with the scope of each: the project's first. */
function directories(cwd: string, agentDir: string): [SavedScope, string][] {
	const [project, global] = savedDirs(cwd, agentDir);
	return [
		["project", project],
		["global", global],
	];
}

/** The names of the saved workflow files of a directory, by name, read without waiting. A directory that is not there holds none. */
function savedFileNames(dir: string): string[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (!isMissing(error)) throw error;
		return [];
	}
	return entries
		.filter((entry) => entry.name.endsWith(SUFFIX) && !entry.name.startsWith(".") && !entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
}

/** The text of a file, read without waiting: `undefined` when nothing is there by that name, and what `fs` reports when it cannot be read. */
function readTextSync(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

/** What a saved workflow file holds, from the text that `text` reads of it, which answers `undefined` when no file is there and throws when it cannot be read. */
function readSavedFile(path: string, scope: SavedScope, text: () => string | undefined): SavedWorkflowEntry {
	const file = basename(path);
	const damaged = (reason: string): DamagedSavedWorkflow => ({
		name: file.endsWith(SUFFIX) ? file.slice(0, -SUFFIX.length) : file,
		path,
		scope,
		reason,
	});
	let content: string | undefined;
	try {
		content = text();
	} catch (error) {
		return damaged(`it cannot be read: ${messageOf(error)}`);
	}
	return content === undefined ? damaged("there is no file by that name") : parseSavedText(file, path, scope, content);
}

/** The entry of `dir` named `name`, or the one its name differs from only in the case of the letters, which a file system that folds case answers to for it; `undefined` when there is none. */
async function entryNamed(dir: string, name: string): Promise<string | undefined> {
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (error) {
		if (!isMissing(error)) throw error;
		return undefined;
	}
	return entries.find((entry) => entry === name) ?? entries.find((entry) => entry.toLowerCase() === name.toLowerCase());
}

/** What is wrong with a name that is not one a saved workflow can have, said of the name itself; `undefined` when nothing is. */
function nameProblem(name: unknown): string | undefined {
	if (typeof name !== "string" || !NAME.test(name)) return `is not one a saved workflow can have: a name ${NAME_RULE}`;
	// "con.workflow.ts" is the console on Windows, as "aux" is a device: no file can have the name.
	if (WINDOWS_RESERVED.test(name)) return "is one Windows keeps for a device, so no file can have it";
	return undefined;
}

/** The error a name that is not one a saved workflow can have is refused with. */
function refuseName(name: unknown): Error {
	return new Error(`The name of the workflow ${nameProblem(name)}; ${describe(name)} was given.`);
}

/** Whether `value` can be written as JSON. */
function hasJson(value: unknown): boolean {
	try {
		return JSON.stringify(value) !== undefined;
	} catch {
		return false;
	}
}

/** Whether `value` is an object and not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether an error says that a path is not there: nothing has that name, or a parent is a file. */
function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** A value as a short text for a problem message: its JSON, cut when it is long. A number that is not one is its text, and a value without JSON is named by its type. */
function describe(value: unknown): string {
	if (typeof value === "number" && !Number.isFinite(value)) return String(value);
	let text: string;
	try {
		text = JSON.stringify(value) ?? String(value);
	} catch {
		text = `a value of type ${typeof value}`;
	}
	return text.length > DESCRIBED_LENGTH ? `${text.slice(0, DESCRIBED_LENGTH)}…` : text;
}

function quote(value: string): string {
	return JSON.stringify(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
