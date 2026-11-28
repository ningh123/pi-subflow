/**
 * `/agent`: the agent definitions of a workspace, listed or shown as they
 * resolve in this session, and the authoring of them: create,
 * edit, remove, cancel, disable, and enable.
 *
 * `list` and `show` read the definitions once, from the engine, and print. The authoring commands
 * hand their work to `agent-authoring.ts`, which owns the state, the limits, the path safety, and
 * every write; nothing here writes a definition itself. `remove` asks the user where a dialog can
 * be shown and refuses in plain text where none can. The lines are printed through
 * `commandOutput`, so nothing they say reaches the model of the session — the authoring speaks to
 * the model through its own custom message, which the authoring module sends.
 *
 * What `show` prints beside a definition is computed here from it and from the settings, by the
 * precedence of the definition rules: the definition first, then the settings, and
 * `childExcludeTools` last.
 */

import { type ExtensionAPI, type ExtensionCommandContext, getAgentDir } from "@earendil-works/pi-coding-agent";

import {
	type AuthoringEngine,
	type AuthoringRequest,
	cancelAuthoring,
	openAuthoring,
	type RemoveConfirm,
	removeAgentDefinition,
	setAgentEnabled,
} from "./agent-authoring.ts";
import { agentDefinitionNotFoundMessage } from "./delegate.ts";
import { type CommandOutput, commandOutputFor } from "./notify.ts";
import { effectiveChildTools } from "./settings.ts";
import type { AgentDefinition, AgentDefinitionEntry, AgentDefinitionScope } from "./subagent/agents.ts";
import { isInvalidAgentDefinition } from "./subagent/agents.ts";
import type { Engine } from "./tools.ts";
import { cleanLine } from "./tui/format.ts";

/** The width of the label column of `show`, as the facts of the confirmation dialog have. */
const LABEL_WIDTH = 12;

/** The modes the command has, for a call that names another or misuses one. */
const MODES: readonly string[] = [
	"/agent list                    every definition, and every file that cannot be used",
	"/agent show <name>             one definition as it resolves in this session",
	"/agent create <name> [--scope project|user]   open an authoring the model drafts in",
	"/agent edit <name>             open an authoring over an existing definition",
	"/agent remove <name>           move the file to .trash, after your confirmation",
	"/agent cancel                  end an open authoring, writing nothing",
	"/agent disable <name>          keep a definition from spawning",
	"/agent enable <name>           let a disabled definition spawn again",
];

/**
 * Registers `/agent`, which lists, shows, and authors the agent definitions of the workspace. Every
 * mode prints through `output` in every mode of the session: an entry of the
 * transcript where an entry is drawn, and the standard output of pi in print mode, where nothing
 * handles an entry. Whatever a mode throws is printed as a failing line instead of reaching pi. A
 * test hands in an `output` of its own, so that nothing reaches the standard output.
 */
export function registerAgentCommand(pi: ExtensionAPI, engine: Engine, output: CommandOutput = commandOutputFor): void {
	pi.registerCommand("agent", {
		description:
			"Agent definitions: list, show <name>; create <name>, edit <name>, remove <name>, cancel, disable <name>, enable <name>",
		handler: async (args, ctx) => {
			try {
				output(pi, await respond(pi, engine, args, ctx), ctx.mode);
			} catch (error) {
				output(pi, [`✗ /agent failed: ${messageOf(error)}`], ctx.mode);
			}
		},
	});
}

/** The lines of one invocation, from the arguments as pi hands them to the handler: the text after the command name. */
async function respond(pi: ExtensionAPI, engine: Engine, args: string, ctx: ExtensionCommandContext): Promise<string[]> {
	const [mode, ...rest] = args.split(/\s+/).filter((word) => word !== "");
	if (mode === "list" && rest.length === 0) return listLines(engine);
	if (mode === "show" && rest.length === 1) return showLines(engine, rest[0] ?? "");
	if (mode === "cancel" && rest.length === 0) return cancelAuthoring(pi, engine);
	if (mode === "create" || mode === "edit") {
		const request = authoringRequestOf(mode, rest);
		if (request.request === undefined) return [`✗ /agent ${mode}: ${request.error}`, ...MODES];
		return openAuthoring(pi, engine as unknown as AuthoringEngine, request.request);
	}
	if (mode === "remove") {
		if (rest.length !== 1) return [`✗ /agent remove takes one name.`, ...MODES];
		return removeAgentDefinition(engine as unknown as AuthoringEngine, rest[0] ?? "", confirmOf(ctx));
	}
	if (mode === "disable" || mode === "enable") {
		if (rest.length !== 1) return [`✗ /agent ${mode} takes one name.`, ...MODES];
		return setAgentEnabled(engine as unknown as AuthoringEngine, rest[0] ?? "", mode === "enable");
	}
	return [
		mode === undefined
			? "/agent shows and authors the agent definitions of this workspace."
			: `✗ /agent takes no "${args.trim()}".`,
		...MODES,
	];
}

/** What asks the user a yes-or-no question: the `ui.confirm` of the session where a dialog can be shown. */
function confirmOf(ctx: ExtensionCommandContext): RemoveConfirm | undefined {
	if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return undefined;
	return (title, message) => ctx.ui.confirm(title, message);
}

/** What `/agent create` or `/agent edit` was asked to open: the name, and the scope when one was named. */
function authoringRequestOf(
	action: "create" | "edit",
	words: readonly string[],
): { request: AuthoringRequest; error?: string } | { request?: undefined; error: string } {
	let name: string | undefined;
	let scope: AgentDefinitionScope | undefined;
	for (const [index, word] of words.entries()) {
		if (word === "--scope") {
			const value = words[index + 1];
			if (value !== "project" && value !== "user") return { error: '--scope takes "project" or "user".' };
			scope = value;
			continue;
		}
		if (index > 0 && words[index - 1] === "--scope") continue;
		if (name === undefined) {
			name = word;
			continue;
		}
		return { error: `an authoring is of one agent, and "${word}" names another.` };
	}
	if (name === undefined) {
		return {
			error: `it takes the name of the agent, as /agent ${action} ${action === "create" ? "reviewer" : "an-existing-name"}.`,
		};
	}
	return { request: { action, name, ...(scope === undefined ? {} : { scope }) } };
}

/** The message of an error, whatever it is. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The first line that says something, as one clean line. */
function firstLine(text: string): string {
	for (const line of text.split(/\r\n|[\n\r\u2028\u2029]/)) {
		const cleaned = cleanLine(line);
		if (cleaned !== "") return cleaned;
	}
	return "";
}

/** The lines of `list`: one per definition file, in the order the engine lists them. */
function listLines(engine: Engine): string[] {
	const definitions = engine.agentDefinitions();
	if (definitions.length === 0) return noDefinitionsLines(engine);
	return definitions.map((entry) => {
		if (isInvalidAgentDefinition(entry)) {
			return `! ${entry.name} · ${entry.scope} · ${entry.path} cannot be used: ${entry.reason}`;
		}
		const model = entry.model === undefined ? "" : ` · model ${cleanLine(entry.model)}`;
		const disabled = entry.enabled === false ? " · disabled" : "";
		return `${entry.name} · ${entry.scope}${disabled}${model} · ${firstLine(entry.description)}`;
	});
}

/** What a workspace with no definition is told about creating one. */
function noDefinitionsLines(engine: Engine): string[] {
	return [
		"No agent definition is defined here.",
		`Create one with /agent create <name>, or by hand: a Markdown file named <name>.md with YAML frontmatter (version, name, description; optionally whenToUse, tools, model, thinking, mcp, maxToolCalls, enabled) and the system prompt as its body.`,
		`Put it in ${engine.cwd}/.pi/agents (project; read only when the project is trusted) or in ${getAgentDir()}/agents (user).`,
	];
}

/** The definition a name resolves to here: the first that can be used, project before user; `undefined` when there is none. */
function definitionOf(definitions: readonly AgentDefinitionEntry[], name: string): AgentDefinition | undefined {
	for (const entry of definitions) {
		if (!isInvalidAgentDefinition(entry) && entry.name === name) return entry;
	}
	return undefined;
}

/**
 * The lines of `show <name>`: every field of the definition with the value it resolves to and where
 * that value comes from, then the system prompt. For a name nothing defines, the AgentDefinitionNotFound message.
 */
function showLines(engine: Engine, name: string): string[] {
	const definition = definitionOf(engine.agentDefinitions(), name);
	if (definition === undefined) {
		return agentDefinitionNotFoundMessage({ name, cwd: engine.cwd, trusted: engine.trusted, agentDir: getAgentDir() }).split(
			"\n",
		);
	}
	const { settings } = engine;
	const tools = definition.tools ?? effectiveChildTools(settings, process.platform);
	const excluded = new Set(settings.childExcludeTools);
	const removed = tools.filter((tool) => excluded.has(tool));
	const prompt = definition.systemPrompt.split(/\r\n|\r/).map(cleanLine);
	return [
		`${definition.name} · ${definition.scope} · ${definition.path}`,
		field("version", "1"),
		field("name", definition.name),
		field("description", cleanLine(definition.description)),
		field("whenToUse", definition.whenToUse === undefined ? "not set" : cleanLine(definition.whenToUse)),
		field(
			"tools",
			`${tools.filter((tool) => !excluded.has(tool)).join(", ") || "none"} (${definition.tools === undefined ? "settings: childTools" : "definition"}` +
				`${removed.length === 0 ? "" : `; childExcludeTools removed ${removed.join(", ")}`})`,
		),
		field(
			"model",
			definition.model !== undefined
				? `${cleanLine(definition.model)} (definition)`
				: settings.subagentModel !== ""
					? `${cleanLine(settings.subagentModel)} (settings: subagentModel)`
					: "the model of the session (neither the definition nor the settings names one)",
		),
		field(
			"thinking",
			definition.thinking === undefined
				? "the thinking level of the run (not set in the definition)"
				: `${cleanLine(definition.thinking)} (definition)`,
		),
		field("mcp", mcpText(definition, settings.childMcp)),
		field(
			"maxToolCalls",
			definition.maxToolCalls !== undefined && definition.maxToolCalls > 0
				? `${definition.maxToolCalls} per ask (definition)`
				: "no limit (not set in the definition)",
		),
		field(
			"context",
			definition.context === undefined
				? "the context of the run (not set in the definition)"
				: `${definition.context} (definition)`,
		),
		field("label", definition.label === undefined ? "not set" : `${cleanLine(definition.label)} (definition)`),
		field(
			"enabled",
			definition.enabled === false
				? "disabled: nothing spawns it (/agent enable <name> turns it back on)"
				: "enabled (or not set, which is the same)",
		),
		"System prompt:",
		...(prompt.join("") === "" ? ["  (empty)"] : prompt),
	];
}

/** Whether a subagent of the definition may use the MCP servers, and where that comes from. */
function mcpText(definition: AgentDefinition, childMcp: boolean): string {
	if (definition.mcp === true) return "on (definition)";
	return childMcp ? "on (settings: childMcp)" : "off (a run may still turn it on)";
}

/** One field of `show`: its name in a column, then its value. */
function field(name: string, value: string): string {
	return `${name.padEnd(LABEL_WIDTH)} ${value}`;
}
