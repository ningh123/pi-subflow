import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { ArtifactError, type ArtifactStore, createArtifactStore } from "../runtime/artifacts.ts";

const KIB = 1024;
const MIB = 1024 * 1024;

const directories: string[] = [];

after(async () => {
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-"));
	directories.push(dir);
	return dir;
}

/** A workspace and a run directory, and the store of the run over that workspace. */
async function setup(): Promise<{ workspace: string; runDir: string; store: ArtifactStore }> {
	const workspace = await temporary();
	const runDir = await temporary();
	return { workspace, runDir, store: createArtifactStore(runDir, workspace) };
}

async function write(dir: string, relativePath: string, content: string | Buffer): Promise<string> {
	const target = join(dir, relativePath);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, content);
	return target;
}

/** Asserts that the call rejects with an error of the class, which carries the code, and returns it so that its message can be checked too. */
async function rejection(run: () => Promise<unknown>): Promise<ArtifactError> {
	try {
		await run();
	} catch (error) {
		const got = error instanceof Error ? `${error.constructor.name}: ${error.message}` : typeof error;
		assert.ok(error instanceof ArtifactError, `expected an ArtifactError, got ${got}`);
		assert.equal((error as { code?: unknown }).code, "ArtifactError");
		return error;
	}
	return assert.fail("expected a rejection with an ArtifactError");
}

describe("createArtifactStore", () => {
	it("lists nothing for a run that published no artifact", async () => {
		const { runDir, store } = await setup();
		assert.deepEqual(store.list(), []);
		await assert.rejects(stat(join(runDir, "artifacts")));
	});

	it("leaves a stray file and a directory without a version alone", async () => {
		const { runDir, store } = await setup();
		await write(runDir, "artifacts/notes.txt", "not an artifact");
		await mkdir(join(runDir, "artifacts", "interrupted"));
		assert.deepEqual(store.list(), []);
		assert.deepEqual(await store.publishMarkdown("doc", "text"), { id: "doc", version: 1 });
		assert.deepEqual(
			store.list().map((artifact) => artifact.id),
			["doc"],
		);
	});

	it("publishes a workspace file as version 1 with a copy of its bytes and its metadata beside it", async () => {
		const { workspace, runDir, store } = await setup();
		const source = await write(workspace, "out/report.pdf", Buffer.from([0x25, 0x50, 0x44, 0x46, 0x0a, 0x00, 0x01]));
		assert.deepEqual(await store.publishFile("report", "out/report.pdf"), { id: "report", version: 1 });
		assert.deepEqual(
			await readFile(join(runDir, "artifacts", "report", "v1.pdf")),
			Buffer.from([0x25, 0x50, 0x44, 0x46, 0x0a, 0x00, 0x01]),
		);
		assert.deepEqual(JSON.parse(await readFile(join(runDir, "artifacts", "report", "v1.meta.json"), "utf8")), {
			id: "report",
			kind: "file",
			title: "report",
			primary: false,
			version: 1,
			path: "artifacts/report/v1.pdf",
		});
		// Bytes are copied when the artifact is published; the source may change afterwards.
		await writeFile(source, "replaced");
		assert.equal((await stat(join(runDir, "artifacts", "report", "v1.pdf"))).size, 7);
	});

	it("publishes markdown as v<n>.md with its title, description, and primary flag", async () => {
		const { runDir, store } = await setup();
		assert.deepEqual(
			await store.publishMarkdown("summary", "# Result\n\nAll good.\n", {
				title: "最终报告",
				description: "What the run found.",
				primary: true,
			}),
			{ id: "summary", version: 1 },
		);
		assert.equal(await readFile(join(runDir, "artifacts", "summary", "v1.md"), "utf8"), "# Result\n\nAll good.\n");
		assert.deepEqual(JSON.parse(await readFile(join(runDir, "artifacts", "summary", "v1.meta.json"), "utf8")), {
			id: "summary",
			kind: "markdown",
			title: "最终报告",
			description: "What the run found.",
			primary: true,
			version: 1,
			path: "artifacts/summary/v1.md",
		});
	});

	it("republishing an id mints the next version and keeps the earlier ones", async () => {
		const { runDir, store } = await setup();
		const refs = [];
		for (const text of ["one", "two", "three"]) {
			refs.push(await store.publishMarkdown("log", text));
		}
		assert.deepEqual(refs, [
			{ id: "log", version: 1 },
			{ id: "log", version: 2 },
			{ id: "log", version: 3 },
		]);
		assert.deepEqual((await readdir(join(runDir, "artifacts", "log"))).sort(), [
			"v1.md",
			"v1.meta.json",
			"v2.md",
			"v2.meta.json",
			"v3.md",
			"v3.meta.json",
		]);
		assert.equal(await readFile(join(runDir, "artifacts", "log", "v1.md"), "utf8"), "one");
		assert.deepEqual(await store.list(), [
			{ id: "log", kind: "markdown", title: "log", version: 3, path: "artifacts/log/v3.md", primary: false, items: [] },
		]);
	});

	it("keeps the extension of a file, lowercased, and gives a file without a plain one a version without one", async () => {
		const { workspace, runDir, store } = await setup();
		await write(workspace, "data.json", "{}");
		await write(workspace, "archive.tar.gz", "gz");
		await write(workspace, "README", "read me");
		assert.deepEqual(await store.publishFile("a", "data.json"), { id: "a", version: 1 });
		assert.deepEqual(await store.publishFile("b", "archive.tar.gz"), { id: "b", version: 1 });
		assert.deepEqual(await store.publishFile("c", "README"), { id: "c", version: 1 });
		assert.equal(
			(await store.list()).map((artifact) => artifact.path).join(" "),
			"artifacts/a/v1.json artifacts/b/v1.gz artifacts/c/v1",
		);
		assert.equal(await readFile(join(runDir, "artifacts", "c", "v1"), "utf8"), "read me");
	});

	it("keeps a content type given for a file with its metadata, and takes it for a file only", async () => {
		const { workspace, runDir, store } = await setup();
		await write(workspace, "data.bin", "bytes");
		await store.publishFile("a", "data.bin", { contentType: "application/octet-stream" });
		await store.publishFile("b", "data.bin");
		await store.publishMarkdown("c", "text", { contentType: "text/plain" });
		const meta = async (id: string, version: number) =>
			JSON.parse(await readFile(join(runDir, "artifacts", id, `v${version}.meta.json`), "utf8")) as Record<string, unknown>;
		assert.equal((await meta("a", 1)).contentType, "application/octet-stream");
		assert.equal("contentType" in (await meta("b", 1)), false);
		assert.equal("contentType" in (await meta("c", 1)), false);
	});

	it("accepts a path with a leading @ and an absolute path inside the workspace", async () => {
		const { workspace, store } = await setup();
		const source = await write(workspace, "notes.txt", "notes");
		assert.deepEqual(await store.publishFile("a", "@notes.txt"), { id: "a", version: 1 });
		assert.deepEqual(await store.publishFile("b", source), { id: "b", version: 1 });
	});

	it("lists the latest version of every artifact by id, from the files alone", async () => {
		const { workspace, runDir, store } = await setup();
		await write(workspace, "zeta.csv", "a,b\n");
		await store.publishMarkdown("beta", "first");
		await store.publishFile("zeta", "zeta.csv", { title: "Zeta" });
		await store.publishMarkdown("beta", "second", { title: "Beta" });
		const expected = [
			{ id: "beta", kind: "markdown", title: "Beta", version: 2, path: "artifacts/beta/v2.md", primary: false, items: [] },
			{ id: "zeta", kind: "file", title: "Zeta", version: 1, path: "artifacts/zeta/v1.csv", primary: false, items: [] },
		];
		assert.deepEqual(store.list(), expected);
		// A store holds nothing in memory: another one over the same run directory sees the same artifacts.
		assert.deepEqual(createArtifactStore(runDir, workspace).list(), expected);
	});

	it("gives publications of one id that start together distinct versions", async () => {
		const { runDir, store } = await setup();
		const refs = await Promise.all(["one", "two", "three"].map((text) => store.publishMarkdown("doc", text)));
		assert.deepEqual(refs.map((ref) => ref.version).sort(), [1, 2, 3]);
		assert.deepEqual((await readdir(join(runDir, "artifacts", "doc"))).filter((name) => name.endsWith(".md")).sort(), [
			"v1.md",
			"v2.md",
			"v3.md",
		]);
		assert.equal((await store.list())[0]?.version, 3);
	});

	it("publishes 32 ids and refuses the 33rd", async () => {
		const { runDir, store } = await setup();
		for (let index = 0; index < 32; index += 1) {
			await store.publishMarkdown(`a-${index}`, "x");
		}
		assert.equal(store.list().length, 32);
		const error = await rejection(() => store.publishMarkdown("one-too-many", "x"));
		assert.match(error.message, /already publishes 32 artifacts/);
		assert.equal((await readdir(join(runDir, "artifacts"))).length, 32);
		// The cap counts ids, so a new version of an existing one is still welcome.
		assert.deepEqual(await store.publishMarkdown("a-0", "again"), { id: "a-0", version: 2 });
	});

	it("publishes 16 versions of an id and refuses the 17th", async () => {
		const { store } = await setup();
		for (let version = 1; version <= 16; version += 1) {
			assert.deepEqual(await store.publishMarkdown("doc", `v${version}`), { id: "doc", version });
		}
		const error = await rejection(() => store.publishMarkdown("doc", "once more"));
		assert.match(error.message, /"doc" already has 16 versions/);
		assert.equal((await store.list())[0]?.version, 16);
	});

	it("publishes a file of 20 MiB and refuses one byte more", async () => {
		const { workspace, runDir, store } = await setup();
		const atLimit = await write(workspace, "at-limit.bin", "");
		await truncate(atLimit, 20 * MIB);
		assert.deepEqual(await store.publishFile("at-limit", "at-limit.bin"), { id: "at-limit", version: 1 });
		assert.equal((await stat(join(runDir, "artifacts", "at-limit", "v1.bin"))).size, 20 * MIB);
		const over = await write(workspace, "over.bin", "");
		await truncate(over, 20 * MIB + 1);
		const error = await rejection(() => store.publishFile("over", "over.bin"));
		assert.match(error.message, /over the cap of 20 MiB/);
		assert.equal((await store.list()).map((artifact) => artifact.id).join(), "at-limit");
	});

	it("publishes markdown of 256 KiB and refuses one byte more, counting bytes rather than characters", async () => {
		const { store } = await setup();
		// 131072 characters of two bytes each are exactly 256 KiB.
		const atLimit = "é".repeat(128 * KIB);
		assert.deepEqual(await store.publishMarkdown("at-limit", atLimit), { id: "at-limit", version: 1 });
		const error = await rejection(() => store.publishMarkdown("over", `${atLimit}x`));
		assert.match(error.message, /over the cap of 256 KiB/);
	});

	it("accepts a title of 120 characters and a description of 500, and refuses one character more", async () => {
		const { store } = await setup();
		const atLimit = { title: "t".repeat(120), description: "d".repeat(500) };
		assert.deepEqual(await store.publishMarkdown("doc", "x", atLimit), { id: "doc", version: 1 });
		const longTitle = await rejection(() => store.publishMarkdown("doc", "x", { ...atLimit, title: "t".repeat(121) }));
		assert.match(longTitle.message, /title .* at most 120 characters/);
		const longDescription = await rejection(() =>
			store.publishMarkdown("doc", "x", { ...atLimit, description: "d".repeat(501) }),
		);
		assert.match(longDescription.message, /description .* at most 500 characters/);
	});

	it("refuses a missing file, a directory, and a file outside the workspace", async () => {
		const { workspace, runDir, store } = await setup();
		await write(workspace, "dir/file.txt", "x");
		const missing = await rejection(() => store.publishFile("a", "missing.txt"));
		assert.match(missing.message, /file does not exist: "missing\.txt"/);
		const directory = await rejection(() => store.publishFile("a", "dir"));
		assert.match(directory.message, /"dir" is not a regular file/);
		await write(runDir, "outside.txt", "not in the workspace");
		const outside = await rejection(() => store.publishFile("a", join(runDir, "outside.txt")));
		assert.match(outside.message, /escapes the workspace/);
		const relative = await rejection(() => store.publishFile("a", "../outside.txt"));
		assert.match(relative.message, /escapes the workspace/);
		assert.deepEqual(store.list(), []);
	});

	it("refuses an id that would not make a plain directory name, and writes nothing for it", async () => {
		const { runDir, store } = await setup();
		for (const id of ["", ".", "..", "a/b", "..\\..\\escape", "a b", "a".repeat(65), 7 as unknown as string]) {
			const error = await rejection(() => store.publishMarkdown(id, "x"));
			assert.match(error.message, /artifact id must be/);
		}
		await assert.rejects(stat(join(runDir, "artifacts")));
	});

	it("refuses an id that differs from a published one only in the case of its letters", async () => {
		const { runDir, store } = await setup();
		await store.publishMarkdown("Report", "the report", { primary: true });
		// Where the file system folds case, "report" names the directory of "Report", and a second
		// publication under it would silently overwrite the versions and the metadata of the first
		// artifact, its primary flag included.
		const error = await rejection(() => store.publishMarkdown("report", "the other report"));
		assert.match(error.message, /"report" .* "Report" .*the case of its letters/);
		assert.equal(await readFile(join(runDir, "artifacts", "Report", "v1.md"), "utf8"), "the report");
		assert.deepEqual(store.list(), [
			{ id: "Report", kind: "markdown", title: "Report", version: 1, path: "artifacts/Report/v1.md", primary: true, items: [] },
		]);
	});

	it("keeps one kind to an id", async () => {
		const { workspace, store } = await setup();
		await write(workspace, "notes.txt", "x");
		await store.publishMarkdown("doc", "text");
		const asFile = await rejection(() => store.publishFile("doc", "notes.txt"));
		assert.match(asFile.message, /"doc" is published as a markdown artifact/);
		await store.publishFile("data", "notes.txt");
		const asMarkdown = await rejection(() => store.publishMarkdown("data", "text"));
		assert.match(asMarkdown.message, /"data" is published as a file artifact/);
	});

	it("lets one id be the primary, which stays the primary in its later versions", async () => {
		const { store } = await setup();
		await store.publishMarkdown("report", "first", { primary: true });
		const second = await rejection(() => store.publishMarkdown("other", "x", { primary: true }));
		assert.match(second.message, /"report" is already the primary artifact/);
		// A later version does not ask for it and the artifact keeps the flag; another id simply is not primary.
		await store.publishMarkdown("report", "second");
		await store.publishMarkdown("other", "x");
		assert.deepEqual(
			store.list().map((artifact) => [artifact.id, artifact.version, artifact.primary]),
			[
				["other", 1, false],
				["report", 2, true],
			],
		);
	});

	it("does not list a version without metadata, which an interrupted publication leaves behind, and never overwrites it", async () => {
		const { runDir, store } = await setup();
		await store.publishMarkdown("doc", "complete");
		await writeFile(join(runDir, "artifacts", "doc", "v2.md"), "interrupted");
		assert.deepEqual(await store.list(), [
			{ id: "doc", kind: "markdown", title: "doc", version: 1, path: "artifacts/doc/v1.md", primary: false, items: [] },
		]);
		assert.deepEqual(await store.publishMarkdown("doc", "after the interruption"), { id: "doc", version: 3 });
		assert.equal(await readFile(join(runDir, "artifacts", "doc", "v2.md"), "utf8"), "interrupted");
	});

	it("reports a version whose write failed, leaves nothing behind, and carries the cause", async () => {
		const { runDir, store } = await setup();
		// The path the artifact directory would take is a regular file, so nothing of the publication can be written.
		await write(runDir, "artifacts/doc", "in the way");

		const error = await rejection(() => store.publishMarkdown("doc", "text"));

		assert.match(error.message, /cannot write version 1 of "doc"/);
		assert.ok(error.cause !== undefined, "the error carries the cause of the failed write");
		// The failed publication left the run as it was: the file is untouched and no version appeared.
		assert.equal(await readFile(join(runDir, "artifacts", "doc"), "utf8"), "in the way");
		assert.deepEqual(store.list(), []);
		assert.deepEqual(await readdir(join(runDir, "artifacts")), ["doc"]);
	});

	it("reports a corrupt metadata file instead of reading its artifact as absent", async () => {
		const { runDir, store } = await setup();
		await store.publishMarkdown("doc", "text");
		await writeFile(join(runDir, "artifacts", "doc", "v1.meta.json"), "{not json");
		const error = await rejection(async () => store.list());
		assert.match(error.message, /cannot read .*v1\.meta\.json/);
	});

	it("refuses options of the wrong type", async () => {
		const { store } = await setup();
		await rejection(() => store.publishMarkdown("a", "x", { title: 7 as unknown as string }));
		await rejection(() => store.publishMarkdown("a", "x", { description: ["long"] as unknown as string }));
		await rejection(() => store.publishMarkdown("a", "x", { primary: "yes" as unknown as boolean }));
		await rejection(() => store.publishMarkdown("a", "x", { contentType: "" }));
		await rejection(() => store.publishMarkdown("a", 5 as unknown as string));
		assert.deepEqual(store.list(), []);
	});
});
