import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";

import {
	answersDir,
	artifactsDir,
	askDirPath,
	asksDir,
	compiledPath,
	draftPath,
	draftsDir,
	effectivePath,
	fillsDir,
	journalPath,
	notesDir,
	originalPath,
	projectDir,
	projectKey,
	questionsDir,
	runDirPath,
	runJsonPath,
	runsDir,
	savedDirs,
	sessionsDir,
	usageLedgerPath,
	workflowRoot,
	worktreesDir,
} from "../store/paths.ts";

describe("projectKey", () => {
	it("replaces every character outside letters, digits, dots, and hyphens with a hyphen", () => {
		assert.equal(projectKey("/Users/ning/Developer/ningh123/pi-workflow"), "-Users-ning-Developer-ningh123-pi-workflow-836bd940");
		assert.equal(projectKey("/a/b c"), "-a-b-c-626844bb");
		assert.equal(projectKey("/a/é"), "-a---9d1e07e1");
	});

	it("keeps dots, as a version number in a path shows", () => {
		assert.equal(projectKey("/srv/app.v2"), "-srv-app.v2-0bb502dd");
	});

	it("ends with the first eight hex characters of the sha256 of the path", () => {
		const cwd = "/Users/ning/Developer/ningh123/pi-workflow";
		const digest = createHash("sha256").update(cwd, "utf8").digest("hex");
		assert.equal(projectKey(cwd), `-Users-ning-Developer-ningh123-pi-workflow-${digest.slice(0, 8)}`);
	});

	it("tells apart two paths that sanitize alike", () => {
		assert.equal(projectKey("/a/b c"), "-a-b-c-626844bb");
		assert.equal(projectKey("/a/b-c"), "-a-b-c-693a1a8d");
		assert.notEqual(projectKey("/a/b c"), projectKey("/a/b-c"));
	});

	it("is the same for the same path and never empty", () => {
		assert.equal(projectKey("/x"), "-x-b3d1db31");
		assert.equal(projectKey(""), "-e3b0c442");
		assert.match(projectKey(""), /^.*-[0-9a-f]{8}$/);
	});

	it("keeps a key far below the longest directory name when the path is long", () => {
		const key = projectKey(`/${"d".repeat(390)}/pi-workflow`);
		assert.equal(key.length, 209);
		assert.ok(key.endsWith("-pi-workflow-64d7526e"), key);
	});

	it("tells apart two long paths that differ only where the key no longer keeps the text", () => {
		const first = projectKey(`/${"d".repeat(390)}/pi-workflow`);
		const second = projectKey(`/x${"d".repeat(389)}/pi-workflow`);
		assert.equal(first.slice(0, -9), second.slice(0, -9));
		assert.notEqual(first, second);
	});
});

describe("workflowRoot", () => {
	it("puts the data under the agent directory by default, in subflow", () => {
		assert.equal(workflowRoot("/agents/ning", ""), join("/agents/ning", "subflow"));
	});

	it("makes the storage directory the root when the setting is not empty", () => {
		assert.equal(workflowRoot("/agents/ning", "/data/workflow"), "/data/workflow");
	});

	it("reads a storage directory that starts with ~ as under the home directory", () => {
		assert.equal(workflowRoot("/agents/ning", "~/subflow-data", { home: "/home/ning" }), join("/home/ning", "subflow-data"));
		assert.equal(workflowRoot("/agents/ning", "~", { home: "/home/ning" }), "/home/ning");
		// A home directory that ends with a separator of its own does not put two in the root.
		assert.equal(
			workflowRoot("/agents/ning", "~/data/workflow", { home: "/home/ning/" }),
			join("/home/ning", "data", "workflow"),
		);
	});

	it("reads the home directory of the process when it is given none", () => {
		assert.equal(workflowRoot("/agents/ning", "~/subflow-data"), join(homedir(), "subflow-data"));
		assert.equal(workflowRoot("/agents/ning", "~"), homedir());
	});

	it("leaves alone a ~ that does not stand for the home directory: one of another user, or one inside a path", () => {
		assert.equal(workflowRoot("/agents/ning", "~other/data", { home: "/home/ning" }), "~other/data");
		assert.equal(workflowRoot("/agents/ning", "~subflow-data", { home: "/home/ning" }), "~subflow-data");
		assert.equal(workflowRoot("/agents/ning", "/data/~x", { home: "/home/ning" }), "/data/~x");
		assert.equal(workflowRoot("/agents/ning", "work/~/x", { home: "/home/ning" }), "work/~/x");
	});

	it("puts the usage ledger directly under the root", () => {
		assert.equal(usageLedgerPath(workflowRoot("/agents/ning", "")), join("/agents/ning", "subflow", "usage.jsonl"));
		assert.equal(usageLedgerPath("/data/workflow"), join("/data/workflow", "usage.jsonl"));
	});
});

describe("projectDir, runsDir, runDirPath, and draftsDir", () => {
	it("lays a project out as projects/<key>, with runs and drafts beside each other", () => {
		const root = workflowRoot("/agents/ning", "");
		const project = projectDir(root, "key-1");
		assert.equal(project, join("/agents/ning", "subflow", "projects", "key-1"));
		assert.equal(runsDir(project), join(project, "runs"));
		assert.equal(draftsDir(project), join(project, "drafts"));
		assert.equal(runDirPath(runsDir(project), "wf-0123456789ab"), join(project, "runs", "wf-0123456789ab"));
	});

	it("builds the tree of a workspace from its path", () => {
		const cwd = "/work/proj";
		const project = projectDir(workflowRoot("/agents/ning", ""), projectKey(cwd));
		const runDir = runDirPath(runsDir(project), "wf-0123456789ab");
		assert.equal(project, join("/agents/ning", "subflow", "projects", projectKey(cwd)));
		assert.equal(runDir, join(project, "runs", "wf-0123456789ab"));
		assert.equal(askDirPath(runDir, "ask-3"), join(runDir, "asks", "ask-3"));
	});

	it("refuses a path given where the project key belongs", () => {
		assert.throws(() => projectDir("/root", "/work/proj"), /project key/);
		assert.throws(() => projectDir("/root", ""), /project key/);
	});
});

describe("run files and run directories", () => {
	it("names every file and subdirectory of the run layout, each exactly once", () => {
		const runDir = "/root/projects/key/runs/wf-1";
		const relativePaths = [
			runJsonPath,
			journalPath,
			originalPath,
			effectivePath,
			compiledPath,
			fillsDir,
			asksDir,
			sessionsDir,
			worktreesDir,
			artifactsDir,
			questionsDir,
			answersDir,
			notesDir,
		].map((pathOf) => relative(runDir, pathOf(runDir)));
		assert.deepEqual([...relativePaths].sort(), [
			"answers",
			"artifacts",
			"asks",
			"compiled.json",
			"effective.ts",
			"fills",
			"journal.jsonl",
			"notes",
			"original.ts",
			"questions",
			"run.json",
			"sessions",
			"worktrees",
		]);
	});

	it("puts every file and subdirectory directly in the run directory", () => {
		const runDir = join("/root", "runs", "wf-1");
		assert.equal(runJsonPath(runDir), join(runDir, "run.json"));
		assert.equal(journalPath(runDir), join(runDir, "journal.jsonl"));
		assert.equal(originalPath(runDir), join(runDir, "original.ts"));
		assert.equal(effectivePath(runDir), join(runDir, "effective.ts"));
		assert.equal(compiledPath(runDir), join(runDir, "compiled.json"));
		assert.equal(askDirPath(runDir, "ask-3"), join(runDir, "asks", "ask-3"));
	});

	it("refuses a run id or an ask id that is not a single name", () => {
		for (const id of ["", ".", "..", "../other", "/etc", "a/b", "a\\b", "a\0b"]) {
			assert.throws(() => runDirPath("/root/runs", id), /run id/, JSON.stringify(id));
			assert.throws(() => askDirPath("/root/runs/wf-1", id), /ask id/, JSON.stringify(id));
		}
	});

	it("accepts an id with dots, underscores, and hyphens", () => {
		assert.equal(runDirPath("/root/runs", "wf-1.2_x"), join("/root", "runs", "wf-1.2_x"));
	});
});

describe("savedDirs", () => {
	it("looks for saved workflows in .pi/subflows of the project first and then in subflows of the agent directory", () => {
		assert.deepEqual(savedDirs("/work/proj", "/agents/ning"), [
			join("/work/proj", ".pi", "subflows"),
			join("/agents/ning", "subflows"),
		]);
	});
});

describe("draftPath", () => {
	it("keeps letters, digits, dots, underscores, and hyphens in the slug of the name", () => {
		assert.equal(draftPath("/drafts", "pr-review_v2.1", "wf-1"), join("/drafts", "pr-review_v2.1-wf-1.workflow.ts"));
	});

	it("turns every other character into a hyphen", () => {
		assert.equal(draftPath("/drafts", "Fix: the tests", "wf-1"), join("/drafts", "Fix--the-tests-wf-1.workflow.ts"));
	});

	it("stops the slug at 40 characters", () => {
		assert.equal(draftPath("/drafts", "x".repeat(60), "wf-1"), join("/drafts", `${"x".repeat(40)}-wf-1.workflow.ts`));
	});

	it("does not start the file name with a character that hides it or reads as an option", () => {
		assert.equal(draftPath("/drafts", ".hidden plan", "wf-1"), join("/drafts", "hidden-plan-wf-1.workflow.ts"));
		assert.equal(draftPath("/drafts", "- plan", "wf-1"), join("/drafts", "plan-wf-1.workflow.ts"));
	});

	it("calls a draft workflow when its name has no letter or digit", () => {
		assert.equal(draftPath("/drafts", "审查", "wf-1"), join("/drafts", "workflow-wf-1.workflow.ts"));
		assert.equal(draftPath("/drafts", "", "wf-1"), join("/drafts", "workflow-wf-1.workflow.ts"));
	});

	it("refuses an id that is not a single name", () => {
		assert.throws(() => draftPath("/drafts", "name", "../../elsewhere"), /draft id/);
		assert.throws(() => draftPath("/drafts", "name", ""), /draft id/);
	});
});
