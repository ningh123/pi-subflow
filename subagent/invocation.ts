/**
 * The invocation of one ask: the command line, the environment, and the files that start one pi
 * child process.
 *
 * One ask is one `pi` process in RPC mode. Its session is the session of the agent, so a named
 * agent keeps one conversation across its asks. Unless the user asked for more, it loads no
 * extension but the child extension of this package, which reads the files written here: the
 * configuration of the ask and the persona that is appended to its system prompt. Every path a
 * child writes to, and every path the runner reads from, is derived from one run directory, the
 * parent of the session directory.
 */

import { existsSync } from "node:fs";
import { mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import { effectiveChildTools, type WorkflowSettings } from "../settings.ts";

/** Says to the child extension that this process is a subagent. */
export const CHILD_ENV = "PI_SUBFLOW_CHILD";

/** Names the configuration file of the ask to the child extension. */
export const CHILD_CONFIG_ENV = "PI_SUBFLOW_CHILD_CONFIG";

/** The tool a subagent submits the answer of a typed ask with. */
export const RESULT_TOOL = "workflow_result";

/** The tool a subagent asks the main agent a question, or leaves a note, with. */
export const ASK_TOOL = "workflow_ask";

/** The two tools that carry the protocol between a subagent and this extension. They are never counted against a tool budget. */
export const PROTOCOL_TOOLS: readonly string[] = [RESULT_TOOL, ASK_TOOL];

/** How many times one ask may block on a question for the main agent. */
export const MAX_QUESTIONS_PER_ASK = 3;

/** The files of one ask directory, and the directories of a run that questions and notes pass through. */
export const CONFIG_FILE = "config.json";
export const PERSONA_FILE = "persona.md";
export const RESULT_FILE = "result.json";
/** What the child extension writes once it loaded: the tools the child has, by name, for the runner to hold against what it asked for. */
export const TOOLS_FILE = "tools.json";
export const STDERR_FILE = "stderr.log";
export const QUESTIONS_DIRECTORY = "questions";
export const ANSWERS_DIRECTORY = "answers";
export const NOTES_DIRECTORY = "notes";
export const ASKS_DIRECTORY = "asks";

/** How pi names a built-in extension on the command line. */
const BUILTIN_EXTENSION_PREFIX = "builtin:";

/** The built-in extension that connects the configured MCP servers. */
const BUILTIN_MCP_EXTENSION = `${BUILTIN_EXTENSION_PREFIX}mcp`;

/** The entry a Bun-compiled binary reports in `process.argv[1]`: a file inside its own virtual file system. */
const BUN_VIRTUAL_ENTRY = /^(?:\/\$bunfs\/root\/|[A-Za-z]:[\\/]~BUN[\\/]root[\\/])/;

/** A runtime that runs a script given to it, so the script has to be named on the command line. */
const GENERIC_RUNTIME = /^(?:node|bun)(?:\.exe)?$/i;

/**
 * What one ask is: what the driver asks of a subagent, and how its answer is read. The driver validates the answer of a typed ask against its schema; this module carries it.
 */
export interface AskRequest {
	runId: string;
	/** The same for every attempt of the ask, so a paused ask that starts again writes to the same directory. */
	askId: string;
	/** The agent key of `runtime/keys.ts`, which is also the id of the agent's pi session. */
	agentKey: string;
	/** The display name of the agent. */
	name: string;
	/** The position of the ask among the asks of its agent. */
	ordinal: number;
	instructions: string;
	/** Text appended to the system prompt of the child. */
	persona?: string;
	/** The model the agent names. Omitted, or blank, is `defaultModel`. */
	model?: string;
	/** What the ask returns: the text of the final reply, or a value checked against a JSON Schema. */
	result: { kind: "text" } | { kind: "json"; schema: unknown };
	/** Tool calls of working tools the ask may make, all its attempts together. `0` or omitted is no limit. */
	maxToolCalls?: number;
	/**
	 * Tool calls of working tools the attempts of the ask that are over already made. The child
	 * counts its calls from this number, so the limit holds for the whole ask and is not given again
	 * to an attempt that starts over. Omitted is 0.
	 */
	toolCallsUsed?: number;
	/**
	 * Wall-clock limit of the whole ask, retries included, without the time the ask is paused, in
	 * milliseconds. The driver hands every attempt what is left of it.
	 * `0` or omitted is none.
	 */
	timeoutMs?: number;
	/** Whether the configured MCP servers are connected for the child. */
	mcp: boolean;
	/** The directory of the sessions of the run, `<runDir>/sessions`. Its parent directory is the run directory. */
	sessionDir: string;
	/**
	 * The pi session id the child is started with, when it is not the agent key: a subagent in the
	 * fork context runs in a session of its own, the copy of the host conversation. Omitted is the
	 * agent key, the session the agent keeps across its asks.
	 */
	sessionId?: string;
	/** The working directory of the child: the workspace, the directory of the persona, or the agent's worktree. */
	cwd: string;
	/** The working tools of an agent definition, which replace the tools of the settings. */
	tools?: string[];
	/** The thinking level of an agent definition. Omitted is `defaultThinking`. */
	thinking?: string;
	/** The model of the parent session, used when the agent names none. */
	defaultModel?: string;
	/** The thinking level of the parent session, used when the agent names none. */
	defaultThinking?: string;
	/** Whether the project is trusted, which decides whether the child may read project-local configuration. */
	trusted: boolean;
	/** The file the subagent is told to write its full report to. The driver resolves it and checks that it exists when the ask ends; the runner only names it in the instructions. */
	outputPath?: string;
}

/** What the invocation needs to know about the session a child is started in, which is not part of the ask. */
export interface InvocationOptions {
	/** The working tools of the child: the list of an agent definition, or the `childTools` of the settings. */
	tools: readonly string[];
	/** The `childExcludeTools` of the settings: names or patterns pi removes after every other selection. */
	excluded?: readonly string[];
	/** Whether a child also loads the extensions the user installed (`childExtensions` of the settings). */
	childExtensions: WorkflowSettings["childExtensions"];
	/** The child extension file pi loads. Omitted is the one of this package. */
	childExtensionPath?: string;
	/** Where the files of this ask are, when a test put them somewhere else. Omitted is `<runDir>/asks/<askId>`. */
	askDir?: string;
}

/** How to start the child of one ask. */
export interface Invocation {
	/** The executable to start. */
	command: string;
	/** Its whole command line: the arguments of the runtime, when one is named, and then those of pi. */
	args: string[];
	/** The environment of the parent, with the two variables that the child extension reads. */
	env: Record<string, string>;
	/** The directory the files of this ask are written to. */
	askDir: string;
}

/** What the child extension reads from `config.json`. */
export interface ChildConfig {
	runId: string;
	askId: string;
	agentKey: string;
	/** Directories of the run, absolute: where questions and notes are written and where answers are read from. */
	questionsDir: string;
	answersDir: string;
	notesDir: string;
	/** Tool calls of working tools the ask may make. Absent when there is no limit, and then no tool is ever blocked. */
	maxToolCalls?: number;
	/** Tool calls of working tools the attempts of the ask that are over already made. Absent when there are none; the hook counts from it. */
	toolCallsUsed?: number;
	/** How many blocking questions one ask may ask; the next one is refused. */
	maxQuestions: number;
	result: AskRequest["result"];
}

/** The runtime pi runs under when `piInvocation` has to find the driver itself. */
export interface PiRuntime {
	/** The executable of the current process. */
	execPath: string;
	/** The script the current process was started with, when one was named. */
	entry?: string;
}

/** The run directory of a request: the parent of its session directory. */
export function runDirectoryOf(request: Pick<AskRequest, "sessionDir">): string {
	return dirname(request.sessionDir);
}

/** The directory of the files of one ask: `<runDir>/asks/<askId>`. */
export function askDirectory(runDir: string, askId: string): string {
	return join(runDir, ASKS_DIRECTORY, askId);
}

/**
 * The session id the child of an ask is started with: the session of the fork it runs in, when it
 * has one, and the session of the agent otherwise, which it keeps across its asks.
 */
export function sessionIdOf(request: Pick<AskRequest, "sessionId" | "agentKey">): string {
	return request.sessionId === undefined || request.sessionId.trim() === "" ? request.agentKey : request.sessionId;
}

/** The model the child is started with: the one the agent names, or else the one of the parent session. */
export function modelOf(request: Pick<AskRequest, "model" | "defaultModel">): string | undefined {
	return nonBlank(request.model) ?? nonBlank(request.defaultModel);
}

/** The thinking level the child is started with: the one the agent names, or else the one of the parent session. */
export function thinkingOf(request: Pick<AskRequest, "thinking" | "defaultThinking">): string | undefined {
	return nonBlank(request.thinking) ?? nonBlank(request.defaultThinking);
}

/** The persona as it is written to its file, or `undefined` when the agent has none. */
export function personaOf(request: Pick<AskRequest, "persona">): string | undefined {
	return request.persona === undefined || request.persona.trim() === "" ? undefined : request.persona;
}

/**
 * The working tools the child is started with. An agent definition that names tools replaces the
 * `childTools` of the settings; otherwise they are used, with `powershell` on Windows. The
 * `childExcludeTools` of the settings are applied last to either list, and
 * are passed to pi too, because an entry may be a pattern such as `mcp__*`.
 *
 * @throws When an entry is a `+name` or `-name` modifier, which with the plain protocol tools
 * would make a list of the two forms pi refuses to start.
 */
export function effectiveTools(
	request: Pick<AskRequest, "tools">,
	settings: WorkflowSettings,
	platform = process.platform,
): string[] {
	const excluded = new Set(settings.childExcludeTools);
	const wanted = request.tools ?? effectiveChildTools(settings, platform);
	const tools = [...new Set(wanted)].filter((tool) => tool !== "" && !excluded.has(tool));
	// pi takes a `--tools` list as plain names and patterns, or as only `+name`/`-name` entries, and
	// refuses one that mixes the two. The protocol tools always join the list as plain names, so a
	// single modifier entry would make every child of the definition exit 1 before it did anything.
	// The entry is rejected here, while the ask is prepared, rather than stripped, which would take
	// the meaning the definition gave it away without a word.
	const modifier = tools.find((tool) => tool.startsWith("+") || tool.startsWith("-"));
	if (modifier !== undefined) {
		throw new Error(
			`The tool list holds ${JSON.stringify(modifier)}: pi takes plain tool names, or only +name and -name entries, never both, and the protocol tools are always plain names, so a child started on this list would be refused. Name the tools plainly instead.`,
		);
	}
	return tools;
}

/** How pi is started when no script of the runtime has to be named: the executable, and the pi arguments that follow it. */
export interface PiDriver {
	command: string;
	/** What has to come before the pi arguments, such as the script a `node` or `bun` executable runs. */
	prefix: string[];
}

/** The command line, the environment, and the directory of one ask. */
export function buildInvocation(request: AskRequest, options: InvocationOptions, driver: PiDriver = piInvocation()): Invocation {
	const askDir = options.askDir ?? askDirectory(runDirectoryOf(request), request.askId);

	const args = [
		"--mode",
		"rpc",
		"--session-dir",
		request.sessionDir,
		"--session-id",
		sessionIdOf(request),
		"--tools",
		[...new Set([...options.tools, ...PROTOCOL_TOOLS])].join(","),
	];
	// A subagent runs with what its ask gives it: no skills, prompt templates, or context files of
	// the user are loaded, which today would teach it tools it does not have.
	args.push("--no-skills", "--no-prompt-templates", "--no-context-files");
	const excluded = options.excluded ?? [];
	if (excluded.length > 0) {
		args.push("--exclude-tools", excluded.join(","));
	}
	const model = modelOf(request);
	if (model !== undefined) {
		args.push("--model", model);
	}
	const thinking = thinkingOf(request);
	if (thinking !== undefined) {
		args.push("--thinking", thinking);
	}
	if (personaOf(request) !== undefined) {
		args.push("--append-system-prompt", join(askDir, PERSONA_FILE));
	}
	args.push("--extension", options.childExtensionPath ?? childExtensionPath());

	args.push(request.trusted ? "--approve" : "--no-approve");
	if (options.childExtensions === "user") {
		// The built-in MCP support would load with everything else, so it is turned off by name unless the ask wants it.
		if (!request.mcp) {
			args.push("--no-mcp");
		}
	} else {
		// This alone leaves the built-in MCP support off; an explicit path still loads.
		args.push("--no-extensions");
	}
	if (request.mcp) {
		args.push("--extension", BUILTIN_MCP_EXTENSION);
	}

	return {
		command: driver.command,
		args: [...driver.prefix, ...args],
		env: childEnvironment(askDir),
		askDir,
	};
}

/** The environment of a child: the environment of the parent, with the two variables the child extension reads. */
export function childEnvironment(askDir: string, parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(parent)) {
		if (value !== undefined) {
			env[name] = value;
		}
	}
	env[CHILD_ENV] = "1";
	env[CHILD_CONFIG_ENV] = join(askDir, CONFIG_FILE);
	return env;
}

/** The configuration of one ask, which `writeAskFiles` writes to `config.json`. */
export function buildChildConfig(request: AskRequest, runDir = runDirectoryOf(request)): ChildConfig {
	return {
		runId: request.runId,
		askId: request.askId,
		agentKey: request.agentKey,
		questionsDir: join(runDir, QUESTIONS_DIRECTORY),
		answersDir: join(runDir, ANSWERS_DIRECTORY),
		notesDir: join(runDir, NOTES_DIRECTORY),
		...toolBudgetOf(request),
		maxQuestions: MAX_QUESTIONS_PER_ASK,
		result: request.result,
	};
}

/**
 * Writes `config.json`, and `persona.md` when the agent has a persona, to the ask directory,
 * which is created when it does not exist. The result of an earlier attempt of the same ask is
 * removed, because a paused ask that starts again uses the same directory, and so is the report
 * of the tools of that attempt: the child of this one writes its own.
 */
export async function writeAskFiles(request: AskRequest, askDir: string): Promise<void> {
	await mkdir(askDir, { recursive: true });
	await rm(join(askDir, RESULT_FILE), { force: true });
	await rm(join(askDir, TOOLS_FILE), { force: true });
	const config = buildChildConfig(request, runDirectoryOf(request));
	await writeJsonFile(join(askDir, CONFIG_FILE), config);
	const persona = personaOf(request);
	if (persona === undefined) {
		await rm(join(askDir, PERSONA_FILE), { force: true });
	} else {
		await writeFile(join(askDir, PERSONA_FILE), persona, "utf8");
	}
}

/**
 * How to start pi from the process this extension runs in, found the way pi's own subagent
 * example does: the script it was started with under its own runtime when that file exists, the
 * executable itself when it is not a plain `node` or `bun`, and otherwise `pi` from the path.
 */
export function piInvocation(runtime: PiRuntime = { execPath: process.execPath, entry: process.argv[1] }): PiDriver {
	if (runtime.entry !== undefined && !BUN_VIRTUAL_ENTRY.test(runtime.entry) && existsSync(runtime.entry)) {
		return { command: runtime.execPath, prefix: [runtime.entry] };
	}
	if (!GENERIC_RUNTIME.test(basename(runtime.execPath))) {
		return { command: runtime.execPath, prefix: [] };
	}
	return { command: "pi", prefix: [] };
}

/** The child extension of this package, as pi is given it on the command line. */
export function childExtensionPath(): string {
	return fileURLToPath(new URL("./child-extension.ts", import.meta.url));
}

/** Whether a name is one of pi's session files of the agent: `<timestamp>_<agentKey>.jsonl`. */
export function isSessionFileName(name: string, agentKey: string): boolean {
	return name.endsWith(`_${agentKey}.jsonl`);
}

/**
 * The newest of the named session files, as a path in `sessionDir`, or `undefined` when none of
 * them belongs to the agent. The listing and the stat of the files are done by the caller, whose IO
 * is synchronous in the UI and asynchronous in the child; this is the rule both wrappers share.
 */
export function newestSessionPath(
	sessionDir: string,
	agentKey: string,
	candidates: readonly { name: string; modifiedAt: number }[],
): string | undefined {
	let newest: { name: string; modifiedAt: number } | undefined;
	for (const candidate of candidates) {
		if (!isSessionFileName(candidate.name, agentKey)) continue;
		if (newest === undefined || candidate.modifiedAt > newest.modifiedAt) newest = candidate;
	}
	return newest === undefined ? undefined : join(sessionDir, newest.name);
}

/**
 * The session file of an agent in a session directory: the newest of the files pi names
 * `<timestamp>_<agentKey>.jsonl`. `undefined` when the directory has none.
 */
export async function findSessionFile(sessionDir: string, agentKey: string): Promise<string | undefined> {
	let names: string[];
	try {
		names = await readdir(sessionDir);
	} catch {
		// A session directory that does not exist yet, or cannot be listed, holds no session.
		return undefined;
	}
	const candidates: { name: string; modifiedAt: number }[] = [];
	for (const name of names) {
		if (!isSessionFileName(name, agentKey)) continue;
		const stats = await stat(join(sessionDir, name)).catch(() => undefined);
		if (stats?.isFile()) candidates.push({ name, modifiedAt: stats.mtimeMs });
	}
	return newestSessionPath(sessionDir, agentKey, candidates);
}

/**
 * Makes pi find the conversation of an agent after the agent moved to another directory, which is
 * what an amend does to an agent in a worktree. pi looks a `--session-id` up among
 * the files of `--session-dir` by the id and by the working directory named in the header of the
 * file, which it compares as text with the directory the child works in, and it starts an empty
 * session when no file names that directory. An amend copies the sessions of a run and makes its
 * worktrees again under the new run directory, so the header of a copied session still names the
 * old one.
 *
 * The newest session file of the agent gets the working directory of the ask for its own when its
 * header names another. Nothing else of the file changes. Returns whether the file was rewritten.
 */
export async function relocateSession(
	request: Pick<AskRequest, "sessionDir" | "agentKey" | "sessionId" | "cwd">,
): Promise<boolean> {
	const sessionId = sessionIdOf(request);
	const found = await findSessionFile(request.sessionDir, sessionId);
	// The directory is written the way the child names its own, by its real path: that is what pi compares it with.
	const cwd = found === undefined ? undefined : await realpath(request.cwd).catch(() => undefined);
	if (found === undefined || cwd === undefined) {
		return false;
	}
	const file = await realpath(found).catch(() => found);
	const header = await readSessionHeader(file);
	if (header === undefined || header.value.id !== sessionId) {
		return false;
	}
	// A header may name no directory at all: pi finds such a session by no directory.
	const named = header.value.cwd;
	if (typeof named === "string" && sameDirectory(named, cwd)) {
		return false;
	}
	await replaceFirstLine(file, header.bytes, `${JSON.stringify({ ...header.value, cwd })}\n`);
	return true;
}

/** The most of the start of a session file that is read for its header, as much as pi reads. */
const SESSION_HEADER_LIMIT = 1024 * 1024;

/** How much of a file is read or written at a time when its first line is replaced. */
const FILE_PIECE_LENGTH = 256 * 1024;

/** The first line of a session file read as the header of a session, and how many bytes it takes, its line feed included. */
interface SessionHeader {
	value: Record<string, unknown>;
	bytes: number;
}

/**
 * The header of a session file: its first line, when that is JSON for an entry of type `session`.
 * `undefined` for a file whose first line is not that, or is longer than pi reads.
 */
async function readSessionHeader(file: string): Promise<SessionHeader | undefined> {
	const handle = await open(file, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.alloc(64 * 1024);
		let text = "";
		while (Buffer.byteLength(text) <= SESSION_HEADER_LIMIT) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			text += bytesRead === 0 ? decoder.end() : decoder.write(buffer.subarray(0, bytesRead));
			const end = text.indexOf("\n");
			if (end !== -1) {
				return sessionHeaderOf(text.slice(0, end), Buffer.byteLength(text.slice(0, end)) + 1);
			}
			if (bytesRead === 0) {
				return text.trim() === "" ? undefined : sessionHeaderOf(text, Buffer.byteLength(text));
			}
		}
		return undefined;
	} finally {
		await handle.close();
	}
}

function sessionHeaderOf(line: string, bytes: number): SessionHeader | undefined {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	return isJsonObject(value) && value.type === "session" ? { value, bytes } : undefined;
}

/**
 * Puts a new first line on a file. The line goes to a temporary file beside it, the rest of the
 * file follows byte for byte, and the temporary file is renamed over the old one, so a reader
 * sees either the old file or the new one. `bytes` is how many bytes of the file the old first line
 * took, its line feed included.
 */
async function replaceFirstLine(file: string, bytes: number, line: string): Promise<void> {
	const temporary = `${file}.${process.pid}.header.tmp`;
	const source = await open(file, "r");
	const target = await open(temporary, "wx");
	try {
		await target.writeFile(line);
		const { size } = await source.stat();
		const buffer = Buffer.alloc(FILE_PIECE_LENGTH);
		for (let position = bytes; position < size; ) {
			const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
			if (bytesRead === 0) {
				break;
			}
			await target.write(buffer, 0, bytesRead);
			position += bytesRead;
		}
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	} finally {
		await source.close();
		await target.close();
	}
	await rename(temporary, file);
}

/** Whether two paths name one directory, the way pi compares the directory of a session header with the one it works in: as resolved text. */
function sameDirectory(left: string | undefined, right: string): boolean {
	if (left === undefined || left === "") {
		return false;
	}
	const a = resolve(left);
	const b = resolve(right);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The message the child is prompted with: the instructions of the ask, then what the ask expects
 * as its answer. A typed ask is told to submit through `workflow_result`, and an ask with an
 * output file is told to write the full report there and to answer with a summary. The output
 * path is sent as the driver resolved it; whether the file appears is the driver's to check.
 */
export function formatInstructions(request: AskRequest): string {
	const expectations: string[] = [];
	if (request.result.kind === "json") {
		expectations.push(
			`When you are done, submit your final answer by calling the \`${RESULT_TOOL}\` tool with the answer as its arguments; do not put the answer in your reply.`,
		);
	}
	const outputPath = nonBlank(request.outputPath);
	if (outputPath !== undefined) {
		expectations.push(`Write your full report to the file ${outputPath} and answer with a short summary of it.`);
	}
	return [request.instructions.trimEnd(), expectations.join(" ")].filter((part) => part !== "").join("\n\n");
}

/** Whether an ask limits its tool calls: a positive number. `0` and anything else mean no limit. */
export function hasToolBudget(maxToolCalls: number | undefined): maxToolCalls is number {
	return typeof maxToolCalls === "number" && Number.isInteger(maxToolCalls) && maxToolCalls > 0;
}

/**
 * The tool budget of the configuration of an ask: the limit, when the ask has one, with the calls
 * its earlier attempts made. A count that is not a whole number above zero is left out, and then
 * the child counts from zero; without a limit there is nothing to carry a count over to.
 */
function toolBudgetOf(
	request: Pick<AskRequest, "maxToolCalls" | "toolCallsUsed">,
): Pick<ChildConfig, "maxToolCalls" | "toolCallsUsed"> {
	if (!hasToolBudget(request.maxToolCalls)) {
		return {};
	}
	const used = request.toolCallsUsed;
	return {
		maxToolCalls: request.maxToolCalls,
		...(typeof used === "number" && Number.isInteger(used) && used > 0 ? { toolCallsUsed: used } : {}),
	};
}

/** Whether the `workflow_result` tool of a typed ask takes the answer behind one `value` property. */
export function resultIsWrapped(schema: unknown): boolean {
	return !isObjectSchema(schema);
}

/**
 * The JSON Schema the `workflow_result` tool takes for the schema of a typed ask. A tool's
 * arguments are always an object, so a schema whose top level is not an object is given one
 * property, `value`, that holds the answer; an object schema is the tool's schema itself.
 */
export function resultParameters(schema: unknown): Record<string, unknown> {
	return isObjectSchema(schema)
		? schema
		: { type: "object", properties: { value: schema }, required: ["value"], additionalProperties: false };
}

/**
 * The answer out of the arguments the `workflow_result` tool was called with, which is behind
 * `value` when the schema made the tool wrap it. This is the one unwrap: the child extension
 * writes what this returns to `result.json`, and the runner reads the file as it stands
 * (`readSubmitted` of `runner.ts`), so the file holds the answer itself, never the envelope.
 */
export function unwrapResult(value: unknown, schema: unknown): unknown {
	if (!resultIsWrapped(schema)) {
		return value;
	}
	return isJsonObject(value) && "value" in value ? value.value : undefined;
}

/** Counts the temporary files this process writes, so that two writes to one path never share a temporary file. */
let temporaryFiles = 0;

/**
 * Writes JSON with tab indentation and a closing newline, through a temporary file, so a reader
 * never sees half of it. Two writes to the same path from one process, such as a tool call pi
 * runs twice in parallel, each get a temporary file of their own.
 */
export async function writeJsonFile(path: string, value: unknown): Promise<void> {
	temporaryFiles += 1;
	const temporary = `${path}.${process.pid}.${temporaryFiles}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, "\t")}\n`, "utf8");
	await rename(temporary, path);
}

function nonBlank(value: string | undefined): string | undefined {
	return value !== undefined && value.trim() !== "" ? value : undefined;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isObjectSchema(schema: unknown): schema is Record<string, unknown> {
	return isJsonObject(schema) && schema.type === "object";
}
