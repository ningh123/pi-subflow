/**
 * The tests of the fork of a conversation (`subagent/fork.ts`): a host session fabricated in a
 * temporary agent directory is copied, filtered, cut back, and failed on, the way a delegation in
 * the fork context needs it.
 */

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { findHostSessionFile, forkSession, forkSessionId } from "../subagent/fork.ts";

/** A fixed moment the copies are written at, in ms since the epoch. */
const NOW = 1_700_000_000_000;

/** The working directory of the fabricated host session and of the tests. */
const HOST_CWD = "/tmp/subflow-host";

/** The working directory the child of a fork works in. */
const CHILD_CWD = "/tmp/subflow-child/worktree";

/** Writes one line of a session file. */
function line(entry: unknown): string {
	return `${JSON.stringify(entry)}\n`;
}

/** The header of a fabricated host session. */
function hostHeader(id = "host-1", cwd = HOST_CWD): Record<string, unknown> {
	return { type: "session", version: 3, id, timestamp: new Date(NOW).toISOString(), cwd };
}

/** A message entry of a session file, the way pi writes one. */
function message(id: string, parentId: string | null, role: "user" | "assistant", text: string): Record<string, unknown> {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(NOW + 1000).toISOString(),
		message: { role, content: [{ type: "text", text }], timestamp: NOW + 1000 },
	};
}

/** The custom entry a card of this extension is written as. */
function card(id: string, parentId: string | null, customType = "pi-subflow-card"): Record<string, unknown> {
	return { type: "custom", customType, data: { title: "a card" }, id, parentId, timestamp: new Date(NOW + 2000).toISOString() };
}

/** A big filler entry of `pad` bytes of text, so that a test can move the size of a session. */
function filler(id: string, parentId: string | null, pad: number): Record<string, unknown> {
	return message(id, parentId, "assistant", `x`.repeat(pad));
}

/** An assistant message that makes one tool call of `pad` bytes of arguments. */
function toolUse(id: string, parentId: string | null, callId: string, pad: number): Record<string, unknown> {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(NOW + 1000).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `x`.repeat(pad) } }],
			timestamp: NOW + 1000,
		},
	};
}

/** The tool result the child of a session reads for one tool call. */
function toolResult(id: string, parentId: string | null, callId: string, text = "ok"): Record<string, unknown> {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(NOW + 1000).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName: "bash",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: NOW + 1000,
		},
	};
}

/** The bytes one entry takes in a session file, its line feed included. */
function sizeOf(entry: Record<string, unknown>): number {
	return JSON.stringify(entry).length + 1;
}

/**
 * Reads a copy and fails when a tool call and its result are not both there or both gone: a
 * conversation a provider reads cannot hold one without the other.
 */
async function assertPaired(file: string): Promise<void> {
	const entries = await linesOf(file);
	const calls = new Set<string>();
	const results = new Set<string>();
	for (const entry of entries) {
		const message = entry.message;
		if (typeof message !== "object" || message === null) continue;
		const record = message as Record<string, unknown>;
		if (Array.isArray(record.content)) {
			for (const block of record.content as Array<Record<string, unknown>>) {
				if (block.type === "toolCall" && typeof block.id === "string") calls.add(block.id);
			}
		}
		if (record.role === "toolResult" && typeof record.toolCallId === "string") results.add(record.toolCallId);
	}
	assert.deepEqual(
		[...results].filter((id) => !calls.has(id)),
		[],
		"every toolResult of the copy answers a toolCall the copy keeps",
	);
	assert.deepEqual(
		[...calls].filter((id) => !results.has(id)),
		[],
		"every toolCall of the copy has its toolResult in the copy",
	);
}

/** The directory pi keeps the sessions of a working directory in, encoded the way pi encodes it. */
function projectDir(agentDir: string, cwd: string): string {
	return join(agentDir, "sessions", `--${cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`);
}

/** An agent directory with a fabricated host session in it, and the file the session was written to. */
async function hostSession(
	entries: readonly string[],
	id = "host-1",
	cwd = HOST_CWD,
	headerOver: Record<string, unknown> = {},
): Promise<{ agentDir: string; file: string }> {
	const agentDir = await mkdtemp(join(tmpdir(), "subflow-fork-"));
	const directory = projectDir(agentDir, cwd);
	await mkdir(directory, { recursive: true });
	const file = join(directory, `2026-11-26T10-00-00-000Z_${id}.jsonl`);
	await writeFile(file, [line({ ...hostHeader(id, cwd), ...headerOver }), ...entries].join(""), "utf8");
	return { agentDir, file };
}

/** The lines of a session file, read back as values. */
async function linesOf(file: string): Promise<Record<string, unknown>[]> {
	const text = await readFile(file, "utf8");
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The options of a fork of the fabricated host session into a fresh temporary directory. */
async function forkOf(
	agentDir: string,
	over: Partial<Parameters<typeof forkSession>[0]> = {},
): Promise<Parameters<typeof forkSession>[0]> {
	const targetDir = join(agentDir, "run", "sessions");
	return {
		hostSessionId: "host-1",
		hostCwd: HOST_CWD,
		agentDir,
		targetDir,
		sessionId: "n-writer-1a2b3c4d.fork",
		cwd: CHILD_CWD,
		maxBytes: 262144,
		now: () => NOW,
		...over,
	};
}

describe("forkSessionId", () => {
	it("derives a session id of its own from the key of the agent", () => {
		assert.equal(forkSessionId("n-writer-1a2b3c4d"), "n-writer-1a2b3c4d.fork");
		assert.equal(forkSessionId("a-12-34-1"), "a-12-34-1.fork");
	});

	it("stays a session id pi accepts: alphanumeric first and last, letters, digits, dots, underscores, hyphens", () => {
		const accepted = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
		for (const key of ["n-writer-1a2b3c4d", "a-1-2-3", "n-a...b-1", "reviewer"]) {
			assert.match(forkSessionId(key), accepted, key);
		}
	});
});

describe("findHostSessionFile", () => {
	it("finds the file of the host session under the sessions directory of its project", async () => {
		const { agentDir, file } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		assert.equal(await findHostSessionFile(agentDir, "host-1", HOST_CWD), file);
	});

	it("is undefined when the store holds no session of the id", async () => {
		const { agentDir } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		assert.equal(await findHostSessionFile(agentDir, "host-9", HOST_CWD), undefined);
	});

	it("is undefined when the store holds no directory of the working directory", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "subflow-fork-"));
		assert.equal(await findHostSessionFile(agentDir, "host-1", HOST_CWD), undefined);
	});

	it("takes the newest of the files that carry the id", async () => {
		const { agentDir, file } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		const older = join(projectDir(agentDir, HOST_CWD), "2026-11-25T10-00-00-000Z_host-1.jsonl");
		await writeFile(older, line(hostHeader()), "utf8");
		await utimes(older, new Date(NOW - 10_000), new Date(NOW - 10_000));
		assert.equal(await findHostSessionFile(agentDir, "host-1", HOST_CWD), file);
	});

	it("throws when a file of the session is there but holds no header", async () => {
		const { agentDir, file } = await hostSession([]);
		await writeFile(file, "not a session at all\n", "utf8");
		await assert.rejects(findHostSessionFile(agentDir, "host-1", HOST_CWD), /does not start with a session header/);
	});

	it("throws when the header names another working directory, since a child is read up against it", async () => {
		// The file sits where pi keeps the sessions of the working directory, but its header names another.
		const { agentDir, file } = await hostSession([], "host-1", HOST_CWD, { cwd: "/somewhere/else" });
		await assert.rejects(findHostSessionFile(agentDir, "host-1", HOST_CWD), (error: Error) => {
			assert.match(error.message, /names the directory/);
			assert.ok(error.message.includes(file), error.message);
			return true;
		});
	});

	it("throws when a file of the session names another session id than the one the fork asks for", async () => {
		// The name of the file carries the id, but the header of the file, which pi reads a lookup against, names another session.
		const { agentDir, file } = await hostSession([], "host-1", HOST_CWD, { id: "host-2" });
		await assert.rejects(findHostSessionFile(agentDir, "host-1", HOST_CWD), (error: Error) => {
			assert.match(error.message, /names the session/);
			assert.ok(error.message.includes(JSON.stringify("host-2")), error.message);
			assert.ok(error.message.includes(JSON.stringify("host-1")), error.message);
			assert.ok(error.message.includes(file), error.message);
			return true;
		});
	});

	it("throws when the header of the session names no working directory at all", async () => {
		const numbered = await hostSession([], "host-1", HOST_CWD, { cwd: 42 });
		await assert.rejects(findHostSessionFile(numbered.agentDir, "host-1", HOST_CWD), /names the directory/);
		const empty = await hostSession([], "host-1", HOST_CWD, { cwd: "" });
		await assert.rejects(findHostSessionFile(empty.agentDir, "host-1", HOST_CWD), /names the directory/);
	});

	it("reads the header of a file that ends without a line feed", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "subflow-fork-"));
		const directory = projectDir(agentDir, HOST_CWD);
		await mkdir(directory, { recursive: true });
		const file = join(directory, "2026-11-26T10-00-00-000Z_host-1.jsonl");
		await writeFile(file, JSON.stringify(hostHeader()), "utf8");
		assert.equal(await findHostSessionFile(agentDir, "host-1", HOST_CWD), file);
	});

	it("gives up on an empty file: no header is read from it", async () => {
		const { agentDir, file } = await hostSession([]);
		await writeFile(file, "", "utf8");
		await assert.rejects(findHostSessionFile(agentDir, "host-1", HOST_CWD), /does not start with a session header/);
	});

	it("gives up on a header line longer than pi reads of the start of a session", async () => {
		const { agentDir, file } = await hostSession([]);
		const long = JSON.stringify({ ...hostHeader(), pad: "x".repeat(1024 * 1024 + 1) });
		await writeFile(file, `${long}\n${line(message("e1", null, "user", "Plan the work."))}`, "utf8");
		await assert.rejects(findHostSessionFile(agentDir, "host-1", HOST_CWD), /does not start with a session header/);
	});

	it("gives up on a file that holds more than pi reads before its first line feed", async () => {
		const { agentDir, file } = await hostSession([]);
		const long = JSON.stringify({ ...hostHeader(), pad: "x".repeat(1024 * 1024 + 1) });
		await writeFile(file, long, "utf8");
		await assert.rejects(findHostSessionFile(agentDir, "host-1", HOST_CWD), /does not start with a session header/);
	});

	it("treats a file of the session it cannot open as one that holds no header", async () => {
		const { agentDir, file } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		await chmod(file, 0o000);
		try {
			await assert.rejects(findHostSessionFile(agentDir, "host-1", HOST_CWD), /does not start with a session header/);
		} finally {
			await chmod(file, 0o644);
		}
	});

	it("reads past a file of the session that is a broken link: no session is there", async () => {
		const { agentDir, file } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		await rm(file);
		await symlink(join(agentDir, "no-such-target.jsonl"), file);
		assert.equal(await findHostSessionFile(agentDir, "host-1", HOST_CWD), undefined);
	});
});

describe("forkSession", () => {
	it("writes a copy that is a session of its own: a new id, the working directory of the child, the host named as its parent", async () => {
		const { agentDir, file } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		const options = await forkOf(agentDir);
		const forked = await forkSession(options);
		assert.equal(forked.sessionId, options.sessionId);
		assert.match(forked.sessionFile, new RegExp(`_${options.sessionId}\\.jsonl$`));
		assert.notEqual(forked.sessionFile, file);
		const [header] = await linesOf(forked.sessionFile);
		assert.equal(header.type, "session");
		assert.equal(header.id, options.sessionId);
		assert.equal(header.cwd, CHILD_CWD);
		assert.equal(header.parentSession, file);
		// The host file is never opened for writing.
		const host = await linesOf(file);
		assert.equal((host[0] as Record<string, unknown>).id, "host-1");
		assert.equal((host[0] as Record<string, unknown>).cwd, HOST_CWD);
	});

	it("carries the host conversation, but leaves out every entry of this extension", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(card("e2", "e1")),
			line(message("e3", "e2", "assistant", "Here is the plan.")),
			line(card("e4", "e3", "pi-subflow-notify")),
			line({ type: "pi-subflow-state", id: "e5", parentId: "e4", timestamp: new Date(NOW).toISOString(), state: {} }),
			line(message("e6", "e5", "user", "Now do the task.")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const entries = await linesOf(forked.sessionFile);
		const types = entries.map((entry) => (typeof entry.customType === "string" ? entry.customType : entry.type));
		assert.deepEqual(types, ["session", "message", "message", "message"]);
		// The cards of the extension are gone; the conversation around them stays, in its order, as the host stands.
		const roles = entries
			.filter((entry) => entry.type === "message")
			.map((entry) => (entry.message as Record<string, unknown>).role);
		assert.deepEqual(roles, ["user", "assistant", "user"]);
		assert.equal(forked.dropped, 3);
	});

	it("is a pure context inherit: the copy adds no message of its own, for the task travels in the prompt", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(message("e3", "e1", "assistant", "Here is the plan.")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const entries = await linesOf(forked.sessionFile);
		const roles = entries
			.filter((entry) => entry.type === "message")
			.map((entry) => (entry.message as Record<string, unknown>).role);
		assert.deepEqual(roles, ["user", "assistant"], "the copy is the host conversation, nothing more");
		const last = entries[entries.length - 1] as Record<string, unknown>;
		assert.equal(last.id, "e3", "the copy ends where the host does, not with a task of its own");
	});

	it("reads as one conversation: every entry follows the one before it", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(card("e2", "e1")),
			line(message("e3", "e2", "assistant", "Here is the plan.")),
			line(message("e4", "e3", "user", "Now do the task.")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const entries = await linesOf(forked.sessionFile);
		for (const [index, entry] of entries.entries()) {
			if (index === 0) continue;
			// The header carries no id of the chain, so the first entry follows nothing.
			const previous = index === 1 ? null : entries[index - 1]?.id;
			assert.equal(entry.parentId, previous, `entry ${index}`);
		}
	});

	it("cuts the copy back oldest first to maxBytes, and always keeps the first user message", async () => {
		const entriesOfHost = [
			message("e1", null, "user", "Plan the work."),
			filler("e2", "e1", 1000),
			filler("e3", "e2", 1000),
			message("e4", "e3", "user", "y".repeat(1000)),
			filler("e5", "e4", 1000),
			filler("e6", "e5", 1000),
		];
		const { agentDir, file } = await hostSession(entriesOfHost.map((entry) => line(entry)));
		// The cap holds exactly what the copy must keep: the header, the first user message, and the
		// newest two entries. The big message and the fillers before them do not fit under it.
		const options = await forkOf(agentDir, { maxBytes: 262144 });
		// The header of the copy names the child, its directory, and the host file it was forked from.
		const copiedHeader = { ...hostHeader(), id: options.sessionId, cwd: options.cwd, parentSession: file };
		const header = JSON.stringify(copiedHeader).length + 1;
		const cap = header + sizeOf({ ...entriesOfHost[0] }) + sizeOf(entriesOfHost[4]) + sizeOf(entriesOfHost[5]);
		options.maxBytes = cap;
		const forked = await forkSession(options);
		const copied = await linesOf(forked.sessionFile);
		assert.deepEqual(
			copied.map((entry) => entry.id),
			[options.sessionId, "e1", "e5", "e6"],
			"the newest entries and the first user message stay, the oldest go",
		);
		// The cap counts the header too.
		const size = Buffer.byteLength(await readFile(forked.sessionFile, "utf8"));
		assert.ok(size <= cap, `the copy takes ${size} bytes, the most were ${cap}`);
	});

	it("keeps a copy that fits whole", async () => {
		const { agentDir } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		const forked = await forkSession(await forkOf(agentDir, { maxBytes: 262144 }));
		assert.equal(forked.entries, 2); // header, message
		assert.equal(forked.dropped, 0);
	});

	it("creates the directory the copy goes to", async () => {
		const { agentDir } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		const targetDir = join(agentDir, "run", "deep", "sessions");
		const forked = await forkSession(await forkOf(agentDir, { targetDir }));
		assert.ok((await readdir(targetDir)).some((name) => name.endsWith("_n-writer-1a2b3c4d.fork.jsonl")));
		assert.equal(forked.sessionFile, join(targetDir, `2023-11-14T22-13-20-000Z_n-writer-1a2b3c4d.fork.jsonl`));
	});

	it("refuses a session id that pi would not take", async () => {
		const { agentDir } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		for (const id of ["-lead", "trail-", "n-wri ter", ""]) {
			await assert.rejects(forkSession(await forkOf(agentDir, { sessionId: id })), /session id of a fork/, id);
		}
	});

	it("fails when the host session file is missing: a fork never falls back to a fresh session", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "subflow-fork-"));
		await assert.rejects(forkSession(await forkOf(agentDir)), /cannot be forked/);
	});

	it("fails when the host session file holds no header", async () => {
		const { agentDir, file } = await hostSession([]);
		await writeFile(file, "\n", "utf8");
		await assert.rejects(forkSession(await forkOf(agentDir)), /does not start with a session header/);
	});

	it("never writes over a session file that is at the target already", async () => {
		const { agentDir } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		const options = await forkOf(agentDir);
		await forkSession(options);
		const again = await forkSession(options).catch((error: Error) => error);
		assert.ok(again instanceof Error, "the second fork of the same id should have been refused");
	});

	it("never keeps a toolResult whose toolCall was cut: a pair over the cap is dropped whole", async () => {
		// The call of the pair alone is past the cap, so cutting entry by entry would take it and
		// leave its result behind: a copy the provider of the child refuses at its first call.
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(message("e2", "e1", "user", "Then go on.")),
			line(toolUse("e3", "e2", "call_1", 4000)),
			line(toolResult("e4", "e3", "call_1")),
			line(filler("f0", "e4", 200)),
			line(filler("f1", "f0", 200)),
		]);
		const forked = await forkSession(await forkOf(agentDir, { maxBytes: 4096 }));
		await assertPaired(forked.sessionFile);
		const ids = (await linesOf(forked.sessionFile)).map((entry) => entry.id);
		assert.ok(!ids.includes("e3"), `the toolCall over the cap is gone; kept: ${ids.join(", ")}`);
		assert.ok(!ids.includes("e4"), "its toolResult is gone with it, never orphaned");
		assert.ok(ids.includes("e1"), "the first user message stays");
	});

	it("cuts whole pairs among others: the pair over the cap goes, the pairs under it stay", async () => {
		const big = toolUse("e4", "e3", "call_b", 3000);
		const entriesOfHost = [
			message("e1", null, "user", "Plan the work."),
			toolUse("e2", "e1", "call_a", 50),
			toolResult("e3", "e2", "call_a"),
			big,
			toolResult("e5", "e4", "call_b"),
			toolUse("e6", "e5", "call_c", 50),
			toolResult("e7", "e6", "call_c"),
		];
		const { agentDir, file } = await hostSession(entriesOfHost.map((entry) => line(entry)));
		// The cap holds what the copy always keeps (the header and the first user message) and every
		// pair but the big one: its call alone would fit the cap, its pair as a whole does not, so
		// the whole pair has to go.
		const options = await forkOf(agentDir);
		const copiedHeader = { ...hostHeader(), id: options.sessionId, cwd: options.cwd, parentSession: file };
		const cap =
			JSON.stringify(copiedHeader).length +
			1 +
			sizeOf(entriesOfHost[0]) +
			sizeOf(entriesOfHost[1]) +
			sizeOf(entriesOfHost[2]) +
			sizeOf(entriesOfHost[5]) +
			sizeOf(entriesOfHost[6]);
		const forked = await forkSession(await forkOf(agentDir, { maxBytes: cap }));
		await assertPaired(forked.sessionFile);
		const ids = (await linesOf(forked.sessionFile)).map((entry) => entry.id);
		for (const kept of ["e1", "e2", "e3", "e6", "e7"]) {
			assert.ok(ids.includes(kept), `the pair of ${kept} fits the cap and stays; kept: ${ids.join(", ")}`);
		}
		for (const cut of ["e4", "e5"]) {
			assert.ok(!ids.includes(cut), `the big pair is cut whole, its result ${cut} never orphaned; kept: ${ids.join(", ")}`);
		}
		assert.ok(Buffer.byteLength(await readFile(forked.sessionFile, "utf8")) <= cap, "the copy stays within the cap");
	});

	it("keeps a pair whole whatever the order of its entries in the file: the result before the call", async () => {
		// The result stands before its call in the file, which the tree of the host never says is impossible.
		const whole = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(toolResult("e2", "e1", "call_z")),
			line(toolUse("e3", "e2", "call_z", 200)),
		]);
		const kept = await forkSession(await forkOf(whole.agentDir, { maxBytes: 16 * 1024 }));
		await assertPaired(kept.sessionFile);
		const keptIds = (await linesOf(kept.sessionFile)).map((entry) => entry.id);
		assert.ok(keptIds.includes("e2") && keptIds.includes("e3"), `a pair that fits is kept whole: ${keptIds.join(", ")}`);

		// A cap that leaves the result of the pair room and its call none: the pair as a whole does
		// not fit it, and cutting it apart would keep the result, which arrives first in the file,
		// behind without its call.
		const straddling = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(toolResult("e2", "e1", "call_z")),
			line(toolUse("e3", "e2", "call_z", 2000)),
		]);
		const result = toolResult("e2", "e1", "call_z");
		const cap = JSON.stringify(hostHeader()).length + 1 + 3 * sizeOf(result);
		const cut = await forkSession(await forkOf(straddling.agentDir, { maxBytes: cap }));
		await assertPaired(cut.sessionFile);
		const cutIds = (await linesOf(cut.sessionFile)).map((entry) => entry.id);
		assert.ok(!cutIds.includes("e2") && !cutIds.includes("e3"), `the pair over the cap is cut whole: ${cutIds.join(", ")}`);
		assert.ok(cutIds.includes("e1"), `the first user message stays: ${cutIds.join(", ")}`);
	});

	it("closes a tool call the host left open with a result of its own, so the copy never ends on one", async () => {
		// The host ended its conversation on a call the delegation it started has not answered yet,
		// which is where a child in the fork context starts from.
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(toolUse("e2", "e1", "call_delegate", 10)),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		await assertPaired(forked.sessionFile);
		const entries = await linesOf(forked.sessionFile);
		const last = entries[entries.length - 1] as Record<string, unknown>;
		assert.ok(String(last.id).startsWith("fork-"), `the closing result carries an id of the fork: ${String(last.id)}`);
		const closing = last.message as Record<string, unknown>;
		assert.equal(closing.role, "toolResult");
		assert.equal(closing.toolCallId, "call_delegate", "the result answers the call the copy ends on");
		assert.equal(closing.isError, false, "the closing result is not an error: the call is not lost, it is handed off");
		const content = closing.content as Array<{ type: string; text: string }>;
		assert.deepEqual(
			content.map((block) => block.type),
			["text"],
		);
		assert.match(content[0]?.text ?? "", /handed off/i, "the text says the delegation went to a subagent");
	});

	it("appends no result of its own when every call the copy keeps is answered already", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(toolUse("e2", "e1", "call_done", 10)),
			line(toolResult("e3", "e2", "call_done")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const ids = (await linesOf(forked.sessionFile)).map((entry) => entry.id);
		assert.deepEqual(
			ids.filter((id) => String(id).startsWith("fork-")),
			[],
			"the copy carries nothing of the fork but its header",
		);
	});

	it("closes a call id once, whatever the number of assistants that made it", async () => {
		// Two assistants of the host made the same call id, and one result answers it: the call is answered, and neither assistant is closed again.
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(toolUse("e2", "e1", "call_twice", 10)),
			line(toolUse("e3", "e2", "call_twice", 10)),
			line(toolResult("e4", "e3", "call_twice")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const ids = (await linesOf(forked.sessionFile)).map((entry) => entry.id);
		assert.deepEqual(
			ids.filter((id) => String(id).startsWith("fork-")),
			[],
			"a call the copy answers is closed no further time",
		);
		assert.deepEqual(ids, ["n-writer-1a2b3c4d.fork", "e1", "e2", "e3", "e4"]);
	});

	it("closes only the call no result answers, and reads the name of the tool off the call it closes", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line({
				type: "message",
				id: "e2",
				parentId: "e1",
				timestamp: new Date(NOW + 1000).toISOString(),
				message: {
					role: "assistant",
					timestamp: NOW + 1000,
					content: [
						{ type: "toolCall", id: "call_done", name: "bash", arguments: {} },
						"junk",
						{ type: "toolCall", id: "call_open" },
					],
				},
			}),
			line(toolResult("e3", "e2", "call_done")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		await assertPaired(forked.sessionFile);
		const entries = await linesOf(forked.sessionFile);
		const closings = entries.filter((entry) => String(entry.id).startsWith("fork-"));
		assert.equal(closings.length, 1, "only the call no result answers is closed");
		const closing = closings[0]?.message as Record<string, unknown>;
		assert.equal(closing.toolCallId, "call_open");
		assert.equal(closing.toolName, "", "a call that names no tool closes with a result that names none either");
	});

	it("gives the closing result an id no entry of the host has", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(filler("fork-1", "e1", 10)),
			line(toolUse("e2", "fork-1", "call_open", 10)),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const entries = await linesOf(forked.sessionFile);
		const last = entries[entries.length - 1] as Record<string, unknown>;
		assert.equal(last.id, "fork-2", `the closing id skips the one the host has: ${String(last.id)}`);
	});

	it("leaves a toolResult whose toolCall is nowhere in the file as the host stands", async () => {
		// The call was never made in this conversation, so no result of the fork can answer it: the result stays, on its own.
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line(toolResult("e2", "e1", "call_lost")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const ids = (await linesOf(forked.sessionFile)).map((entry) => entry.id);
		assert.deepEqual(
			ids,
			["n-writer-1a2b3c4d.fork", "e1", "e2"],
			"an orphan result is no conversation the fork owes a closing for",
		);
	});

	it("chains past an entry whose id is no string: the entry after it follows nothing", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			line({ ...message("e2", "e1", "assistant", "Halfway."), id: 42 }),
			line(message("e3", "e2", "user", "Go on.")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const entries = await linesOf(forked.sessionFile);
		const third = entries[3] as Record<string, unknown>;
		assert.equal(third.id, "e3");
		assert.equal(third.parentId, null, "an id of no string chains nothing");
	});

	it("reads past lines that hold no entry, the way pi reads a session past broken lines", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "user", "Plan the work.")),
			"not json at all\n",
			`${JSON.stringify([1, 2, 3])}\n`,
			`${JSON.stringify(null)}\n`,
			`${JSON.stringify(42)}\n`,
			`${JSON.stringify("a string")}\n`,
			line({ type: "message", id: "e2", parentId: "e1", timestamp: new Date(NOW).toISOString(), message: null }),
			line({ type: "message", id: "e3", parentId: "e2", timestamp: new Date(NOW).toISOString(), message: { role: "assistant" } }),
			line({
				type: "message",
				id: "e4",
				parentId: "e3",
				timestamp: new Date(NOW).toISOString(),
				message: { role: "assistant", content: ["junk", 42, null, { type: "toolCall", id: 7, name: "bash" }] },
			}),
			line({ type: 42, id: "e5", parentId: "e4", timestamp: new Date(NOW).toISOString() }),
			line(card("e6", "e5", "another-card")),
			line({ type: "custom", id: "e7", parentId: "e6", timestamp: new Date(NOW).toISOString(), data: {} }),
			line(message("e8", "e7", "assistant", "Done.")),
		]);
		const forked = await forkSession(await forkOf(agentDir));
		const entries = await linesOf(forked.sessionFile);
		assert.deepEqual(
			entries.map((entry) => entry.id),
			["n-writer-1a2b3c4d.fork", "e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8"],
			"the lines that hold no entry are gone, the entries around them stay in the order of the file",
		);
		assert.equal(forked.dropped, 0, "no entry that could be read was left out: none of them is traffic of this extension");
	});

	it("keeps only the header when nothing fits the cap and no first user message holds it open", async () => {
		const { agentDir } = await hostSession([
			line(message("e1", null, "assistant", "No user ever spoke.")),
			line(filler("e2", "e1", 500)),
		]);
		const forked = await forkSession(await forkOf(agentDir, { maxBytes: 100 }));
		const entries = await linesOf(forked.sessionFile);
		assert.equal(entries.length, 1, "the copy is the header alone");
		assert.equal(forked.entries, 1);
		assert.equal(forked.dropped, 2);
	});

	it("keeps the first user message whatever it costs, and nothing that fits after it", async () => {
		const big = message("e1", null, "user", "z".repeat(4000));
		const entriesOfHost = [big, filler("e2", "e1", 5000), filler("e3", "e2", 5000)];
		const { agentDir, file } = await hostSession(entriesOfHost.map((entry) => line(entry)));
		const options = await forkOf(agentDir);
		const copiedHeader = { ...hostHeader(), id: options.sessionId, cwd: options.cwd, parentSession: file };
		// The cap is one byte short of the first user message alone: the message stays whatever it
		// costs, and the entries after it, each bigger than what is left of the cap, go.
		const cap = JSON.stringify(copiedHeader).length + sizeOf(big);
		const forked = await forkSession({ ...options, maxBytes: cap });
		const ids = (await linesOf(forked.sessionFile)).map((entry) => entry.id);
		assert.deepEqual(ids, [options.sessionId, "e1"], "the first user message stays past the cap, the rest goes");
		assert.equal(
			Buffer.byteLength(await readFile(forked.sessionFile, "utf8")),
			cap + 1,
			"the copy holds the header and the first user message, and is one byte past the cap for them",
		);
	});

	it("resolves the agent directory pi resolves when none is given, and still fails a host that is missing", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "subflow-fork-"));
		await assert.rejects(
			forkSession(await forkOf(agentDir, { agentDir: undefined, hostSessionId: "no-such-host-4f2a9b7" })),
			/cannot be forked/,
			"the store of pi holds no session of that id, wherever the store is",
		);
	});

	it("stamps the copy with the time of the clock when none is given", async () => {
		const { agentDir } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		const forked = await forkSession(await forkOf(agentDir, { now: undefined }));
		assert.match(forked.sessionFile, /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_n-writer-1a2b3c4d\.fork\.jsonl$/);
		const [header] = await linesOf(forked.sessionFile);
		assert.equal(typeof header.timestamp, "string");
	});

	it("fails when the temporary file of the copy is in the way, and leaves no litter", async () => {
		const { agentDir } = await hostSession([line(message("e1", null, "user", "Plan the work."))]);
		const options = await forkOf(agentDir);
		const sessionFile = join(options.targetDir, "2023-11-14T22-13-20-000Z_n-writer-1a2b3c4d.fork.jsonl");
		await mkdir(options.targetDir, { recursive: true });
		await writeFile(`${sessionFile}.${process.pid}.fork.tmp`, "in the way", "utf8");
		await assert.rejects(forkSession(options), /EEXIST/);
		const litter = (await readdir(options.targetDir)).filter((name) => name.includes("fork.tmp"));
		assert.deepEqual(litter, [], "the failed copy cleans its temporary file up");
	});

	it("fails when the header of the host names the session and the directory but is no session header", async () => {
		// The lookup of the host file reads the id and the directory off the header, and the copy reads the header as a session: both have to hold.
		const { agentDir } = await hostSession([line(message("e1", null, "user", "Plan the work."))], "host-1", HOST_CWD, {
			type: "message",
		});
		await assert.rejects(forkSession(await forkOf(agentDir)), /does not start with a session header/);
	});
});
