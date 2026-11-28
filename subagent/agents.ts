/**
 * Agent definition files: the Markdown files that give a named subagent its role, its tools, its
 * model, and its limits.
 *
 * A definition is read from `<cwd>/.pi/agents/<name>.md` when the project is trusted, and otherwise
 * from `<agentDir>/agents/<name>.md`. The frontmatter holds the fields and the body is the system
 * prompt. A file is validated as a whole, once: when one field is wrong the file is not used and
 * its reason is returned instead, so a definition is never applied in part. Nothing here throws,
 * because one broken user file must not keep the extension from loading.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

/** Where a definition file was read from: the project, or the user's agent directory. */
export type AgentDefinitionScope = "project" | "user";

/** The name of a definition, which is also its file name: a safe file name that carries no separator. */
export const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The only form of a definition file this version reads. */
const DEFINITION_VERSION = 1;

/** The folder of a project that holds its definitions, under pi's configuration folder. */
const PROJECT_DEFINITIONS_PATH = ".pi/agents";

/** The folder of the agent directory that holds the user's definitions. */
const USER_DEFINITIONS_PATH = "agents";

/** The extension of a definition file. */
export const DEFINITION_EXTENSION = ".md";

/** How much of a value a reason names, so a wrong value never fills the screen. */
const DESCRIBED_LENGTH = 60;

/** The text fields of the frontmatter that hold one line. */
type TextField = "whenToUse" | "model" | "thinking";

/** Where an agent of the definition starts: an empty conversation, or a copy of the host one. */
type DefinitionContext = "fresh" | "fork";

/** The longest a label of a definition may be, in characters. */
const MAX_LABEL_LENGTH = 40;

/** The frontmatter of a definition file in which every field is well formed. */
interface DefinitionFields {
	name: string;
	description: string;
	whenToUse?: string;
	/** A comma list of tool names, or the empty list, which says that the agent has no tool. */
	tools?: string | never[];
	model?: string;
	thinking?: string;
	mcp?: boolean;
	maxToolCalls?: number;
	/** Where the agent starts, when its tasks do not say. */
	context?: DefinitionContext;
	/** The short display name of the agent, at most 40 characters. */
	label?: string;
	/** Whether the definition can be used at all. Absent is true. */
	enabled?: boolean;
}

/** A definition file that loaded: every documented field and where it was read from. */
export interface AgentDefinition {
	/** Matches `AGENT_NAME_PATTERN` and equals the file name. */
	name: string;
	/** One paragraph, read by `/agent list` and by the model. */
	description: string;
	/** Read by `/agent show`. */
	whenToUse?: string;
	/** Replaces the subagent tools of the settings for this agent. An empty list is an agent that has no tool at all. */
	tools?: string[];
	/** Omitted is the model of the run. */
	model?: string;
	/** Omitted is the thinking level of the run. */
	thinking?: string;
	/** On only when it is true here, in the run, or in the settings. */
	mcp?: boolean;
	/** Tool calls per ask. `0`, which an omitted field also means, is no limit. */
	maxToolCalls?: number;
	/** Where the agent starts, when its tasks do not say: `"fork"` reads a copy of the host conversation. */
	context?: DefinitionContext;
	/** The short display name of the agent, at most 40 characters. */
	label?: string;
	/** False marks the definition disabled: nothing spawns it, and `/agent list` says so. Absent is true. */
	enabled?: boolean;
	/** The body of the file. */
	systemPrompt: string;
	/** The file the definition was read from. */
	path: string;
	scope: AgentDefinitionScope;
}

/** A definition file that cannot be used, and why. `/agent list`, `workflow_delegate list`, and the doctor name it. */
export interface InvalidAgentDefinition {
	/** The name the definition would have had: its file name without `.md`. */
	name: string;
	path: string;
	scope: AgentDefinitionScope;
	/** What is wrong with the file and what it must be instead. */
	reason: string;
}

/** One file of the two definitions directories: a definition, or the reason it cannot be one. */
export type AgentDefinitionEntry = AgentDefinition | InvalidAgentDefinition;

/** Says whether an entry of `loadAgentDefinitions` is a file that cannot be used. */
export function isInvalidAgentDefinition(entry: AgentDefinitionEntry): entry is InvalidAgentDefinition {
	return "reason" in entry;
}

/**
 * Validates the frontmatter of a definition file against the definition rules and returns the
 * reason it cannot be used, or `undefined` when every field is well formed. `fileName` is the name
 * of the file the fields came from, without its extension, which `name` must equal.
 */
export function validateAgentDefinition(fields: Record<string, unknown>, fileName: string): string | undefined {
	const checked = checkFields(fields, fileName);
	return checked.ok ? undefined : checked.reason;
}

/**
 * Reads one definition file. Returns the definition, or the reason the file cannot be used, and
 * never throws. `fileName` is the name of the file without its extension.
 */
export function parseAgentDefinition(
	content: string,
	fileName: string,
	path: string,
	scope: AgentDefinitionScope,
): AgentDefinitionEntry {
	const invalid = (reason: string): InvalidAgentDefinition => ({ name: fileName, path, scope, reason });

	let fields: Record<string, unknown>;
	let body: string;
	try {
		const parsed = parseFrontmatter(content);
		if (!isFieldObject(parsed.frontmatter)) {
			return invalid("the frontmatter must be a list of `field: value` lines.");
		}
		fields = parsed.frontmatter;
		body = parsed.body;
	} catch (error) {
		return invalid(`the frontmatter is not valid YAML: ${firstLine(messageOf(error))}`);
	}

	const checked = checkFields(fields, fileName);
	if (!checked.ok) {
		return invalid(checked.reason);
	}
	const valid = checked.fields;
	return {
		name: valid.name,
		description: valid.description,
		...textField("whenToUse", valid.whenToUse),
		...textField("model", valid.model),
		...textField("thinking", valid.thinking),
		...toolList(valid.tools),
		...(valid.mcp === undefined ? {} : { mcp: valid.mcp }),
		...(valid.maxToolCalls === undefined ? {} : { maxToolCalls: valid.maxToolCalls }),
		...(valid.context === undefined ? {} : { context: valid.context }),
		...(valid.label === undefined ? {} : { label: valid.label }),
		...(valid.enabled === undefined ? {} : { enabled: valid.enabled }),
		systemPrompt: body,
		path,
		scope,
	};
}

/**
 * The definition of a name: the file of a trusted project first, then the
 * user's file. `undefined` when the name is not a valid name, when no file has it, when every
 * file that has it cannot be used, or when the first usable file is disabled — a disabled
 * definition spawns nothing, exactly as a missing one does.
 */
export function discoverAgentDefinition(name: string, cwd: string, trusted: boolean): AgentDefinition | undefined {
	if (!AGENT_NAME_PATTERN.test(name)) {
		return undefined;
	}
	for (const [directory, scope] of definitionDirectories(cwd, trusted)) {
		const path = join(directory, `${name}${DEFINITION_EXTENSION}`);
		if (!isFile(path)) {
			continue;
		}
		const entry = readDefinition(path, name, scope);
		if (!isInvalidAgentDefinition(entry) && entry.enabled !== false) {
			return entry;
		}
	}
	return undefined;
}

/**
 * Every definition file, in the order of precedence: the files of a trusted project by
 * name, then the user's files by name. A file that cannot be used is listed with its reason
 * instead of being left out, so a mistake in a definition is visible. Never throws.
 */
export function loadAgentDefinitions(cwd: string, trusted: boolean): AgentDefinitionEntry[] {
	const entries: AgentDefinitionEntry[] = [];
	for (const [directory, scope] of definitionDirectories(cwd, trusted)) {
		for (const fileName of definitionFileNames(directory)) {
			const name = fileName.slice(0, -DEFINITION_EXTENSION.length);
			entries.push(readDefinition(join(directory, fileName), name, scope));
		}
	}
	return entries;
}

/** The definitions directories in the order they take precedence: the project's only when the project is trusted. */
export function definitionDirectories(cwd: string, trusted: boolean): Array<[string, AgentDefinitionScope]> {
	const directories: Array<[string, AgentDefinitionScope]> = [];
	if (trusted) {
		directories.push([join(cwd, PROJECT_DEFINITIONS_PATH), "project"]);
	}
	directories.push([join(getAgentDir(), USER_DEFINITIONS_PATH), "user"]);
	return directories;
}

/** The definition files of a directory by name: its `.md` files, which a symbolic link to a file counts as. */
function definitionFileNames(directory: string): string[] {
	try {
		return readdirSync(directory)
			.filter((fileName) => fileName.endsWith(DEFINITION_EXTENSION) && isFile(join(directory, fileName)))
			.sort();
	} catch {
		// A directory that cannot be listed, usually because it does not exist, holds no definition.
		return [];
	}
}

/** Reads and parses one definition file; a file that cannot be read is reported, not skipped. */
function readDefinition(path: string, name: string, scope: AgentDefinitionScope): AgentDefinitionEntry {
	const invalid = (reason: string): InvalidAgentDefinition => ({ name, path, scope, reason });
	try {
		return parseAgentDefinition(readFileSync(path, "utf-8"), name, path, scope);
	} catch (error) {
		return invalid(`the file could not be read: ${messageOf(error)}`);
	}
}

/**
 * Checks every field of a frontmatter and returns the fields, well formed, or the reason of the
 * first field that is not, in the order declared here.
 */
function checkFields(
	fields: Record<string, unknown>,
	fileName: string,
): { ok: true; fields: DefinitionFields } | { ok: false; reason: string } {
	const { version, name, description, whenToUse, model, thinking, tools, mcp, maxToolCalls, context, label, enabled } = fields;
	if (version === undefined) {
		return { ok: false, reason: MISSING_VERSION };
	}
	if (version !== DEFINITION_VERSION) {
		return { ok: false, reason: unknownValue("version", version, "only `1` is known") };
	}
	if (typeof name !== "string") {
		return { ok: false, reason: MISSING_NAME };
	}
	if (!AGENT_NAME_PATTERN.test(name)) {
		return { ok: false, reason: `\`name\` is ${describe(name)}; ${NAME_RULE}.` };
	}
	if (name !== fileName) {
		const file = describe(`${fileName}${DEFINITION_EXTENSION}`);
		return { ok: false, reason: `\`name\` is ${describe(name)}, but the file is named ${file}.` };
	}
	if (typeof description !== "string") {
		return { ok: false, reason: MISSING_DESCRIPTION };
	}
	if (description.trim() === "") {
		return { ok: false, reason: EMPTY_DESCRIPTION };
	}
	if (whenToUse !== undefined && typeof whenToUse !== "string") {
		return { ok: false, reason: wrongType("whenToUse", whenToUse, "a string") };
	}
	if (model !== undefined && typeof model !== "string") {
		return { ok: false, reason: wrongType("model", model, "a string") };
	}
	if (thinking !== undefined && typeof thinking !== "string") {
		return { ok: false, reason: wrongType("thinking", thinking, "a string") };
	}
	if (tools !== undefined && typeof tools !== "string" && !isEmptyList(tools)) {
		return { ok: false, reason: wrongType("tools", tools, TOOL_LIST) };
	}
	// pi refuses to start a subagent whose tool list mixes plain names with `+name` or `-name` entries, so one such
	// entry would keep every child of the agent from starting. The settings refuse them for the same reason.
	const modifier = typeof tools === "string" ? toolEntries(tools).find(isToolModifier) : undefined;
	if (modifier !== undefined) {
		return {
			ok: false,
			reason: `\`tools\` names the entry ${describe(modifier)}, which starts with \`+\` or \`-\`; pi refuses to start a subagent whose tool list mixes such entries with plain names, so name every tool plain.`,
		};
	}
	if (mcp !== undefined && typeof mcp !== "boolean") {
		return { ok: false, reason: wrongType("mcp", mcp, "true or false") };
	}
	if (maxToolCalls !== undefined && !isNonNegativeInteger(maxToolCalls)) {
		return { ok: false, reason: wrongType("maxToolCalls", maxToolCalls, "a whole number of tool calls, 0 or more") };
	}
	if (context !== undefined && context !== "fresh" && context !== "fork") {
		return { ok: false, reason: wrongType("context", context, "`fresh` or `fork`") };
	}
	const definitionContext = context === "fresh" || context === "fork" ? context : undefined;
	if (label !== undefined && (typeof label !== "string" || label.trim() === "" || label.length > MAX_LABEL_LENGTH)) {
		return { ok: false, reason: wrongType("label", label, `a text of 1 to ${MAX_LABEL_LENGTH} characters`) };
	}
	if (enabled !== undefined && typeof enabled !== "boolean") {
		return { ok: false, reason: wrongType("enabled", enabled, "true or false") };
	}
	return {
		ok: true,
		fields: {
			name,
			description: description.trim(),
			whenToUse,
			model,
			thinking,
			tools,
			mcp,
			maxToolCalls,
			context: definitionContext,
			label: typeof label === "string" ? label : undefined,
			enabled: typeof enabled === "boolean" ? enabled : undefined,
		},
	};
}

const MISSING_VERSION = "`version` is missing; it must be `1`.";
const MISSING_NAME = "`name` is missing; it must be the name of the agent.";
const NAME_RULE =
	"it must start with a lower-case letter or a digit, use only lower-case letters, digits, `.`, `_`, and `-`, and be at most 64 characters";
const MISSING_DESCRIPTION = "`description` is missing; it must say in one paragraph what the agent does.";
const EMPTY_DESCRIPTION = "`description` is empty; it must say in one paragraph what the agent does.";
const TOOL_LIST = "a comma-separated list of tool names, such as `read, grep`, or `[]` for no tool at all";

function wrongType(field: string, value: unknown, expected: string): string {
	return `\`${field}\` must be ${expected}; ${describe(value)} was given.`;
}

function unknownValue(field: string, value: unknown, expected: string): string {
	return `\`${field}\` is ${describe(value)}; ${expected}.`;
}

/** `true` for what a YAML mapping parses to: an object that is not an array. */
function isFieldObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** `{ field }` for a text field that holds more than blanks, trimmed; nothing otherwise. */
function textField(field: TextField, value: string | undefined): Partial<Record<TextField, string>> {
	const text = value?.trim();
	return text === undefined || text === "" ? {} : { [field]: text };
}

/** `{ tools }` for a comma list of tool names, trimmed and without a repeat; `{ tools: [] }` for the empty list, which is no tool; nothing for a list that names no tool. */
function toolList(value: string | never[] | undefined): { tools?: string[] } {
	if (value === undefined) {
		return {};
	}
	if (typeof value !== "string") {
		return { tools: [] };
	}
	const tools = [...new Set(toolEntries(value))];
	return tools.length > 0 ? { tools } : {};
}

/** The entries of a comma list of tool names, trimmed and without the empty ones. */
function toolEntries(value: string): string[] {
	return value
		.split(",")
		.map((tool) => tool.trim())
		.filter((tool) => tool !== "");
}

/** Whether a tool entry is a `+name` or a `-name`, as pi reads them: a change of its defaults, which no plain name may accompany. */
function isToolModifier(entry: string): boolean {
	return entry.startsWith("+") || entry.startsWith("-");
}

/** Whether a value is the empty list, the way a definition says that its agent has no tool. */
function isEmptyList(value: unknown): value is never[] {
	return Array.isArray(value) && value.length === 0;
}

/** A value as the short text a reason names. */
function describe(value: unknown): string {
	let text: string;
	try {
		text = JSON.stringify(value) ?? String(value);
	} catch {
		text = String(value);
	}
	return text.length > DESCRIBED_LENGTH ? `${text.slice(0, DESCRIBED_LENGTH)}…` : text;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The first line of a text: a YAML error draws the line it failed on under its message. */
function firstLine(text: string): string {
	return text.split("\n", 1)[0] ?? "";
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}
