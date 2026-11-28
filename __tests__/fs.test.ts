import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	appendFile,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { copyDir, ensureDir, isPidAlive, pathExists, readJson, readText, removeDir, writeFileAtomic } from "../store/fs.ts";
import { readSessionFrom, SessionTails } from "../store/sessions.ts";

/** Creating a link needs a privilege on Windows that a test run does not have. */
const skipOnWindows = process.platform === "win32";

let root = "";

before(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-subflow-"));
});

after(async () => {
	await rm(root, { recursive: true, force: true });
});

/** Writes a file under the temporary root, with the directories above it, and returns its path. */
async function put(relativePath: string, text: string): Promise<string> {
	const path = join(root, relativePath);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
	return path;
}

describe("ensureDir", () => {
	it("creates a directory with every directory above it", async () => {
		const dir = join(root, "ensure", "deep", "nested");
		await ensureDir(dir);
		assert.ok((await stat(dir)).isDirectory());
	});

	it("accepts a directory that exists already", async () => {
		const dir = join(root, "ensure-twice");
		await ensureDir(dir);
		await ensureDir(dir);
		assert.ok((await stat(dir)).isDirectory());
	});

	it("refuses to make a directory where a file stands", async () => {
		const file = await put("ensure-file/file.txt", "text");
		await assert.rejects(ensureDir(file));
		await assert.rejects(ensureDir(join(file, "below")));
	});
});

describe("pathExists", () => {
	it("is true for a file and for a directory", async () => {
		const file = await put("exists/file.txt", "text");
		assert.equal(await pathExists(file), true);
		assert.equal(await pathExists(dirname(file)), true);
	});

	it("is false for a path that is not there", async () => {
		assert.equal(await pathExists(join(root, "exists", "missing.txt")), false);
		assert.equal(await pathExists(join(root, "no-such-directory")), false);
	});

	it("is false for a path below a file", async () => {
		const file = await put("exists-below/file.txt", "text");
		assert.equal(await pathExists(join(file, "run.json")), false);
	});

	it("is false for a link whose target is not there", { skip: skipOnWindows }, async () => {
		const link = join(root, "exists-link", "broken.txt");
		await ensureDir(dirname(link));
		await symlink(join(root, "exists-link", "nowhere.txt"), link);
		assert.equal(await pathExists(link), false);
	});

	it("throws an error that does not say the path is missing", async () => {
		await assert.rejects(pathExists("a\0b"), TypeError);
	});
});

describe("readText", () => {
	it("reads a file as UTF-8 text", async () => {
		const text = "héllo — 审查通过\n";
		assert.equal(await readText(await put("read-text/file.txt", text)), text);
	});

	it("is undefined for a file that is not there", async () => {
		assert.equal(await readText(join(root, "read-text", "missing.txt")), undefined);
	});

	it("is undefined for a path below a file", async () => {
		const file = await put("read-text-below/file.txt", "text");
		assert.equal(await readText(join(file, "run.json")), undefined);
	});

	it("throws for a directory", async () => {
		const directory = dirname(await put("read-text-dir/file.txt", "text"));
		await assert.rejects(readText(directory), { code: "EISDIR" });
	});
});

describe("readJson", () => {
	it("parses the JSON of a file", async () => {
		const path = await put("read-json/run.json", '{"id":"wf-0123456789ab","steps":[1,2]}');
		assert.deepEqual(await readJson(path), { id: "wf-0123456789ab", steps: [1, 2] });
	});

	it("is undefined for a file that is not there", async () => {
		assert.equal(await readJson(join(root, "read-json", "missing.json")), undefined);
	});

	it("keeps null and false apart from a missing file", async () => {
		assert.equal(await readJson(await put("read-json-null/null.json", "null")), null);
		assert.equal(await readJson(await put("read-json-false/false.json", "false")), false);
	});

	it("throws and names the file when the text is not JSON", async () => {
		const path = await put("read-json-broken/run.json", "{not json");
		await assert.rejects(readJson(path), (error: Error) => {
			assert.match(error.message, /run\.json/);
			assert.match(error.message, /JSON/);
			return true;
		});
		const empty = await put("read-json-empty/run.json", "");
		await assert.rejects(readJson(empty), /run\.json/);
	});

	it("throws for a directory instead of reading it as absent", async () => {
		const directory = dirname(await put("read-json-dir/run.json", "{}"));
		await assert.rejects(readJson(directory), { code: "EISDIR" });
	});
});

describe("writeFileAtomic", () => {
	it("writes a file that is not there yet", async () => {
		const path = join(root, "atomic-new", "run.json");
		await ensureDir(dirname(path));
		await writeFileAtomic(path, "first");
		assert.equal(await readFile(path, "utf8"), "first");
	});

	it("replaces a file with a whole new content, longer or shorter", async () => {
		const path = join(root, "atomic-replace", "run.json");
		await ensureDir(dirname(path));
		await writeFileAtomic(path, "a long content that the next write cuts short");
		await writeFileAtomic(path, "short");
		assert.equal(await readFile(path, "utf8"), "short");
		await writeFileAtomic(path, "and long again, with more text than before");
		assert.equal(await readFile(path, "utf8"), "and long again, with more text than before");
	});

	it("accepts bytes", async () => {
		const path = join(root, "atomic-bytes", "compiled.json");
		await ensureDir(dirname(path));
		await writeFileAtomic(path, new Uint8Array([0, 1, 2, 255]));
		assert.deepEqual([...(await readFile(path))], [0, 1, 2, 255]);
	});

	it("leaves no temporary file behind", async () => {
		const dir = join(root, "atomic-clean");
		await ensureDir(dir);
		for (let count = 0; count < 5; count++) {
			await writeFileAtomic(join(dir, "run.json"), `write ${count}`);
		}
		assert.deepEqual(await readdir(dir), ["run.json"]);
	});

	it("puts the new content in a new file that takes the name, so the old file is never written over", async () => {
		const path = join(root, "atomic-new-file", "run.json");
		await ensureDir(dirname(path));
		await writeFileAtomic(path, "first");
		const before = await stat(path);
		await writeFileAtomic(path, "second");
		const after = await stat(path);
		assert.equal(await readFile(path, "utf8"), "second");
		assert.notEqual(after.ino, before.ino);
	});

	it("leaves a reader that opened the old file with the old content until it closes it", async () => {
		const path = join(root, "atomic-open-reader", "run.json");
		await ensureDir(dirname(path));
		await writeFileAtomic(path, "old content");
		const reader = await open(path, "r");
		try {
			await writeFileAtomic(path, "new content");
			assert.equal(await readFile(path, "utf8"), "new content");
			assert.equal(await reader.readFile("utf8"), "old content");
		} finally {
			await reader.close();
		}
	});

	it("keeps the file whole through many replacements and leaves nothing behind", async () => {
		const dir = join(root, "atomic-concurrent");
		await ensureDir(dir);
		const target = join(dir, "run.json");
		// Every content is as long as the next and starts with its own number, so that a part of
		// one content can never equal the whole of another.
		const contents = Array.from({ length: 24 }, (_, index) => `${String(index).padStart(3, "0")}:`.repeat(250));
		await writeFileAtomic(target, "start");
		const seen: string[] = [];
		for (const text of contents) {
			const writing = writeFileAtomic(target, text);
			for (let count = 0; count < 10; count++) {
				seen.push(await readFile(target, "utf8"));
			}
			await writing;
		}
		// Writers that replace the file at the same time need a temporary file each.
		await Promise.all(contents.map((text) => writeFileAtomic(target, text)));
		for (const text of seen) {
			assert.ok(text === "start" || contents.includes(text), `a partial read of ${text.length} characters`);
		}
		assert.ok(contents.includes(await readFile(target, "utf8")));
		assert.deepEqual(await readdir(dir), ["run.json"]);
	});

	it("does not create the directory of the file", async () => {
		const dir = join(root, "atomic-no-directory");
		await assert.rejects(writeFileAtomic(join(dir, "run.json"), "text"), { code: "ENOENT" });
		assert.equal(await pathExists(dir), false);
	});

	it("leaves what stands at the path, and no temporary file, when the file cannot be replaced", async () => {
		const parent = join(root, "atomic-blocked");
		const directory = join(parent, "run.json");
		await put("atomic-blocked/run.json/keep.txt", "keep");
		await assert.rejects(writeFileAtomic(directory, "text"));
		assert.equal(await readFile(join(directory, "keep.txt"), "utf8"), "keep");
		assert.deepEqual(await readdir(parent), ["run.json"]);
	});
});

describe("removeDir", () => {
	it("removes a directory with everything in it", async () => {
		await put("remove/deep/nested/file.txt", "text");
		const dir = join(root, "remove");
		await removeDir(dir);
		assert.equal(await pathExists(dir), false);
	});

	it("ignores a directory that is not there", async () => {
		await removeDir(join(root, "remove-missing", "nested"));
	});

	it("removes a link without following it to what it points at", { skip: skipOnWindows }, async () => {
		const kept = await put("remove-kept/file.txt", "keep");
		const dir = join(root, "remove-link");
		await ensureDir(dir);
		await symlink(dirname(kept), join(dir, "link"));
		await removeDir(dir);
		assert.equal(await pathExists(dir), false);
		assert.equal(await readFile(kept, "utf8"), "keep");
	});
});

describe("isPidAlive", () => {
	it("is true for this process", () => {
		assert.equal(isPidAlive(process.pid), true);
	});

	it("is false for a process that has exited", async () => {
		const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
		const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
		await exited;
		assert.ok(child.pid !== undefined);
		assert.equal(isPidAlive(child.pid), false);
	});

	it("is false for an id no process has", () => {
		assert.equal(isPidAlive(2 ** 31 - 1), false);
	});

	it("is true for a process that this user may not signal", { skip: skipOnWindows }, () => {
		assert.equal(isPidAlive(1), true);
	});

	it("is false for a number that cannot be the id of a process", () => {
		for (const pid of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
			assert.equal(isPidAlive(pid), false, String(pid));
		}
	});
});

describe("copyDir", () => {
	it("copies a directory, with everything in it, into a destination that is not there", async () => {
		const source = join(root, "copy-source");
		await put("copy-source/a.txt", "a");
		await put("copy-source/nested/b.txt", "b");
		await put("copy-source/nested/deep/c.txt", "c");
		const destination = join(root, "copy-destination");
		await copyDir(source, destination);
		assert.equal(await readFile(join(destination, "a.txt"), "utf8"), "a");
		assert.equal(await readFile(join(destination, "nested", "b.txt"), "utf8"), "b");
		assert.equal(await readFile(join(destination, "nested", "deep", "c.txt"), "utf8"), "c");
	});

	it("leaves the source in place", async () => {
		const source = join(root, "copy-source-kept");
		await put("copy-source-kept/a.txt", "a");
		await copyDir(source, join(root, "copy-destination-kept"));
		assert.equal(await readFile(join(source, "a.txt"), "utf8"), "a");
	});

	it("copies an empty directory", async () => {
		const source = join(root, "copy-empty-source");
		await ensureDir(source);
		const destination = join(root, "copy-empty-destination");
		await copyDir(source, destination);
		assert.ok((await stat(destination)).isDirectory());
		assert.deepEqual(await readdir(destination), []);
	});

	it("lets a file of the source replace a file of the same name and keeps what only the destination has", async () => {
		const source = join(root, "copy-merge-source");
		await put("copy-merge-source/a.txt", "new");
		const destination = join(root, "copy-merge-destination");
		await put("copy-merge-destination/a.txt", "old");
		await put("copy-merge-destination/only.txt", "kept");
		await copyDir(source, destination);
		assert.equal(await readFile(join(destination, "a.txt"), "utf8"), "new");
		assert.equal(await readFile(join(destination, "only.txt"), "utf8"), "kept");
	});

	it("copies a link as a link and does not follow it", { skip: skipOnWindows }, async () => {
		await put("copy-outside.txt", "outside");
		const source = join(root, "copy-link-source");
		await ensureDir(source);
		await symlink(join(root, "copy-outside.txt"), join(source, "link.txt"));
		const destination = join(root, "copy-link-destination");
		await copyDir(source, destination);
		assert.ok((await lstat(join(destination, "link.txt"))).isSymbolicLink());
		assert.equal(await readFile(join(destination, "link.txt"), "utf8"), "outside");
		assert.deepEqual(await readdir(destination), ["link.txt"]);
		// Copying again over the link that is already there has to work as well.
		await copyDir(source, destination);
		assert.ok((await lstat(join(destination, "link.txt"))).isSymbolicLink());
		assert.deepEqual(await readdir(destination), ["link.txt"]);
	});

	it("copies the content of the directory a link points at when the source is a link", { skip: skipOnWindows }, async () => {
		const source = join(root, "copy-root-source");
		await put("copy-root-source/a.txt", "a");
		const link = join(root, "copy-root-link");
		await symlink(source, link);
		const destination = join(root, "copy-root-destination");
		await copyDir(link, destination);
		assert.ok((await lstat(destination)).isDirectory());
		assert.equal(await readFile(join(destination, "a.txt"), "utf8"), "a");
	});

	it("throws when the source is not there", async () => {
		await assert.rejects(copyDir(join(root, "copy-missing"), join(root, "copy-from-missing")), { code: "ENOENT" });
		assert.equal(await pathExists(join(root, "copy-from-missing")), false);
	});
});

/** One entry of a session file of pi, as the reader draws it: a message with one text. */
const sessionEntry = (role: string, text: string): string =>
	`${JSON.stringify({ type: "message", message: { role, content: text } })}\n`;

/** A counting reader: it reads the real file and writes down the byte every read started at. */
function countingReads(): { read: (path: string, start: number) => string; starts: number[] } {
	const starts: number[] = [];
	return {
		starts,
		read: (path, start) => {
			starts.push(start);
			return readSessionFrom(path, start);
		},
	};
}

describe("SessionTails", () => {
	it("answers the last messages of a file, and reads it once while it does not change", async () => {
		const path = await put("sessions/quiet.jsonl", sessionEntry("user", "first") + sessionEntry("assistant", "second"));
		// The stamp of the file is put on a whole millisecond first, so a stamp that is set again is one the reader has seen.
		const stamp = await stat(path);
		await utimes(path, stamp.atime, stamp.mtime);
		const { read, starts } = countingReads();
		const tails = new SessionTails(read);

		const lines = tails.tail("run", path, 20);
		assert.deepEqual(lines, [
			{ role: "user", text: "first" },
			{ role: "assistant", text: "second" },
		]);
		assert.deepEqual(tails.tail("run", path, 20), lines);
		assert.deepEqual(tails.tail("run", path, 20), lines);
		assert.deepEqual(starts, [0], "an unchanged file is not read again");
	});

	it("keeps the last messages only, as the caller asked, and reads whole again when more are asked for", async () => {
		const path = await put("sessions/window.jsonl", sessionEntry("user", "first") + sessionEntry("assistant", "second"));
		const { read, starts } = countingReads();
		const tails = new SessionTails(read);

		assert.deepEqual(tails.tail("run", path, 1), [{ role: "assistant", text: "second" }]);
		assert.deepEqual(starts, [0]);
		assert.deepEqual(tails.tail("run", path, 1), [{ role: "assistant", text: "second" }]);
		assert.deepEqual(starts, [0]);
		assert.deepEqual(tails.tail("run", path, 2), [
			{ role: "user", text: "first" },
			{ role: "assistant", text: "second" },
		]);
		assert.deepEqual(starts, [0, 0], "a window wider than the cache keeps is read whole again");
	});

	it("reads only the bytes past where the last read stopped when the file grew", async () => {
		const first = sessionEntry("user", "first");
		const path = await put("sessions/grown.jsonl", first);
		const { read, starts } = countingReads();
		const tails = new SessionTails(read);

		tails.tail("run", path, 20);
		await appendFile(path, sessionEntry("assistant", "second") + sessionEntry("user", "third"));
		assert.deepEqual(tails.tail("run", path, 2), [
			{ role: "assistant", text: "second" },
			{ role: "user", text: "third" },
		]);
		assert.deepEqual(starts, [0, Buffer.byteLength(first)], "a file that grew is read from where the last read stopped");
	});

	it("reads only the new bytes of a file that grew by lines of several bytes per character", async () => {
		const first = sessionEntry("user", "审查通过 🚀 done");
		const second = sessionEntry("assistant", "回答 — 通过");
		const third = sessionEntry("user", "third");
		const path = await put("sessions/grown-wide.jsonl", first);
		const { read, starts } = countingReads();
		const tails = new SessionTails(read);

		tails.tail("run", path, 20);
		await appendFile(path, second + third);
		assert.deepEqual(tails.tail("run", path, 20), [
			{ role: "user", text: "审查通过 🚀 done" },
			{ role: "assistant", text: "回答 — 通过" },
			{ role: "user", text: "third" },
		]);
		assert.deepEqual(
			starts,
			[0, Buffer.byteLength(first)],
			"a file of wide characters is read from where the last read stopped, counted in bytes",
		);
	});

	it("picks a read offset that no character of the last line straddles", async () => {
		const first = sessionEntry("user", "done, 审查通过");
		const second = sessionEntry("assistant", "second");
		const path = await put("sessions/straddled.jsonl", first);
		// What a count of the characters would name as the end of the line is inside the last of them,
		// each of which holds three bytes where it holds one: a read that started there would begin
		// with the rest of a character it never saw the start of.
		const naive = first.length;
		assert.ok(naive < Buffer.byteLength(first), "the line holds more bytes than it holds characters");
		assert.ok(readSessionFrom(path, naive).startsWith("�"), "a naive offset lands inside a character");

		const { read, starts } = countingReads();
		const tails = new SessionTails(read);
		tails.tail("run", path, 20);
		await appendFile(path, second);
		assert.deepEqual(tails.tail("run", path, 20), [
			{ role: "user", text: "done, 审查通过" },
			{ role: "assistant", text: "second" },
		]);
		assert.deepEqual(starts, [0, Buffer.byteLength(first)], "the next read starts at the end of the line in bytes");
	});

	it("reads the text of the blocks of a message that carry one, and skips the rest", async () => {
		const entry = `${JSON.stringify({
			type: "message",
			message: {
				role: "user",
				content: ["a plain string", { type: "text", text: "the text of a block" }, { type: "image", url: "pic.png" }],
			},
		})}\n`;
		const path = await put("sessions/blocks.jsonl", entry);
		const tails = new SessionTails();

		assert.deepEqual(tails.tail("run", path, 20), [{ role: "user", text: "the text of a block" }]);
	});

	it("reads a tool call that pi keeps as a block of an assistant message's content", async () => {
		// What pi 1.6 writes: the calls stand among the blocks of the content, there is no `toolCalls` field.
		const entry = `${JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "workflow_result", arguments: { word: "done" } }],
			},
		})}\n`;
		const path = await put("sessions/call-block.jsonl", entry);
		const tails = new SessionTails();

		assert.deepEqual(tails.tail("run", path, 20), [{ role: "toolCall", text: 'workflow_result {"word":"done"}' }]);
	});

	it("reads the text and the tool calls of an assistant message, each in its own line", async () => {
		const entry = `${JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Let me answer." },
					{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "a.txt" } },
				],
			},
		})}\n`;
		const path = await put("sessions/call-with-text.jsonl", entry);
		const tails = new SessionTails();

		assert.deepEqual(tails.tail("run", path, 20), [
			{ role: "assistant", text: "Let me answer." },
			{ role: "toolCall", text: 'read {"path":"a.txt"}' },
		]);
	});

	it("leaves a last line that is still being written out, and shows it once it is done", async () => {
		const path = await put("sessions/mid-write.jsonl", `${sessionEntry("user", "first")}{"type":"message","mess`);
		const { read } = countingReads();
		const tails = new SessionTails(read);

		assert.deepEqual(tails.tail("run", path, 20), [{ role: "user", text: "first" }]);
		await appendFile(path, 'age":{"role":"assistant","content":"second"}}\n');
		assert.deepEqual(tails.tail("run", path, 20), [
			{ role: "user", text: "first" },
			{ role: "assistant", text: "second" },
		]);
	});

	it("reads a file whole again when it was written over shorter", async () => {
		const path = await put("sessions/rewritten.jsonl", sessionEntry("user", "first") + sessionEntry("assistant", "second"));
		const { read, starts } = countingReads();
		const tails = new SessionTails(read);

		tails.tail("run", path, 20);
		await writeFile(path, sessionEntry("user", "third"));
		assert.deepEqual(tails.tail("run", path, 20), [{ role: "user", text: "third" }]);
		assert.deepEqual(starts, [0, 0], "a file that lost bytes is read whole again");
	});

	it("answers nothing for a file that is not there", async () => {
		const tails = new SessionTails(countingReads().read);
		assert.deepEqual(tails.tail("run", join(root, "sessions", "missing.jsonl"), 20), []);
	});
});
