import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { readDraft, writeDraft } from "../store/drafts.ts";
import { draftPath, draftsDir, projectDir, workflowRoot } from "../store/paths.ts";

const directories: string[] = [];

after(async () => {
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-drafts-"));
	directories.push(dir);
	return dir;
}

/** A temporary directory with the drafts directory of a project inside it, which is not made yet. */
async function project(): Promise<string> {
	return draftsDir(projectDir(workflowRoot(await temporary(), ""), "key-1"));
}

const SCRIPT =
	'phase("Review")\nconst review = await agent(undefined, "You review code.").ask("Review 42 changes.");\nreturn review;\n';

describe("writeDraft", () => {
	it("writes the script where store/paths.ts names the draft of a name and an id, making the drafts directory", async () => {
		const dir = await project();
		const path = await writeDraft(dir, "Fix: the tests", "wf-0123456789ab", SCRIPT);
		assert.equal(path, draftPath(dir, "Fix: the tests", "wf-0123456789ab"));
		assert.equal(path, join(dir, "Fix--the-tests-wf-0123456789ab.workflow.ts"));
		assert.equal(await readFile(path, "utf8"), SCRIPT);
		assert.ok((await stat(dir)).isDirectory());
	});

	it("keeps the script as it was given, with its line breaks, its indentation, and its characters of any script", async () => {
		const dir = await project();
		const text = '\uFEFFphase("审查")\r\n\tlog("café — 审查通过");\r\n\tlog("emoji: 🚀 and a lone surrogate pair 𠀀");\r\n';
		const path = await writeDraft(dir, "审查", "d-1", text);
		assert.deepEqual(await readFile(path), Buffer.from(text, "utf8"));
	});

	it("makes a file and nothing else: no temporary file stays in the directory", async () => {
		const dir = await project();
		await writeDraft(dir, "plan", "d-1", SCRIPT);
		await writeDraft(dir, "plan", "d-2", SCRIPT);
		assert.deepEqual((await readdir(dir)).sort(), ["plan-d-1.workflow.ts", "plan-d-2.workflow.ts"]);
	});

	it("writes a draft that is not there yet as a whole file: while it is written, a reader finds no file and then the whole script", async () => {
		const dir = await project();
		// Long enough for the file system to write it in many steps, which is when a file written in place would show a part of itself.
		const script = `${SCRIPT}// ${"a draft line that makes the file long. ".repeat(50_000)}\n`;
		const path = join(dir, "plan-d-1.workflow.ts");
		const writing = writeDraft(dir, "plan", "d-1", script);
		let ended = false;
		// The reader stops when the write has ended, well or badly, so a draft that never appears fails the test instead of hanging it.
		void writing.then(
			() => (ended = true),
			() => (ended = true),
		);
		const sizes: number[] = [];
		while (!ended) {
			try {
				sizes.push((await stat(path)).size);
			} catch (error) {
				// No file by that name yet, which is the only other thing a reader may find.
				assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
				sizes.push(-1);
			}
		}
		await writing;
		assert.ok(sizes.includes(-1), "the reader looked while the draft was written");
		// Every look found no file or the whole draft, never a part of one.
		const whole = Buffer.byteLength(script);
		const parts = sizes.filter((size) => size !== -1 && size !== whole);
		assert.deepEqual(parts, []);
		assert.equal(await readFile(path, "utf8"), script);
	});
});

describe("readDraft", () => {
	it("reads a draft back as it was written", async () => {
		const dir = await project();
		const path = await writeDraft(dir, "plan", "d-1", SCRIPT);
		assert.equal(await readDraft(path), SCRIPT);
	});

	it("is undefined when there is no draft by that name", async () => {
		const dir = await project();
		assert.equal(await readDraft(join(dir, "plan-d-9.workflow.ts")), undefined);
	});
});

describe("a draft that is never overwritten", () => {
	it("refuses a second draft of the same name and id and leaves the first as it is", async () => {
		const dir = await project();
		const path = await writeDraft(dir, "plan", "d-1", "// the first draft\n");
		await assert.rejects(writeDraft(dir, "plan", "d-1", "// the second draft\n"), (error: Error) => {
			assert.match(error.message, /draft is already at/);
			assert.ok(error.message.includes(path));
			return true;
		});
		assert.equal(await readFile(path, "utf8"), "// the first draft\n");
	});

	it("refuses and changes nothing when the name is spelled in a way that makes the same file", async () => {
		const dir = await project();
		await writeDraft(dir, "Fix: the tests", "d-1", "// the first draft\n");
		// A colon and a space, and two spaces, both make "--" in the slug.
		await assert.rejects(writeDraft(dir, "Fix  the tests", "d-1", "// another draft\n"), /draft is already at/);
		assert.equal(await readFile(join(dir, "Fix--the-tests-d-1.workflow.ts"), "utf8"), "// the first draft\n");
	});

	it("leaves no trace of the refused draft: no other file and no temporary file", async () => {
		const dir = await project();
		await writeDraft(dir, "plan", "d-1", "// the first draft\n");
		await assert.rejects(writeDraft(dir, "plan", "d-1", "// the second draft\n"));
		assert.deepEqual(await readdir(dir), ["plan-d-1.workflow.ts"]);
	});

	it("lets only one of two drafts written at the same moment win", async () => {
		const dir = await project();
		const results = await Promise.allSettled([
			writeDraft(dir, "plan", "d-1", "// the first draft\n"),
			writeDraft(dir, "plan", "d-1", "// the second draft\n"),
		]);
		assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
		assert.equal(results.filter((result) => result.status === "rejected").length, 1);
		const kept = await readFile(join(dir, "plan-d-1.workflow.ts"), "utf8");
		assert.ok(kept === "// the first draft\n" || kept === "// the second draft\n");
		assert.deepEqual(await readdir(dir), ["plan-d-1.workflow.ts"]);
	});

	it("refuses where a directory stands at the path already and leaves what is in it", async () => {
		const dir = await project();
		await mkdir(join(dir, "plan-d-1.workflow.ts"), { recursive: true });
		await writeFile(join(dir, "plan-d-1.workflow.ts", "keep.txt"), "keep");
		await assert.rejects(writeDraft(dir, "plan", "d-1", SCRIPT), /draft is already at/);
		assert.equal(await readFile(join(dir, "plan-d-1.workflow.ts", "keep.txt"), "utf8"), "keep");
	});

	it("refuses an id that is not a single name, so a draft can never be written outside the drafts directory", async () => {
		const root = await temporary();
		const dir = draftsDir(projectDir(workflowRoot(root, ""), "key-1"));
		for (const id of ["", ".", "..", "../escape", "/etc", "a/b", "a\\b", "a\0b"]) {
			await assert.rejects(writeDraft(dir, "plan", id, SCRIPT), /draft id/, JSON.stringify(id));
		}
		// The id is refused before the drafts directory is made.
		await assert.rejects(stat(dir));
		assert.deepEqual(await readdir(root), []);
	});

	it("leaves what stands at the path when the draft cannot be written", {
		skip: process.getuid?.() === 0 || process.platform === "win32",
	}, async () => {
		const dir = await project();
		await mkdir(dir, { recursive: true });
		await chmod(dir, 0o500);
		try {
			await assert.rejects(writeDraft(dir, "plan", "d-1", SCRIPT));
			assert.deepEqual(await readdir(dir), []);
		} finally {
			await chmod(dir, 0o700);
		}
	});

	it("writes two drafts of one name under two ids, and one id under two names, as four files", async () => {
		const dir = await project();
		await writeDraft(dir, "plan", "d-1", SCRIPT);
		await writeDraft(dir, "plan", "d-2", SCRIPT);
		await writeDraft(dir, "review", "d-1", SCRIPT);
		await writeDraft(dir, "review", "d-2", SCRIPT);
		assert.deepEqual((await readdir(dir)).sort(), [
			"plan-d-1.workflow.ts",
			"plan-d-2.workflow.ts",
			"review-d-1.workflow.ts",
			"review-d-2.workflow.ts",
		]);
	});
});
