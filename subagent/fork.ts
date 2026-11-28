/**
 * The fork of a conversation: what a subagent that runs with the context `"fork"` starts from.
 *
 * A fresh subagent begins with an empty session; a forked one begins with a copy of the host
 * conversation, so it reads what the user and the main agent did before the task. The copy is a
 * pure context inherit: it holds the host conversation and nothing of its own, for the task of
 * the child is the prompt the runner gives it once the session is loaded, and a copy that also
 * carried the task would put it before the child twice. What the copy may add is a result for a
 * tool call of the host that no answer was written for: a call that is left open at the end,
 * which is where a host that is running a delegation stands, would be a conversation the
 * provider of the child refuses at its first call.
 *
 * The copy is a session of its own, written into the sessions directory of the run under a
 * session id of its own, so the child is launched with `--session-id` like any other and the
 * file of the host is never opened for writing. The copy carries the working directory of the
 * child in its header, which is what pi reads a `--session-id` up against, and it never holds
 * what this extension wrote into the host session: the cards and notices of earlier subagents
 * are traffic of the delegation, not of the work.
 *
 * Everything here reads the host session and writes one new file; nothing here continues or
 * rewrites a session that exists. A host session that cannot be found or read is an error the
 * caller reports, never a reason to start fresh after all.
 */

import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** What a session id may be made of, the way pi reads one on the command line. */
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** The prefix of the entry types this extension writes into a session. */
const OWN_ENTRY_PREFIX = "pi-subflow-";

/** How much of the start of a session file is read for its header, as much as pi reads. */
const HEADER_LIMIT = 1024 * 1024;

/** One entry of a session file, as it was read: an object the session tree links by its `id`. */
type SessionEntry = Record<string, unknown>;

/** What `forkSession` needs to copy a host conversation for one child. */
export interface ForkSessionOptions {
	/** The id of the host session to copy. */
	hostSessionId: string;
	/** The working directory of the host session, which its file is looked up by. */
	hostCwd: string;
	/** pi's agent directory. Omitted is the one pi resolves. */
	agentDir?: string;
	/** The directory the copy is written to: `<runDir>/sessions`. It is created when it is not there. */
	targetDir: string;
	/** The session id of the copy, which the child is launched with. */
	sessionId: string;
	/** The working directory of the child, which the header of the copy names. */
	cwd: string;
	/** The most the copy may hold, in bytes; the oldest entries go first. The header and the first user message are always kept. */
	maxBytes: number;
	/** The time the copy is written with, in ms since the epoch; `Date.now` by default. */
	now?: () => number;
}

/** What `forkSession` wrote. */
export interface ForkedSession {
	/** The session id of the copy. */
	sessionId: string;
	/** The file the copy was written to. */
	sessionFile: string;
	/** How many entries the copy carries, the header and a result that closes an open tool call included. */
	entries: number;
	/** How many host entries the copy left out: this extension's own, and the oldest past the byte cap. */
	dropped: number;
}

/** The session id a child of `agentKey` runs under when it is launched in the fork context: one of its own, derived from its key. */
export function forkSessionId(agentKey: string): string {
	return `${agentKey}.fork`;
}

/**
 * The session file of the host session in pi's store: the newest of the files of its project
 * directory that carry its id. pi keeps every session under
 * `<agentDir>/sessions/<encoded cwd>/<timestamp>_<id>.jsonl`, and reads a `--session-id` up
 * against the id and the working directory of the header of a file, so a copy that is launched
 * the same way has to carry both.
 *
 * `undefined` when the store holds no such file, which the caller reports: a fork without a host
 * session to copy does not quietly start fresh. Throws when a file of the session is there but
 * cannot be read as one, since a host session that is broken is not a missing one.
 */
export async function findHostSessionFile(agentDir: string, hostSessionId: string, hostCwd: string): Promise<string | undefined> {
	// The directory pi keeps the sessions of a working directory in, encoded the way pi encodes it.
	const project = `--${resolve(hostCwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
	const directory = join(resolve(agentDir), "sessions", project);
	let names: string[];
	try {
		names = await readdir(directory);
	} catch {
		// The project holds no sessions yet: the host session is missing, and that is reported, not softened.
		return undefined;
	}
	const suffix = `_${hostSessionId}.jsonl`;
	let newest: { path: string; modifiedAt: number } | undefined;
	for (const name of names) {
		if (!name.endsWith(suffix)) continue;
		const path = join(directory, name);
		const stats = await stat(path).catch(() => undefined);
		if (stats?.isFile() && (newest === undefined || stats.mtimeMs > newest.modifiedAt)) {
			newest = { path, modifiedAt: stats.mtimeMs };
		}
	}
	if (newest === undefined) return undefined;
	const header = await readSessionHeader(newest.path);
	if (header === undefined) {
		throw new Error(`The host session file ${newest.path} does not start with a session header, so it cannot be forked.`);
	}
	if (header.id !== hostSessionId) {
		throw new Error(
			`The host session file ${newest.path} names the session ${JSON.stringify(header.id)}, not ${JSON.stringify(hostSessionId)}.`,
		);
	}
	if (!sameDirectory(typeof header.cwd === "string" ? header.cwd : undefined, hostCwd)) {
		throw new Error(
			`The host session file ${newest.path} names the directory ${JSON.stringify(typeof header.cwd === "string" ? header.cwd : "")}, not ${JSON.stringify(hostCwd)}; it cannot be forked for a child that works elsewhere.`,
		);
	}
	return newest.path;
}

/**
 * Copies the host conversation for one child (the fork context): the session file of the host is
 * read, the entries of this extension are left out, the rest is cut back oldest first to
 * `maxBytes` (the header and the first user message always stay), and what is kept is written
 * under `sessionId` into `targetDir`, with the id and the working directory of the child in its
 * header. The task of the child is not in the copy: the prompt the runner gives the child once
 * the session is loaded carries it. A tool call of the host that no result answers is closed
 * with a result of the copy's own, so the child never reads a conversation that owes an answer
 * nobody in it can give.
 *
 * The copy is a session of its own and the only file this writes: the host session, and any
 * session file that is at the target already, are never opened for writing.
 *
 * @throws When `sessionId` is not one pi accepts, when the host session file is missing, when it
 *   cannot be read as a session, or when a file is at the target already. The caller reports the
 *   error; nothing falls back to a fresh session.
 */
export async function forkSession(options: ForkSessionOptions): Promise<ForkedSession> {
	if (!SESSION_ID.test(options.sessionId)) {
		throw new Error(
			`The session id of a fork must start and end with a letter or a digit and hold only letters, digits, ".", "_", and "-", not ${JSON.stringify(options.sessionId)}.`,
		);
	}
	const agentDir = options.agentDir ?? getAgentDir();
	const hostFile = await findHostSessionFile(agentDir, options.hostSessionId, options.hostCwd);
	if (hostFile === undefined) {
		throw new Error(
			`No session file of the session ${JSON.stringify(options.hostSessionId)} was found under ${join(resolve(agentDir), "sessions")} for the directory ${JSON.stringify(options.hostCwd)}, so the conversation cannot be forked.`,
		);
	}
	const { header: hostHeader, entries } = await readSessionEntries(hostFile);
	const at = (options.now ?? Date.now)();
	// The copy is a session of its own: it carries the id and the working directory of the child,
	// which pi reads a `--session-id` up against, and it names the session it was forked from.
	const header: SessionHeader = { ...hostHeader, id: options.sessionId, cwd: options.cwd, parentSession: hostFile };

	const kept = fitEntries(entries, options.maxBytes, byteLengthOf(header));
	// A call the host left open is closed after the cut: the closing result is small, and it is
	// what makes the copy a conversation the provider of the child takes.
	const closings = closingEntries(kept, entries, at);
	// The copy reads as one conversation: every entry follows the one before it, whatever the tree of the host said.
	relink([...kept, ...closings]);

	const fileTimestamp = new Date(at).toISOString().replace(/[:.]/g, "-");
	const sessionFile = join(options.targetDir, `${fileTimestamp}_${options.sessionId}.jsonl`);
	// A copy is written once: one that is at the target already belongs to another child of the same id.
	if ((await stat(sessionFile).catch(() => undefined)) !== undefined) {
		throw new Error(`A session file is at ${sessionFile} already; a fork is never written over one.`);
	}
	await mkdir(options.targetDir, { recursive: true });
	await writeLines(sessionFile, [JSON.stringify(header), ...[...kept, ...closings].map((entry) => JSON.stringify(entry))]);
	return {
		sessionId: options.sessionId,
		sessionFile,
		entries: kept.length + closings.length + 1,
		dropped: entries.length - kept.length,
	};
}

/** The first line of a session file read as the header of a session: its id and its working directory are what a lookup goes by. */
type SessionHeader = SessionEntry & { id?: unknown; cwd?: unknown };

/** Reads a session file: its header, then every entry that follows it, in the order of the file. */
async function readSessionEntries(file: string): Promise<{ header: SessionHeader; entries: SessionEntry[] }> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		throw new Error(`The host session file ${file} could not be read: ${messageOf(error)}`);
	}
	const lines = text.split("\n").filter((line) => line.trim() !== "");
	const header = lines.length > 0 ? asEntry(lines[0]) : undefined;
	if (header === undefined || header.type !== "session") {
		throw new Error(`The host session file ${file} does not start with a session header, so it cannot be forked.`);
	}
	const entries: SessionEntry[] = [];
	for (const line of lines.slice(1)) {
		// A line that cannot be read is left out, the way pi reads a session past broken lines.
		const entry = asEntry(line);
		if (entry !== undefined) entries.push(entry);
	}
	return { header, entries };
}

/** The value of one line of a session file, or `undefined` when the line holds no object. */
function asEntry(line: string): SessionEntry | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as SessionEntry) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The header of a session file: its first line, when that is JSON for an entry of type `session`.
 * `undefined` for a file whose first line is not that, or is longer than pi reads.
 */
async function readSessionHeader(file: string): Promise<SessionHeader | undefined> {
	const handle = await open(file, "r").catch(() => undefined);
	if (handle === undefined) return undefined;
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.alloc(64 * 1024);
		let text = "";
		for (;;) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			text += bytesRead === 0 ? decoder.end() : decoder.write(buffer.subarray(0, bytesRead));
			const end = text.indexOf("\n");
			if (end !== -1) {
				const line = text.slice(0, end);
				return Buffer.byteLength(line) > HEADER_LIMIT ? undefined : (asEntry(line) ?? undefined);
			}
			if (bytesRead === 0) return text.trim() === "" ? undefined : asEntry(text);
			if (Buffer.byteLength(text) > HEADER_LIMIT) return undefined;
		}
	} finally {
		await handle.close();
	}
}

/** Whether an entry is one this extension wrote into a session: a card, a notice, or the output of a command. */
function isOwnEntry(entry: SessionEntry): boolean {
	if (typeof entry.type === "string" && entry.type.startsWith(OWN_ENTRY_PREFIX)) return true;
	return entry.type === "custom" && typeof entry.customType === "string" && entry.customType.startsWith(OWN_ENTRY_PREFIX);
}

/**
 * The entries of the copy, within the byte cap: the newest are kept, the oldest go first, and the
 * first user message of the conversation always stays, so the child reads how the work began.
 * `reserved` is what is kept besides the entries: the header. An entry of this extension is never
 * kept.
 *
 * A tool call and its result are one unit that is never cut apart: an assistant message that
 * makes tool calls and every entry that answers one of them are kept together or dropped
 * together, whatever of the two comes first in the file. A copy that held one without the other
 * would be a conversation the provider of the child refuses at its first call.
 */
function fitEntries(entries: readonly SessionEntry[], maxBytes: number, reserved: number): SessionEntry[] {
	const carried = entries.filter((entry) => !isOwnEntry(entry));
	const firstUser = carried.findIndex(isUserMessage);
	// What is left of the cap for the entries, once the header has had its share.
	let budget = maxBytes - reserved;
	// The units of the copy, in the order of the file: each holds the indexes of its entries, and
	// one unit is what the cap decides about.
	const units: number[][] = [];
	const unitOfAssistant = new Map<number, number>();
	/** Where each tool call is made: the carried entry of the assistant that names it, first come first served. */
	const assistantOfCall = new Map<string, number>();
	for (const [index, entry] of carried.entries()) {
		for (const id of toolCallIdsOf(entry)) if (!assistantOfCall.has(id)) assistantOfCall.set(id, index);
	}
	/** A result whose call has not been read yet, because the call comes later in the file. */
	const earlyResults = new Map<string, number[]>();
	for (const [index, entry] of carried.entries()) {
		const calls = toolCallIdsOf(entry);
		if (calls.length > 0) {
			// The assistant entry opens the unit of its calls; results seen before it join it here,
			// results seen after it join it below.
			const unit = [index, ...calls.flatMap((id) => earlyResults.get(id) ?? [])];
			for (const id of calls) earlyResults.delete(id);
			unitOfAssistant.set(index, units.length);
			units.push(unit);
			continue;
		}
		const callId = toolCallIdOf(entry);
		if (callId === undefined) {
			units.push([index]);
			continue;
		}
		const owner = assistantOfCall.get(callId);
		if (owner === undefined) {
			units.push([index]);
			continue;
		}
		const unit = unitOfAssistant.get(owner);
		if (unit !== undefined) {
			units[unit]?.push(index);
		} else {
			// The call is still ahead in the file: the pair is decided when it is read.
			const waiting = earlyResults.get(callId) ?? [];
			waiting.push(index);
			earlyResults.set(callId, waiting);
		}
	}
	// The size of a unit is the size of it all: no unit is cut inside.
	const sizes = units.map((unit) => unit.reduce((total, index) => total + byteLengthOf(carried[index] ?? {}), 0));
	const keptIndexes: number[] = [];
	for (let unit = units.length - 1; unit >= 0; unit--) {
		const indexes = units[unit] ?? [];
		const mustKeep = indexes.includes(firstUser);
		const size = sizes[unit] ?? 0;
		// The unit of the first user message is kept whatever it costs; the rest fit while the cap lets them.
		if (!mustKeep && size > budget) continue;
		budget -= size;
		keptIndexes.push(...indexes);
	}
	return keptIndexes.sort((left, right) => left - right).map((index) => carried[index] ?? {});
}

/** The ids of the tool calls one entry makes: an assistant message may make several. */
function toolCallIdsOf(entry: SessionEntry): string[] {
	const message = entry.message;
	if (entry.type !== "message" || typeof message !== "object" || message === null) return [];
	const content = (message as SessionEntry).content;
	if (!Array.isArray(content)) return [];
	return content
		.filter(
			(block): block is SessionEntry =>
				typeof block === "object" && block !== null && (block as SessionEntry).type === "toolCall",
		)
		.map((block) => block.id)
		.filter((id): id is string => typeof id === "string");
}

/** The one call a tool result answers, when the entry is one. */
function toolCallIdOf(entry: SessionEntry): string | undefined {
	const message = entry.message;
	if (entry.type !== "message" || typeof message !== "object" || message === null) return undefined;
	const record = message as SessionEntry;
	return record.role === "toolResult" && typeof record.toolCallId === "string" ? record.toolCallId : undefined;
}

/** Walks the kept entries and makes each one follow the one before it, so the copy reads as one conversation. */
function relink(entries: readonly SessionEntry[]): void {
	let previous: string | undefined;
	for (const entry of entries) {
		entry.parentId = previous ?? null;
		previous = typeof entry.id === "string" ? entry.id : undefined;
	}
}

/** What the result that closes a call the host left open says: the work went to a subagent, and the answer is not in this conversation. */
const HANDED_OFF_TEXT =
	"The delegation that produced this call was handed off to a subagent that runs in a session of its own; no result of it is recorded in this conversation. Continue from the next message you are given.";

/**
 * The entries that close the tool calls of `kept` no result answers: one result per open call,
 * each after the last kept entry. A copy that ended on an open call, or held one anywhere, would
 * hand the child a conversation its provider refuses, and one a small model reads as its turn to
 * invent the answer of the call. The host entries are read for ids too, so a closing entry never
 * takes the id of an entry the cut left out.
 */
function closingEntries(kept: readonly SessionEntry[], host: readonly SessionEntry[], at: number): SessionEntry[] {
	const answered = new Set<string>();
	for (const entry of kept) {
		const id = toolCallIdOf(entry);
		if (id !== undefined) answered.add(id);
	}
	const closings: SessionEntry[] = [];
	for (const entry of kept) {
		for (const callId of toolCallIdsOf(entry)) {
			if (answered.has(callId)) continue;
			answered.add(callId);
			closings.push({
				type: "message",
				id: unusedId([...host, ...closings]),
				parentId: null,
				timestamp: new Date(at).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: callId,
					toolName: toolCallNameOf(entry, callId),
					content: [{ type: "text", text: HANDED_OFF_TEXT }],
					isError: false,
					timestamp: at,
				},
			});
		}
	}
	return closings;
}

/** The name of the tool a call of `callId` makes, as the entry that makes it wrote it, or an empty string. */
function toolCallNameOf(entry: SessionEntry, callId: string): string {
	const message = entry.message;
	if (entry.type !== "message" || typeof message !== "object" || message === null) return "";
	const content = (message as SessionEntry).content;
	if (!Array.isArray(content)) return "";
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const record = block as SessionEntry;
		if (record.type === "toolCall" && record.id === callId && typeof record.name === "string") return record.name;
	}
	return "";
}

/** An id for an entry of the copy that no entry of the host has: `fork-<n>`. */
function unusedId(entries: readonly SessionEntry[]): string {
	const taken = new Set(entries.map((entry) => entry.id).filter((id): id is string => typeof id === "string"));
	for (let n = 1; ; n++) {
		const id = `fork-${n}`;
		if (!taken.has(id)) return id;
	}
}

/** Whether an entry carries a message of the user. */
function isUserMessage(entry: SessionEntry): boolean {
	const message = entry.message;
	return entry.type === "message" && typeof message === "object" && message !== null && (message as SessionEntry).role === "user";
}

/** The bytes a line of the copy takes, its line feed included. */
function byteLengthOf(entry: SessionEntry): number {
	return Buffer.byteLength(JSON.stringify(entry)) + 1;
}

/** Writes the lines of a session file, each with its line feed, so a reader sees the whole file or none of it. */
async function writeLines(file: string, lines: readonly string[]): Promise<void> {
	const temporary = `${file}.${process.pid}.fork.tmp`;
	try {
		await writeFile(temporary, `${lines.join("\n")}\n`, { flag: "wx" });
		await rename(temporary, file);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}

/** Whether two paths name one directory, the way pi compares the directory of a header with the one it works in. */
function sameDirectory(left: string | undefined, right: string): boolean {
	if (typeof left !== "string" || left === "") return false;
	const a = resolve(left);
	const b = resolve(right);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
