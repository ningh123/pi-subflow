import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
	allocateWorktree,
	capturePatch,
	recreateWorktree,
	removeWorktree,
	WorktreeUnavailableError,
} from "../runtime/worktrees.ts";
import { gitStatus } from "../runtime/world.ts";

const RUN_ID = "wf-0123456789ab";
const AGENT_KEY = "n-reviewer-1a2b3c4d";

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

function gitIn(dir: string, args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A git repository with an identity and one commit, and an empty run directory beside it. */
async function setup(): Promise<{ workspace: string; runDir: string }> {
	const workspace = await temporary();
	gitIn(workspace, ["init", "-q"]);
	gitIn(workspace, ["config", "user.name", "Workflow Test"]);
	gitIn(workspace, ["config", "user.email", "workflow@example.com"]);
	gitIn(workspace, ["config", "commit.gpgsign", "false"]);
	await writeFile(join(workspace, "base.txt"), "base\n");
	await writeFile(join(workspace, "keep.txt"), "keep\n");
	await writeFile(join(workspace, "latin.txt"), Buffer.from("caf\xe9\n", "latin1"));
	gitIn(workspace, ["add", "-A"]);
	gitIn(workspace, ["commit", "-q", "-m", "initial commit"]);
	const runDir = await temporary();
	return { workspace, runDir };
}

/** Asserts that the call rejects with an error of the class, which carries the code, and returns it so that its message can be checked too. */
async function rejection(run: () => Promise<unknown>): Promise<WorktreeUnavailableError> {
	try {
		await run();
	} catch (error) {
		const got = error instanceof Error ? `${error.constructor.name}: ${error.message}` : typeof error;
		assert.ok(error instanceof WorktreeUnavailableError, `expected a WorktreeUnavailableError, got ${got}`);
		assert.equal((error as { code?: unknown }).code, "WorktreeUnavailable");
		return error;
	}
	return assert.fail("expected a rejection with a WorktreeUnavailableError");
}

function exists(dir: string, ref: string): boolean {
	try {
		gitIn(dir, ["rev-parse", "--verify", "--quiet", ref]);
		return true;
	} catch {
		return false;
	}
}

function worktreeOf(runDir: string, path: string): string {
	return join(runDir, path);
}

describe("allocateWorktree", () => {
	it("refuses outside a git repository", async () => {
		const workspace = await temporary();
		const runDir = await temporary();
		const error = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY }));
		assert.match(error.message, /not inside a git repository/);
		await assert.rejects(stat(join(runDir, "worktrees")));
	});

	it("refuses a working tree that is not clean and names what changed", async () => {
		const { workspace, runDir } = await setup();
		await writeFile(join(workspace, "base.txt"), "edited\n");
		const unstaged = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY }));
		assert.match(unstaged.message, /working tree is not clean.*unstaged: base\.txt/);
		gitIn(workspace, ["add", "base.txt"]);
		const staged = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY }));
		assert.match(staged.message, /working tree is not clean.*staged: base\.txt/);
		gitIn(workspace, ["commit", "-q", "-m", "commit the edit"]);
		await writeFile(join(workspace, "untracked.txt"), "new\n");
		const untracked = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY }));
		assert.match(untracked.message, /working tree is not clean.*untracked: untracked\.txt/);
		await assert.rejects(stat(join(runDir, "worktrees")));
	});

	it("refuses a repository without commits", async () => {
		const workspace = await temporary();
		gitIn(workspace, ["init", "-q"]);
		const runDir = await temporary();
		const error = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY }));
		assert.match(error.message, /reading the commit the worktree starts from failed/);
	});

	it("refuses a run id or an agent key that would not make a branch component and a directory name", async () => {
		const { workspace, runDir } = await setup();
		for (const agentKey of ["..", "a/b", "../escape", ".hidden", "key.", "key.lock", "a..b", "", 7 as unknown as string]) {
			const error = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey }));
			assert.match(error.message, /agent key must be a slug/);
		}
		const error = await rejection(() => allocateWorktree({ workspace, runDir, runId: "../elsewhere", agentKey: AGENT_KEY }));
		assert.match(error.message, /run id must be a slug/);
		await assert.rejects(stat(join(runDir, "worktrees")));
	});

	it("creates a checkout of HEAD on the branch wf/<runId>/<agentKey> and returns paths relative to the run directory", async () => {
		const { workspace, runDir } = await setup();
		const head = gitIn(workspace, ["rev-parse", "HEAD"]);
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		assert.deepEqual(record, {
			path: `worktrees/${AGENT_KEY}`,
			branch: `wf/${RUN_ID}/${AGENT_KEY}`,
			baseCommit: head,
			patchPath: `worktrees/${AGENT_KEY}.patch`,
			files: [],
		});
		const worktree = worktreeOf(runDir, record.path);
		assert.equal(await readFile(join(worktree, "base.txt"), "utf8"), "base\n");
		assert.equal(gitIn(worktree, ["rev-parse", "HEAD"]), head);
		assert.equal(gitIn(worktree, ["branch", "--show-current"]), record.branch);
		// The workspace itself is left as it was.
		assert.equal((await gitStatus(workspace)).clean, true);
	});

	it("refuses a second worktree for the same agent of the same run, and leaves the first as it was", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed by the agent\n");

		await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY }));

		// The refusal takes nothing back: the worktree of the agent is there, on its branch, with the agent's work.
		assert.equal(await readFile(join(runDir, record.path, "base.txt"), "utf8"), "changed by the agent\n");
		assert.equal(exists(workspace, `refs/heads/${record.branch}`), true);
		assert.ok(gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(record.branch));
	});

	it("does not count the data this extension keeps inside the workspace: a storage directory there keeps the tree clean", async () => {
		const workspace = await temporary();
		gitIn(workspace, ["init", "-q"]);
		gitIn(workspace, ["config", "user.name", "Workflow Test"]);
		gitIn(workspace, ["config", "user.email", "workflow@example.com"]);
		await writeFile(join(workspace, "base.txt"), "base\n");
		gitIn(workspace, ["add", "-A"]);
		gitIn(workspace, ["commit", "-q", "-m", "initial commit"]);
		// The setting `storageDir` names a directory inside the workspace, laid out as `store/paths.ts` makes it.
		const storage = join(workspace, ".subflow-storage");
		const project = join(storage, "projects", "my-project-1a2b3c4d");
		const runDir = join(project, "runs", RUN_ID);
		await mkdir(join(runDir, "sessions"), { recursive: true });
		await mkdir(join(project, "drafts"), { recursive: true });
		await writeFile(join(runDir, "run.json"), "{}");
		await writeFile(join(project, "drafts", "draft.workflow.ts"), "export default 1;\n");
		await writeFile(join(storage, "usage.jsonl"), "{}\n");
		assert.equal(gitIn(workspace, ["status", "--porcelain"]), "?? .subflow-storage/");

		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		assert.equal(gitIn(join(runDir, record.path), ["rev-parse", "HEAD"]), record.baseCommit);

		// What is the user's own still counts, wherever it is.
		await writeFile(join(workspace, "untracked.txt"), "new\n");
		const other = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: "n-other-1a2b3c4d" }));
		assert.match(other.message, /working tree is not clean.*untracked: untracked\.txt/);
		await assert.rejects(stat(join(runDir, "worktrees", "n-other-1a2b3c4d")));
	});

	it("leaves no branch, no registration, and no directory behind when the worktree cannot be added, so that the next attempt starts from nothing", async () => {
		const { workspace, runDir } = await setup();
		// A hook of the repository that refuses the checkout: git has made the branch, the registration, and the
		// worktree by then, and the command still fails.
		const hook = join(workspace, ".git", "hooks", "post-checkout");
		await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

		const error = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY }));

		assert.match(error.message, /adding the worktree failed/);
		await assert.rejects(stat(join(runDir, "worktrees")));
		assert.equal(exists(workspace, `refs/heads/wf/${RUN_ID}/${AGENT_KEY}`), false);
		assert.ok(!gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(`wf/${RUN_ID}/${AGENT_KEY}`));
		assert.equal((await gitStatus(workspace)).clean, true);

		// The attempt goes again once the cause is gone.
		await rm(hook);
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		assert.equal(gitIn(join(runDir, record.path), ["branch", "--show-current"]), record.branch);
	});

	it("takes everything back as well when git itself is killed while it adds the worktree, as a timeout kills it", async () => {
		const { workspace, runDir } = await setup();
		// The hook ends the git that runs it outright, in the middle of adding the worktree.
		const hook = join(workspace, ".git", "hooks", "post-checkout");
		await writeFile(hook, "#!/bin/sh\nkill -9 $PPID\n", { mode: 0o755 });
		try {
			const error = await rejection(() => allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY }));
			assert.match(error.message, /adding the worktree failed/);
			await assert.rejects(stat(join(runDir, "worktrees")));
			assert.equal(exists(workspace, `refs/heads/wf/${RUN_ID}/${AGENT_KEY}`), false);
			assert.ok(!gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(`wf/${RUN_ID}/${AGENT_KEY}`));
		} finally {
			await rm(hook, { force: true });
		}
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		assert.equal(gitIn(join(runDir, record.path), ["branch", "--show-current"]), record.branch);
	});

	it("clears what an earlier attempt of the same run left behind: a branch, a registration whose worktree is gone, and a directory", async () => {
		const { workspace, runDir } = await setup();
		const branch = `wf/${RUN_ID}/${AGENT_KEY}`;
		// A branch left behind by an attempt that failed.
		gitIn(workspace, ["branch", branch]);
		const first = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		assert.equal(gitIn(join(runDir, first.path), ["branch", "--show-current"]), branch);
		await removeWorktree(workspace, first, runDir);

		// A registration left behind after its directory went, once with its branch and once without.
		for (const withoutBranch of [false, true]) {
			gitIn(workspace, ["worktree", "add", "-q", "-b", branch, join(runDir, "worktrees", AGENT_KEY), "HEAD"]);
			await rm(join(runDir, "worktrees"), { recursive: true, force: true });
			if (withoutBranch) gitIn(workspace, ["update-ref", "-d", `refs/heads/${branch}`]);
			const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
			assert.equal(await readFile(join(runDir, record.path, "base.txt"), "utf8"), "base\n");
			// One worktree of the agent is registered, and no stale one beside it.
			const listed = gitIn(workspace, ["worktree", "list", "--porcelain"]);
			assert.equal(listed.split(`branch refs/heads/${branch}`).length - 1, 1);
			await removeWorktree(workspace, record, runDir);
		}

		// A directory left behind under neither a branch nor a registration.
		await mkdir(join(runDir, "worktrees", AGENT_KEY), { recursive: true });
		await writeFile(join(runDir, "worktrees", AGENT_KEY, "half-checked-out.txt"), "junk");
		const last = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await assert.rejects(stat(join(runDir, last.path, "half-checked-out.txt")));
	});
});

describe("capturePatch", () => {
	it("writes the diff of the worktree, a new untracked file included, and sets the record's files to the changed paths", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		await writeFile(join(worktree, "base.txt"), "changed by the agent\n");
		await mkdir(join(worktree, "nested"));
		await writeFile(join(worktree, "nested/new.txt"), "brand new, never added\n");
		await rm(join(worktree, "keep.txt"));

		const updated = await capturePatch(workspace, record);
		assert.equal(updated, record);
		assert.deepEqual(record.files, ["base.txt", "keep.txt", "nested/new.txt"]);
		const patch = await readFile(join(runDir, record.patchPath), "utf8");
		assert.match(patch, /^diff --git a\/base\.txt b\/base\.txt$/m);
		assert.match(patch, /^\+changed by the agent$/m);
		assert.match(patch, /^diff --git a\/keep\.txt b\/keep\.txt$/m);
		assert.match(patch, /^deleted file mode 100644$/m);
		assert.match(patch, /^diff --git a\/nested\/new\.txt b\/nested\/new\.txt$/m);
		assert.match(patch, /^\+brand new, never added$/m);
		// The patch is one a later step can apply to the unchanged workspace.
		gitIn(workspace, ["apply", "--check", join(runDir, record.patchPath)]);
	});

	it("keeps bytes that are not UTF-8 as they are", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		await writeFile(join(worktree, "latin.txt"), Buffer.from("caf\xe9 au lait\n", "latin1"));
		await capturePatch(workspace, record);
		const patch = await readFile(join(runDir, record.patchPath));
		assert.ok(patch.includes(0xe9), "the patch holds the byte of the file");
		assert.ok(!patch.includes(Buffer.from([0xef, 0xbf, 0xbd])), "the patch holds no replacement character");
		gitIn(workspace, ["apply", "--check", join(runDir, record.patchPath)]);
	});

	it("writes an empty patch and no files when the agent changed nothing", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await capturePatch(workspace, record);
		assert.deepEqual(record.files, []);
		assert.equal((await stat(join(runDir, record.patchPath))).size, 0);
	});

	it("replaces the patch with the current state of the worktree", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		await writeFile(join(worktree, "base.txt"), "first change\n");
		await capturePatch(workspace, record);
		assert.deepEqual(record.files, ["base.txt"]);
		await writeFile(join(worktree, "base.txt"), "base\n");
		await capturePatch(workspace, record);
		assert.deepEqual(record.files, []);
		assert.equal((await stat(join(runDir, record.patchPath))).size, 0);
	});

	it("captures what the agent committed in the worktree: the patch is the worktree against the commit it started from", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		await writeFile(join(worktree, "feature.txt"), "the agent's work\n");
		await rm(join(worktree, "keep.txt"));
		// What a subagent asked to commit its work does.
		gitIn(worktree, ["add", "-A"]);
		gitIn(worktree, ["commit", "-q", "-m", "implement the feature"]);
		assert.notEqual(gitIn(worktree, ["rev-parse", "HEAD"]), record.baseCommit);

		await capturePatch(workspace, record, runDir);

		assert.deepEqual(record.files, ["feature.txt", "keep.txt"]);
		const patch = await readFile(join(runDir, record.patchPath), "utf8");
		assert.match(patch, /^diff --git a\/feature\.txt b\/feature\.txt$/m);
		assert.match(patch, /^\+the agent's work$/m);
		assert.match(patch, /^diff --git a\/keep\.txt b\/keep\.txt$/m);
		// A completed run removes the worktree, so the patch alone has to give the workspace what the agent made.
		await removeWorktree(workspace, record, runDir);
		gitIn(workspace, ["apply", join(runDir, record.patchPath)]);
		assert.equal(await readFile(join(workspace, "feature.txt"), "utf8"), "the agent's work\n");
		await assert.rejects(stat(join(workspace, "keep.txt")));
	});

	it("refreshes the patch after each ask, whatever the agent did to HEAD: commits, then a hard reset back to where it started", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		const commit = (message: string): void => {
			gitIn(worktree, ["add", "-A"]);
			gitIn(worktree, ["commit", "-q", "-m", message]);
		};

		await writeFile(join(worktree, "feature.txt"), "first ask\n");
		commit("the first ask");
		await capturePatch(workspace, record, runDir);
		assert.deepEqual(record.files, ["feature.txt"]);

		// The second ask goes on from the first commit and leaves one edit uncommitted.
		await writeFile(join(worktree, "feature.txt"), "second ask\n");
		await writeFile(join(worktree, "base.txt"), "edited, not committed\n");
		commit("the second ask, in part");
		await writeFile(join(worktree, "keep.txt"), "edited later\n");
		await capturePatch(workspace, record, runDir);
		assert.deepEqual(record.files, ["base.txt", "feature.txt", "keep.txt"]);
		const patch = await readFile(join(runDir, record.patchPath), "utf8");
		assert.match(patch, /^\+second ask$/m);
		assert.match(patch, /^\+edited, not committed$/m);
		assert.match(patch, /^\+edited later$/m);
		// One patch against the commit the worktree started from applies to the workspace as it was.
		gitIn(workspace, ["apply", "--check", join(runDir, record.patchPath)]);

		// The third ask takes it all back: nothing is left to carry.
		gitIn(worktree, ["reset", "-q", "--hard", record.baseCommit]);
		await capturePatch(workspace, record, runDir);
		assert.deepEqual(record.files, []);
		assert.equal((await stat(join(runDir, record.patchPath))).size, 0);
	});

	it("captures tracked changes the agent stashed and popped, and ones it committed and reset", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		await writeFile(join(worktree, "base.txt"), "stashed and popped\n");
		gitIn(worktree, ["stash"]);
		assert.equal(gitIn(worktree, ["status", "--porcelain"]), "");
		gitIn(worktree, ["stash", "pop"]);
		await capturePatch(workspace, record, runDir);
		assert.deepEqual(record.files, ["base.txt"]);
		assert.match(await readFile(join(runDir, record.patchPath), "utf8"), /^\+stashed and popped$/m);

		await writeFile(join(worktree, "base.txt"), "committed and reset\n");
		gitIn(worktree, ["add", "-A"]);
		gitIn(worktree, ["commit", "-q", "-m", "work in progress"]);
		// A mixed reset: HEAD is where it started, and the change is back in the working tree.
		gitIn(worktree, ["reset", "-q", "HEAD~1"]);
		await capturePatch(workspace, record, runDir);
		assert.deepEqual(record.files, ["base.txt"]);
		assert.match(await readFile(join(runDir, record.patchPath), "utf8"), /^\+committed and reset$/m);
	});

	it("refuses, and changes no patch, when the commit the worktree started from is no longer in the repository", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		await writeFile(join(worktree, "base.txt"), "changed\n");
		await capturePatch(workspace, record, runDir);
		const before = await readFile(join(runDir, record.patchPath));

		const error = await rejection(() => capturePatch(workspace, { ...record, baseCommit: "f".repeat(40) }, runDir));

		assert.match(error.message, /commit the worktree started from.*is no longer in the repository/);
		assert.deepEqual(await readFile(join(runDir, record.patchPath)), before, "the last good patch stays");
	});

	it("keeps the file the agent was asked to write in the patch where git ignores its directory, and nothing else that is ignored", async () => {
		const { workspace, runDir } = await setup();
		await writeFile(join(workspace, ".gitignore"), "out/\n*.log\n");
		gitIn(workspace, ["add", ".gitignore"]);
		gitIn(workspace, ["commit", "-q", "-m", "ignore build output"]);
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		await mkdir(join(worktree, "out"));
		await writeFile(join(worktree, "out", "result.json"), '{"ok":true}\n');
		await writeFile(join(worktree, "debug.log"), "a log nobody asked for\n");
		await writeFile(join(worktree, "tracked.txt"), "kept\n");

		await capturePatch(workspace, record, runDir, { outputPath: "out/result.json" });

		assert.deepEqual(record.files, ["out/result.json", "tracked.txt"]);
		const patch = await readFile(join(runDir, record.patchPath), "utf8");
		assert.match(patch, /^\+\{"ok":true\}$/m);
		assert.doesNotMatch(patch, /debug\.log/);
		// The worktree goes with the completed run, and the patch gives the workspace the file.
		await removeWorktree(workspace, record, runDir);
		gitIn(workspace, ["apply", join(runDir, record.patchPath)]);
		assert.equal(await readFile(join(workspace, "out", "result.json"), "utf8"), '{"ok":true}\n');
		await assert.rejects(stat(join(workspace, "debug.log")));
	});

	it("finds the file the agent was asked to write from the directory the ask ran in, takes a name that git would read as a pattern as it is written, and goes on listing a file once it is tracked", async () => {
		const { workspace, runDir } = await setup();
		await writeFile(join(workspace, ".gitignore"), "reports/\n");
		gitIn(workspace, ["add", ".gitignore"]);
		gitIn(workspace, ["commit", "-q", "-m", "ignore reports"]);
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		const cwd = join(worktree, "sub");
		await mkdir(cwd);
		await mkdir(join(worktree, "reports"));
		await writeFile(join(worktree, "reports", "answer.md"), "the report\n");
		await writeFile(join(worktree, "reports", "x.md"), "a neighbour that matches the pattern\n");
		await writeFile(join(worktree, "reports", "[x].md"), "a literal name\n");

		await capturePatch(workspace, record, runDir, { outputPath: "../reports/answer.md", cwd });
		assert.deepEqual(record.files, ["reports/answer.md"]);

		await capturePatch(workspace, record, runDir, { outputPath: "reports/[x].md" });
		assert.deepEqual(record.files, ["reports/[x].md", "reports/answer.md"]);
		assert.doesNotMatch(await readFile(join(runDir, record.patchPath), "utf8"), /neighbour/);

		// Both files are in the index now, so a later capture needs no path to keep them.
		await writeFile(join(worktree, "reports", "answer.md"), "the report, revised\n");
		await capturePatch(workspace, record, runDir);
		assert.deepEqual(record.files, ["reports/[x].md", "reports/answer.md"]);
		assert.match(await readFile(join(runDir, record.patchPath), "utf8"), /^\+the report, revised$/m);
	});

	it("leaves the patch alone when the file the agent was asked to write is missing, is no file, or is outside the worktree", async () => {
		const { workspace, runDir } = await setup();
		await writeFile(join(workspace, ".gitignore"), "out/\n");
		gitIn(workspace, ["add", ".gitignore"]);
		gitIn(workspace, ["commit", "-q", "-m", "ignore output"]);
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const worktree = worktreeOf(runDir, record.path);
		await writeFile(join(worktree, "tracked.txt"), "kept\n");
		await mkdir(join(worktree, "out"));

		// The ask failed with OutputMissing, a directory was named, or the path leads out of the worktree.
		await capturePatch(workspace, record, runDir, { outputPath: "out/missing.json" });
		await capturePatch(workspace, record, runDir, { outputPath: "out" });
		await capturePatch(workspace, record, runDir, { outputPath: "../elsewhere.json", cwd: worktreeOf(runDir, record.path) });

		assert.deepEqual(record.files, ["tracked.txt"]);
	});

	it("takes the run directory instead of looking the worktree up, and refuses a record whose path is not a worktree of it", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record, runDir);
		assert.deepEqual(record.files, ["base.txt"]);
		const error = await rejection(() => capturePatch(workspace, { ...record, path: ".." }, runDir));
		assert.match(error.message, /"\.\." is not a worktree of/);
	});

	it("refuses once the worktree was removed", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await removeWorktree(workspace, record);
		const error = await rejection(() => capturePatch(workspace, record));
		assert.match(error.message, /no worktree .* is on the branch/);
	});
});

describe("recreateWorktree", () => {
	it("makes a worktree in a fresh run directory with the patch applied and staged, and keeps the patch there", async () => {
		const { workspace, runDir: oldRun } = await setup();
		const first = await allocateWorktree({ workspace, runDir: oldRun, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(oldRun, first.path, "base.txt"), "changed by the agent\n");
		await writeFile(join(oldRun, first.path, "new.txt"), "new\n");
		await capturePatch(workspace, first);

		const newRun = await temporary();
		const newRunId = "wf-ba9876543210";
		const second = await recreateWorktree({
			workspace,
			runDir: newRun,
			runId: newRunId,
			agentKey: AGENT_KEY,
			patchPath: join(oldRun, first.patchPath),
		});
		assert.deepEqual(second, {
			path: `worktrees/${AGENT_KEY}`,
			branch: `wf/${newRunId}/${AGENT_KEY}`,
			baseCommit: first.baseCommit,
			patchPath: `worktrees/${AGENT_KEY}.patch`,
			files: ["base.txt", "new.txt"],
		});
		const recreated = worktreeOf(newRun, second.path);
		assert.equal(await readFile(join(recreated, "base.txt"), "utf8"), "changed by the agent\n");
		assert.equal(await readFile(join(recreated, "new.txt"), "utf8"), "new\n");
		assert.equal(gitIn(recreated, ["diff", "--name-only"]), "", "the changes are staged, as after a capture");
		assert.deepEqual(await readFile(join(newRun, second.patchPath)), await readFile(join(oldRun, first.patchPath)));
		// The old worktree is the caller's to remove; both exist while the amend moves the work.
		assert.equal(await readFile(join(oldRun, first.path, "base.txt"), "utf8"), "changed by the agent\n");
	});

	it("gives a clean worktree for an empty patch", async () => {
		const { workspace, runDir: oldRun } = await setup();
		const first = await allocateWorktree({ workspace, runDir: oldRun, runId: RUN_ID, agentKey: AGENT_KEY });
		await capturePatch(workspace, first);
		const newRun = await temporary();
		const second = await recreateWorktree({
			workspace,
			runDir: newRun,
			runId: "wf-ba9876543210",
			agentKey: AGENT_KEY,
			patchPath: join(oldRun, first.patchPath),
		});
		assert.deepEqual(second.files, []);
		assert.equal((await stat(join(newRun, second.patchPath))).size, 0);
	});

	it("takes a patch path relative to the run directory", async () => {
		const { workspace, runDir: oldRun } = await setup();
		const first = await allocateWorktree({ workspace, runDir: oldRun, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(oldRun, first.path, "base.txt"), "changed\n");
		await capturePatch(workspace, first);
		const newRun = await temporary();
		await mkdir(join(newRun, "carried"));
		await copyFile(join(oldRun, first.patchPath), join(newRun, "carried", "agent.patch"));
		const second = await recreateWorktree({
			workspace,
			runDir: newRun,
			runId: "wf-ba9876543210",
			agentKey: AGENT_KEY,
			patchPath: "carried/agent.patch",
		});
		assert.deepEqual(second.files, ["base.txt"]);
	});

	it("makes the worktree again from a patch that holds a commit and an ignored output file, on a branch that did not move, and a capture of it gives the same patch", async () => {
		const { workspace, runDir: oldRun } = await setup();
		await writeFile(join(workspace, ".gitignore"), "out/\n");
		gitIn(workspace, ["add", ".gitignore"]);
		gitIn(workspace, ["commit", "-q", "-m", "ignore output"]);
		const first = await allocateWorktree({ workspace, runDir: oldRun, runId: RUN_ID, agentKey: AGENT_KEY });
		const old = worktreeOf(oldRun, first.path);
		await writeFile(join(old, "feature.txt"), "committed by the agent\n");
		await mkdir(join(old, "out"));
		await writeFile(join(old, "out", "result.json"), '{"ok":true}\n');
		gitIn(old, ["add", "-A"]);
		gitIn(old, ["commit", "-q", "-m", "the work"]);
		await capturePatch(workspace, first, oldRun, { outputPath: "out/result.json" });
		assert.deepEqual(first.files, ["feature.txt", "out/result.json"]);

		const newRun = await temporary();
		const second = await recreateWorktree({
			workspace,
			runDir: newRun,
			runId: "wf-ba9876543210",
			agentKey: AGENT_KEY,
			patchPath: join(oldRun, first.patchPath),
		});

		// The branch is at HEAD of the workspace as always: the commit is in the patch, not on the branch.
		assert.equal(second.baseCommit, first.baseCommit);
		assert.deepEqual(second.files, ["feature.txt", "out/result.json"]);
		const recreated = worktreeOf(newRun, second.path);
		assert.equal(await readFile(join(recreated, "feature.txt"), "utf8"), "committed by the agent\n");
		assert.equal(await readFile(join(recreated, "out", "result.json"), "utf8"), '{"ok":true}\n');
		// What the agent made is back as it was, uncommitted, so the next capture gives the same patch.
		assert.equal(gitIn(recreated, ["rev-parse", "HEAD"]), second.baseCommit);
		await capturePatch(workspace, second, newRun, { outputPath: "out/result.json" });
		assert.deepEqual(second.files, ["feature.txt", "out/result.json"]);
		assert.equal(await readFile(join(newRun, second.patchPath), "utf8"), await readFile(join(oldRun, first.patchPath), "utf8"));
	});

	it("refuses a patch that does not apply and leaves no worktree and no branch behind", async () => {
		const { workspace, runDir: oldRun } = await setup();
		const first = await allocateWorktree({ workspace, runDir: oldRun, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(oldRun, first.path, "base.txt"), "changed by the agent\n");
		await capturePatch(workspace, first);
		// Someone commits a change to the same file, so HEAD no longer fits the patch.
		await writeFile(join(workspace, "base.txt"), "committed by someone else\n");
		gitIn(workspace, ["add", "base.txt"]);
		gitIn(workspace, ["commit", "-q", "-m", "move HEAD"]);

		const newRun = await temporary();
		const newRunId = "wf-ba9876543210";
		const error = await rejection(() =>
			recreateWorktree({
				workspace,
				runDir: newRun,
				runId: newRunId,
				agentKey: AGENT_KEY,
				patchPath: join(oldRun, first.patchPath),
			}),
		);
		assert.match(error.message, /the patch does not apply to the new worktree/);
		assert.equal(exists(workspace, `refs/heads/wf/${newRunId}/${AGENT_KEY}`), false);
		assert.ok(!gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(`wf/${newRunId}/${AGENT_KEY}`));
		await assert.rejects(stat(join(newRun, "worktrees", AGENT_KEY)));
	});

	it("refuses a patch that is not there and makes nothing", async () => {
		const { workspace, runDir: oldRun } = await setup();
		const newRun = await temporary();
		const error = await rejection(() =>
			recreateWorktree({
				workspace,
				runDir: newRun,
				runId: RUN_ID,
				agentKey: AGENT_KEY,
				patchPath: join(oldRun, "missing.patch"),
			}),
		);
		assert.match(error.message, /reading the patch failed/);
		await assert.rejects(stat(join(newRun, "worktrees")));
	});
});

describe("removeWorktree", () => {
	it("removes the worktree and its branch, keeps the patch, and succeeds when called again", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record);
		const patch = await readFile(join(runDir, record.patchPath));

		await removeWorktree(workspace, record);
		await assert.rejects(stat(join(runDir, record.path)));
		assert.equal(exists(workspace, `refs/heads/${record.branch}`), false);
		assert.ok(!gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(record.branch));
		assert.deepEqual(await readFile(join(runDir, record.patchPath)), patch);
		assert.equal((await gitStatus(workspace)).clean, true);

		await removeWorktree(workspace, record);
		assert.deepEqual(await readFile(join(runDir, record.patchPath)), patch);
	});

	it("leaves a branch alone that is not the branch of a worktree", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const branch = gitIn(workspace, ["branch", "--show-current"]);
		const error = await rejection(() => removeWorktree(workspace, { ...record, branch }));
		assert.match(error.message, /is not the branch of a worktree this extension made/);
		assert.equal(exists(workspace, `refs/heads/${branch}`), true);
		await stat(join(runDir, record.path));
	});

	it("removes a directory a crash left behind when the run directory is given", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await removeWorktree(workspace, record);
		await mkdir(join(runDir, record.path), { recursive: true });
		await writeFile(join(runDir, record.path, "leftover.txt"), "left behind");
		await removeWorktree(workspace, record, runDir);
		await assert.rejects(stat(join(runDir, record.path)));
	});

	it("refuses a record whose path is not below the worktrees directory and removes nothing", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, "run.json"), "{}");
		for (const path of ["..", ".", "", "worktrees", "../elsewhere"]) {
			const error = await rejection(() => removeWorktree(workspace, { ...record, path }, runDir));
			assert.match(error.message, /is not a worktree of/);
		}
		// The refusal comes before anything is removed: the worktree, its branch, and the rest of the run are as they were.
		await stat(join(runDir, record.path));
		assert.equal(exists(workspace, `refs/heads/${record.branch}`), true);
		assert.equal(await readFile(join(runDir, "run.json"), "utf8"), "{}");
	});

	it("succeeds outside a repository, where nothing of the worktree is left", async () => {
		const workspace = await temporary();
		const record = {
			path: `worktrees/${AGENT_KEY}`,
			branch: `wf/${RUN_ID}/${AGENT_KEY}`,
			baseCommit: "0".repeat(40),
			patchPath: `worktrees/${AGENT_KEY}.patch`,
			files: [],
		};
		await removeWorktree(workspace, record);
	});

	it("tolerates a worktree directory that was removed out of band, and still deletes its branch", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record);
		const patch = await readFile(join(runDir, record.patchPath));
		// The worktree vanishes without the extension knowing, the way a crashed run leaves it.
		await rm(join(runDir, record.path), { recursive: true, force: true });

		await removeWorktree(workspace, record);

		assert.equal(exists(workspace, `refs/heads/${record.branch}`), false);
		assert.ok(!gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(record.branch));
		assert.equal(await readFile(join(runDir, record.patchPath), "utf8"), patch.toString("utf8"));
	});

	it("tolerates a branch that was deleted out of band, and removes the worktree directory of the run", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record);
		const patch = await readFile(join(runDir, record.patchPath));
		// The worktree and its branch go away without the extension knowing, but its directory is left behind.
		await rm(join(runDir, record.path), { recursive: true, force: true });
		gitIn(workspace, ["worktree", "prune"]);
		gitIn(workspace, ["branch", "-D", record.branch]);
		await mkdir(join(runDir, record.path), { recursive: true });
		await writeFile(join(runDir, record.path, "leftover.txt"), "left behind");

		await removeWorktree(workspace, record, runDir);

		// The directory the crash left behind goes, and the patch stays.
		await assert.rejects(stat(join(runDir, record.path)));
		assert.equal(exists(workspace, `refs/heads/${record.branch}`), false);
		assert.equal(await readFile(join(runDir, record.patchPath), "utf8"), patch.toString("utf8"));
	});

	it("tolerates a worktree whose directory was replaced by an ordinary one, and still deletes its branch", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record);
		const patch = await readFile(join(runDir, record.patchPath));
		// Something else put an ordinary directory where the worktree was. Git then refuses to remove
		// the worktree with words of its own, and the worktree is gone all the same.
		await rm(join(runDir, record.path), { recursive: true, force: true });
		await mkdir(join(runDir, record.path), { recursive: true });
		await writeFile(join(runDir, record.path, "stranger.txt"), "not a worktree");

		await removeWorktree(workspace, record);

		assert.ok(!gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(record.branch));
		assert.equal(exists(workspace, `refs/heads/${record.branch}`), false);
		assert.equal(await readFile(join(runDir, record.patchPath), "utf8"), patch.toString("utf8"));
	});

	it("tolerates a replaced worktree when the run directory is given, and removes the directory in its place", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record);
		const patch = await readFile(join(runDir, record.patchPath));
		// The worktree is replaced by an ordinary directory, which goes with the removal as a
		// directory a crash left behind does.
		await rm(join(runDir, record.path), { recursive: true, force: true });
		await mkdir(join(runDir, record.path), { recursive: true });
		await writeFile(join(runDir, record.path, "stranger.txt"), "not a worktree");

		await removeWorktree(workspace, record, runDir);

		await assert.rejects(stat(join(runDir, record.path)));
		assert.ok(!gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(record.branch));
		assert.equal(exists(workspace, `refs/heads/${record.branch}`), false);
		assert.equal(await readFile(join(runDir, record.patchPath), "utf8"), patch.toString("utf8"));
	});

	it("removes what is left of the worktree when the directory of the workspace is gone, instead of failing", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record, runDir);
		const patch = await readFile(join(runDir, record.patchPath));
		// The workspace is deleted while the run is still on record, so retention finds it gone.
		await rm(workspace, { recursive: true, force: true });

		await removeWorktree(workspace, record, runDir);

		// What was left goes, and the patch stays: it is all the run has to show.
		await assert.rejects(stat(join(runDir, record.path)));
		assert.deepEqual(await readFile(join(runDir, record.patchPath)), patch);
		// A second call finds nothing and is no error either.
		await removeWorktree(workspace, record, runDir);
	});

	it("answers for a workspace that was renamed by its old path, and finishes through its new path", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		const moved = `${workspace}-renamed`;
		await rename(workspace, moved);
		try {
			// The old path is gone: the directory of the worktree is removed, and nothing else can be reached.
			await removeWorktree(workspace, record, runDir);
			await assert.rejects(stat(join(runDir, record.path)));
			// The repository is still there under its new name, with the registration and the branch.
			assert.equal(exists(moved, `refs/heads/${record.branch}`), true);
			await removeWorktree(moved, record, runDir);
			assert.equal(exists(moved, `refs/heads/${record.branch}`), false);
			assert.ok(!gitIn(moved, ["worktree", "list", "--porcelain"]).includes(record.branch));
		} finally {
			await rename(moved, workspace);
		}
	});

	it("takes the registration of the run's own worktree away alone, and leaves the worktrees of the user registered", async () => {
		const { workspace, runDir } = await setup();
		// A worktree of the user on a volume that is not mounted right now: git lists it as prunable.
		const volume = await temporary();
		gitIn(workspace, ["worktree", "add", "-q", "-b", "user-branch", join(volume, "wt"), "HEAD"]);
		await rm(volume, { recursive: true, force: true });
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record, runDir);
		await rm(join(runDir, record.path), { recursive: true, force: true });

		await removeWorktree(workspace, record);

		// A prune of the repository would have taken the registration of the user's worktree with it.
		const listed = gitIn(workspace, ["worktree", "list", "--porcelain"]);
		assert.ok(listed.includes("refs/heads/user-branch"));
		assert.ok(!listed.includes(record.branch));
		assert.equal(exists(workspace, "refs/heads/user-branch"), true);
		assert.equal(exists(workspace, `refs/heads/${record.branch}`), false);
	});

	it("surfaces the refusal of git for a replaced worktree that holds a .git file, instead of pruning it", async () => {
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record);
		// Something else replaced the worktree with a directory that holds a `.git` file that is not
		// one. To git the worktree is still there, and it refuses to remove it; a prune would not take
		// the registration away either, so the refusal is a real one and is not swallowed.
		await rm(join(runDir, record.path), { recursive: true, force: true });
		await mkdir(join(runDir, record.path), { recursive: true });
		await writeFile(join(runDir, record.path, ".git"), "gitdir: /nonexistent\n");

		const error = await rejection(() => removeWorktree(workspace, record));

		assert.match(error.message, /removing the worktree failed/);
		// Nothing was pruned behind the refusal: the registration, the directory, and the branch remain.
		assert.ok(gitIn(workspace, ["worktree", "list", "--porcelain"]).includes(record.branch));
		await stat(join(runDir, record.path));
		assert.equal(exists(workspace, `refs/heads/${record.branch}`), true);
	});

	it("reports a worktree that is there and valid, but cannot be removed", async () => {
		// Root removes directories of a read-only parent regardless, so the case cannot be made there.
		if (typeof process.getuid === "function" && process.getuid() === 0) {
			return;
		}
		const { workspace, runDir } = await setup();
		const record = await allocateWorktree({ workspace, runDir, runId: RUN_ID, agentKey: AGENT_KEY });
		await writeFile(join(runDir, record.path, "base.txt"), "changed\n");
		await capturePatch(workspace, record);
		const worktrees = join(runDir, "worktrees");
		await chmod(worktrees, 0o500);
		try {
			const error = await rejection(() => removeWorktree(workspace, record, runDir));
			assert.match(error.message, /removing the worktree failed/);
			// The refusal is real: the directory git could not take away stays, and so does the branch.
			await stat(join(runDir, record.path));
			assert.equal(exists(workspace, `refs/heads/${record.branch}`), true);
		} finally {
			await chmod(worktrees, 0o700);
		}
	});
});
