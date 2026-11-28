/**
 * The last messages of a session file of pi, kept between the reads of the monitor and of the
 * `workflow_run transcript` tool: a file whose stamp did not change is not read again, and a file
 * that grew is read only from the byte where the last read stopped, so a session that runs for
 * hours is never parsed whole for every frame. A final line the writer has not finished yet is
 * left out until it ends, as a read of the whole file skips it too.
 */

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

/** One message of a subagent's session, as the transcript view draws it. */
export interface SessionMessage {
	role: string;
	text: string;
}

/** The bytes of a file from `start` on, as text. */
export type SessionRead = (path: string, start: number) => string;

/** Whether a value is a plain object, as an entry of a session file is. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A text a record names, or `undefined` when it names none. */
function textOf(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** The messages of one entry of a session file of pi. */
function messageLines(message: Record<string, unknown>): SessionMessage[] {
	const role = textOf(message.role) ?? "text";
	if (role === "assistant") {
		// pi 1.6 writes a tool call as a block of the content, `{ type: "toolCall", name, arguments }`;
		// older writers carried the calls in a `toolCalls` field beside the content, which is read too.
		const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
		return [
			...texts(message.content).map((text) => ({ role: "assistant", text })),
			...callBlocks(message.content),
			...calls.flatMap((call) => callLine(call) ?? []),
		];
	}
	if (role === "toolResult") {
		const tool = textOf(message.toolName) ?? "tool";
		return texts(message.content).map((text) => ({ role: "toolResult", text: `${tool}: ${text}` }));
	}
	return texts(message.content).map((text) => ({ role, text }));
}

/** The transcript line of one tool call: its name and its arguments as the writer of the session kept them. */
function callLine(call: unknown): SessionMessage | undefined {
	if (!isRecord(call)) return undefined;
	return { role: "toolCall", text: `${textOf(call.name) ?? "tool"} ${JSON.stringify(call.arguments ?? {})}` };
}

/** The tool calls among the blocks of a content, as pi writes them since it keeps calls in the content. */
function callBlocks(content: unknown): SessionMessage[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((block) => (isRecord(block) && block.type === "toolCall" ? (callLine(block) ?? []) : []));
}

/** The texts of the content of a message of pi: what the blocks that carry a text of their own say, and nothing else. */
function texts(content: unknown): string[] {
	if (typeof content === "string") return content === "" ? [] : [content];
	if (!Array.isArray(content)) return [];
	return content.flatMap((block): string[] => {
		const text = isRecord(block) ? textOf(block.text) : undefined;
		return text === undefined ? [] : [text];
	});
}

/**
 * The messages of a piece of a session file, oldest first, and how many bytes of the piece end in
 * final lines: every line a line feed ends is final, whatever it holds, and the last line without
 * one only when it already holds a whole JSON value, since a writer never writes into a line that
 * parses. An entry that is not a whole message yet is left out, so a line that is still being
 * written shows up once it is done and never before. The count is of bytes, not of characters of
 * the text: it is what the next read starts at, and a line of more than one byte per character
 * holds more of them than a count of the text would say.
 */
function parseLines(piece: string): { messages: SessionMessage[]; bytes: number } {
	const messages: SessionMessage[] = [];
	let bytes = 0;
	const lines = piece.split("\n");
	for (let at = 0; at < lines.length; at++) {
		const line = lines[at] ?? "";
		const final = at < lines.length - 1;
		if (final || parsesWhole(line)) {
			bytes += Buffer.byteLength(line, "utf8") + (final ? 1 : 0);
		}
		if (line.trim() === "") continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (isRecord(entry) && entry.type === "message" && isRecord(entry.message)) {
			messages.push(...messageLines(entry.message));
		}
	}
	return { messages, bytes };
}

/** Whether a line without a line feed already holds one whole JSON value, and no writer will add to it. */
function parsesWhole(line: string): boolean {
	if (line.trim() === "") return false;
	try {
		JSON.parse(line);
	} catch {
		return false;
	}
	return true;
}

/** The bytes of a file from `start` to its end, as text. A read past the end answers an empty text. */
export const readSessionFrom: SessionRead = (path, start) => {
	const descriptor = openSync(path, "r");
	try {
		const length = Math.max(0, fstatSync(descriptor).size - start);
		if (length === 0) return "";
		const buffer = Buffer.alloc(length);
		return buffer.toString("utf8", 0, readSync(descriptor, buffer, 0, length, start));
	} finally {
		closeSync(descriptor);
	}
};

/** What one session file was last read as: the messages of its final lines and where the read stopped. */
interface SessionTail {
	/** The file the messages were read from. */
	path: string;
	/** The messages of the final lines the cache holds, oldest first, at most `kept` of them. */
	messages: SessionMessage[];
	/** How many messages the cache keeps: the most a caller has asked for of this file. */
	kept: number;
	/** When the file was last written, as the last read saw it. */
	mtimeMs: number;
	/** How many bytes of the file the cache holds, ending where a final line ends. */
	bytes: number;
	/** The file the bytes were read from, by its inode: a file that was written over carries a new one, whatever its length. */
	ino: number;
}

/**
 * The tails of the session files of one engine, each kept until its file changes. The files are
 * read as `read` reads them: the real one reads the bytes past `start` alone, and a test hands in
 * one that counts its calls. A session file is only ever appended to while it exists, which is
 * what lets a read stop where the last one did; a file that was written over is told by its
 * stamp or its inode, and is read whole again.
 */
export class SessionTails {
	private readonly tails = new Map<string, SessionTail>();
	private readonly read: SessionRead;

	constructor(read: SessionRead = readSessionFrom) {
		this.read = read;
	}

	/**
	 * Drops the tail of one key, as when the file it was read from is found gone: a file written
	 * back under the same name can carry the inode the delete freed, so the tail it held is the
	 * only thing left that still says the old file, and the next read starts whole without it.
	 */
	forget(key: string): void {
		this.tails.delete(key);
	}

	/**
	 * The last `lines` messages of the file, oldest first, and nothing when the file is not there.
	 * The cache of `key` is read again in full when the file was written over or when more messages
	 * are asked for than it keeps, and from its old end when the file grew; a stamp that did not
	 * change reads nothing at all.
	 */
	tail(key: string, path: string, lines: number): SessionMessage[] {
		const wanted = Math.max(1, Math.floor(lines) || 1);
		let mtimeMs: number;
		let size: number;
		let ino: number;
		try {
			const info = statSync(path);
			mtimeMs = info.mtimeMs;
			size = info.size;
			ino = info.ino;
		} catch {
			this.tails.delete(key);
			return [];
		}
		const held = this.tails.get(key);
		if (held !== undefined && held.path === path && held.ino === ino) {
			if (wanted <= held.kept && held.mtimeMs === mtimeMs && held.bytes === size) {
				// Not a byte of the file changed since the last read: nothing is read.
				return held.messages.slice(-wanted);
			}
			if (wanted <= held.kept && size > held.bytes) {
				// The file grew: the bytes past where the last read stopped join what the cache keeps.
				let piece: string;
				try {
					piece = this.read(path, held.bytes);
				} catch {
					this.tails.delete(key);
					return [];
				}
				const parsed = parseLines(piece);
				const messages = [...held.messages, ...parsed.messages];
				const kept = Math.max(wanted, held.kept);
				this.tails.set(key, {
					path,
					messages: messages.slice(-kept),
					kept,
					mtimeMs,
					bytes: held.bytes + parsed.bytes,
					ino,
				});
				return messages.slice(-wanted);
			}
		}
		// The file is new to the cache, was written over, or holds more messages than were ever kept: it is read whole.
		let piece: string;
		try {
			piece = this.read(path, 0);
		} catch {
			this.tails.delete(key);
			return [];
		}
		const parsed = parseLines(piece);
		this.tails.set(key, { path, messages: parsed.messages.slice(-wanted), kept: wanted, mtimeMs, bytes: parsed.bytes, ino });
		return parsed.messages.slice(-wanted);
	}
}
