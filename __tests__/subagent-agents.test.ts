import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
	AGENT_NAME_PATTERN,
	discoverAgentDefinition,
	isInvalidAgentDefinition,
	loadAgentDefinitions,
	parseAgentDefinition,
	validateAgentDefinition,
} from "../subagent/agents.ts";

/** The environment variable pi reads its agent directory from. */
const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

/** The frontmatter of a definition that can be used, without the fields that are optional. */
const VALID_FRONTMATTER = "version: 1\nname: reviewer\ndescription: Reviews a diff for defects";

const BODY = "You review diffs and report only defects that a change introduced.\n";

const directories: string[] = [];
const savedAgentDir = process.env[AGENT_DIR_VARIABLE];

// Every test starts with an agent directory of its own, so none can read the definitions of the user who runs the tests.
before(async () => {
	await withAgentDir();
});

after(async () => {
	restoreAgentDir();
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-"));
	directories.push(dir);
	return dir;
}

/** The text of a definition file. */
function definition(frontmatter: string, body = BODY): string {
	return `---\n${frontmatter}\n---\n\n${body}`;
}

/** Writes a text to a path, creating the directories on the way. */
async function write(path: string, text: string): Promise<string> {
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, text, "utf8");
	return path;
}

/** Points pi's agent directory at a temporary directory so that the user's own definitions are never read. */
async function withAgentDir(): Promise<string> {
	const agentDir = join(await temporary(), "agent");
	process.env[AGENT_DIR_VARIABLE] = agentDir;
	return agentDir;
}

function restoreAgentDir(): void {
	if (savedAgentDir === undefined) {
		delete process.env[AGENT_DIR_VARIABLE];
	} else {
		process.env[AGENT_DIR_VARIABLE] = savedAgentDir;
	}
}

describe("discoverAgentDefinition", () => {
	it("reads the definition of a trusted project from the agents folder of its pi folder", async () => {
		await withAgentDir();
		const project = await temporary();
		const path = await write(join(project, ".pi", "agents", "reviewer.md"), definition(VALID_FRONTMATTER));

		const found = discoverAgentDefinition("reviewer", project, true);

		assert.deepEqual(found, {
			name: "reviewer",
			description: "Reviews a diff for defects",
			systemPrompt: BODY.trim(),
			path,
			scope: "project",
		});
	});

	it("reads the definition of an untrusted project only from the user's agents folder", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(join(project, ".pi", "agents", "reviewer.md"), definition(`${VALID_FRONTMATTER}\nmodel: project/model`));
		const path = await write(join(agentDir, "agents", "reviewer.md"), definition(`${VALID_FRONTMATTER}\nmodel: user/model`));

		const found = discoverAgentDefinition("reviewer", project, false);

		assert.equal(found?.model, "user/model");
		assert.equal(found?.path, path);
		assert.equal(found?.scope, "user");
	});

	it("lets the definition of a trusted project win over the user's definition of the same name", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(join(agentDir, "agents", "reviewer.md"), definition(`${VALID_FRONTMATTER}\nmodel: user/model`));
		await write(join(project, ".pi", "agents", "reviewer.md"), definition(`${VALID_FRONTMATTER}\nmodel: project/model`));

		assert.equal(discoverAgentDefinition("reviewer", project, true)?.model, "project/model");
	});

	it("applies every field of the frontmatter and keeps the body as the system prompt", async () => {
		await withAgentDir();
		const project = await temporary();
		const path = await write(
			join(project, ".pi", "agents", "reviewer.md"),
			definition(
				[
					VALID_FRONTMATTER,
					"whenToUse: Before a branch is merged",
					"tools: read, grep , bash,read",
					"model: provider/model",
					"thinking: high",
					"mcp: true",
					"maxToolCalls: 0",
					"context: fork",
					"label: Diff reader",
					"worktree: true",
				].join("\n"),
			),
		);

		assert.deepEqual(discoverAgentDefinition("reviewer", project, true), {
			name: "reviewer",
			description: "Reviews a diff for defects",
			whenToUse: "Before a branch is merged",
			tools: ["read", "grep", "bash"],
			model: "provider/model",
			thinking: "high",
			mcp: true,
			maxToolCalls: 0,
			context: "fork",
			label: "Diff reader",
			systemPrompt: BODY.trim(),
			path,
			scope: "project",
		});
	});

	it("reads a file whose lines end with a carriage return and a line feed", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(
			join(agentDir, "agents", "reviewer.md"),
			`---\r\n${VALID_FRONTMATTER.replaceAll("\n", "\r\n")}\r\n---\r\n\r\n${BODY}`,
		);

		const found = discoverAgentDefinition("reviewer", project, false);

		assert.equal(found?.name, "reviewer");
		assert.equal(found?.systemPrompt, BODY.trim());
	});

	it("counts a symbolic link to a definition file as a file of the directory", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		const target = await write(join(project, "elsewhere", "the-definition.md"), definition(VALID_FRONTMATTER));
		await mkdir(join(agentDir, "agents"), { recursive: true });
		await symlink(target, join(agentDir, "agents", "reviewer.md"));

		assert.equal(discoverAgentDefinition("reviewer", project, true)?.path, join(agentDir, "agents", "reviewer.md"));
	});

	it("returns undefined when no file has the name in either location", async () => {
		await withAgentDir();
		const project = await temporary();

		assert.equal(discoverAgentDefinition("reviewer", project, true), undefined);
	});

	it("returns undefined for a name that cannot be a file name, without looking for a file", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(join(agentDir, "agents", "reviewer.md"), definition(VALID_FRONTMATTER));
		await write(join(agentDir, "agents", "Reviewer.md"), definition(VALID_FRONTMATTER));

		const refused = [
			"Reviewer",
			"../reviewer",
			"reviewer/../../agent/reviewer",
			"",
			"-reviewer",
			"reviewer ",
			"révisé",
			"a".repeat(65),
		];
		for (const name of refused) {
			assert.equal(discoverAgentDefinition(name, project, true), undefined, JSON.stringify(name));
		}
		assert.equal(AGENT_NAME_PATTERN.test("a".repeat(64)), true);
	});

	it("does not use a file whose name does not match its name field, and falls through to the user's file", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(
			join(project, ".pi", "agents", "reviewer.md"),
			definition(VALID_FRONTMATTER.replace("name: reviewer", "name: judge")),
		);
		await write(join(agentDir, "agents", "reviewer.md"), definition(`${VALID_FRONTMATTER}\nmodel: user/model`));

		const found = discoverAgentDefinition("reviewer", project, true);

		assert.equal(found?.model, "user/model");
		assert.equal(found?.scope, "user");
	});

	it("returns undefined when the only file of the name cannot be used", async () => {
		await withAgentDir();
		const project = await temporary();
		await write(join(project, ".pi", "agents", "reviewer.md"), definition(VALID_FRONTMATTER.replace("version: 1", "version: 2")));

		assert.equal(discoverAgentDefinition("reviewer", project, true), undefined);
	});
});

describe("parseAgentDefinition", () => {
	it("returns the definition with the path and the scope it was given", () => {
		const path = "/agents/reviewer.md";

		const entry = parseAgentDefinition(definition(VALID_FRONTMATTER), "reviewer", path, "user");

		assert.ok(!isInvalidAgentDefinition(entry));
		assert.equal(entry.path, path);
		assert.equal(entry.scope, "user");
		assert.equal(entry.systemPrompt, BODY.trim());
	});

	it("keeps an empty body as an empty system prompt", () => {
		const entry = parseAgentDefinition(`---\n${VALID_FRONTMATTER}\n---\n`, "reviewer", "/agents/reviewer.md", "user");

		assert.ok(!isInvalidAgentDefinition(entry));
		assert.equal(entry.systemPrompt, "");
	});

	it("drops a field that holds only blanks, so it takes the value of the run", () => {
		const entry = parseAgentDefinition(definition(`${VALID_FRONTMATTER}\nmodel: "  "\nthinking: ""`), "reviewer", "/p", "user");

		assert.ok(!isInvalidAgentDefinition(entry));
		assert.equal("model" in entry, false);
		assert.equal("thinking" in entry, false);
	});

	it("drops a tools list that names no tool", () => {
		const entry = parseAgentDefinition(definition(`${VALID_FRONTMATTER}\ntools: " , "`), "reviewer", "/p", "user");

		assert.ok(!isInvalidAgentDefinition(entry));
		assert.equal("tools" in entry, false);
	});

	it("takes an empty list as no tool at all, which is not the list of the settings", () => {
		for (const line of ["tools: []", "tools: [ ]"]) {
			const entry = parseAgentDefinition(definition(`${VALID_FRONTMATTER}\n${line}`), "reviewer", "/p", "user");

			assert.ok(!isInvalidAgentDefinition(entry), line);
			assert.deepEqual(entry.tools, [], line);
		}
	});

	it("refuses an entry of the tools list that starts with + or -, in one line that names the entry, because pi then refuses to start every subagent", () => {
		const cases: Array<[string, string]> = [
			["tools: read, +bash", '"+bash"'],
			["tools: read,grep,-bash", '"-bash"'],
			["tools: +mcp__docs__*", '"+mcp__docs__*"'],
		];
		for (const [line, named] of cases) {
			const entry = parseAgentDefinition(definition(`${VALID_FRONTMATTER}\n${line}`), "reviewer", "/p", "user");

			assert.ok(isInvalidAgentDefinition(entry), line);
			assert.equal(entry.reason.includes("\n"), false, line);
			assert.equal(
				entry.reason,
				`\`tools\` names the entry ${named}, which starts with \`+\` or \`-\`; pi refuses to start a subagent whose tool list mixes such entries with plain names, so name every tool plain.`,
				line,
			);
		}
		assert.equal(
			validateAgentDefinition({ version: 1, name: "reviewer", description: "Reviews a diff", tools: "read, +bash" }, "reviewer"),
			'`tools` names the entry "+bash", which starts with `+` or `-`; pi refuses to start a subagent whose tool list mixes such entries with plain names, so name every tool plain.',
		);
	});

	it("reports a file without frontmatter, because its version is missing", () => {
		const entry = parseAgentDefinition("Just a body.\n", "reviewer", "/p", "user");

		assert.ok(isInvalidAgentDefinition(entry));
		assert.equal(entry.reason, "`version` is missing; it must be `1`.");
		assert.equal(entry.name, "reviewer");
	});

	it("reports an unknown version, including one written as text", () => {
		for (const version of ["version: 2", "version: 0", 'version: "1"', "version: latest"]) {
			const entry = parseAgentDefinition(definition(VALID_FRONTMATTER.replace("version: 1", version)), "reviewer", "/p", "user");
			assert.ok(isInvalidAgentDefinition(entry), version);
			assert.match(entry.reason, /^`version` is .*; only `1` is known\.$/, version);
		}
	});

	it("reports a name that is missing, that breaks the pattern, or that is not the file name", () => {
		const missing = parseAgentDefinition(definition(VALID_FRONTMATTER.replace("name: reviewer", "")), "reviewer", "/p", "user");
		assert.ok(isInvalidAgentDefinition(missing));
		assert.equal(missing.reason, "`name` is missing; it must be the name of the agent.");

		const upper = parseAgentDefinition(
			definition(VALID_FRONTMATTER.replace("name: reviewer", "name: Reviewer")),
			"Reviewer",
			"/p",
			"user",
		);
		assert.ok(isInvalidAgentDefinition(upper));
		assert.equal(
			upper.reason,
			'`name` is "Reviewer"; it must start with a lower-case letter or a digit, use only lower-case letters, digits, `.`, `_`, and `-`, and be at most 64 characters.',
		);

		const mismatched = parseAgentDefinition(definition(VALID_FRONTMATTER), "judge", "/p", "user");
		assert.ok(isInvalidAgentDefinition(mismatched));
		assert.equal(mismatched.reason, '`name` is "reviewer", but the file is named "judge.md".');
	});

	it("reports a description that is missing or empty", () => {
		const missing = parseAgentDefinition(
			definition(VALID_FRONTMATTER.replace(/^description:.*$/m, "")),
			"reviewer",
			"/p",
			"user",
		);
		assert.ok(isInvalidAgentDefinition(missing));
		assert.equal(missing.reason, "`description` is missing; it must say in one paragraph what the agent does.");

		const empty = parseAgentDefinition(
			definition(VALID_FRONTMATTER.replace(/^description:.*$/m, 'description: "  "')),
			"reviewer",
			"/p",
			"user",
		);
		assert.ok(isInvalidAgentDefinition(empty));
		assert.equal(empty.reason, "`description` is empty; it must say in one paragraph what the agent does.");
	});

	it("reports a field of the wrong type and names the field, what it was given, and what it must be", () => {
		const cases: Array<[string, string, string]> = [
			["whenToUse: [a, b]", "`whenToUse`", "a string"],
			["model: 42", "`model`", "a string"],
			["model:", "`model`", "a string"],
			["thinking: [high]", "`thinking`", "a string"],
			[
				"tools: [read, grep]",
				"`tools`",
				"a comma-separated list of tool names, such as `read, grep`, or `[]` for no tool at all",
			],
			["tools: 42", "`tools`", "a comma-separated list of tool names, such as `read, grep`, or `[]` for no tool at all"],
			["tools: [read]", "`tools`", "a comma-separated list of tool names, such as `read, grep`, or `[]` for no tool at all"],
			["mcp: yes", "`mcp`", "true or false"],
			['mcp: "true"', "`mcp`", "true or false"],
			["maxToolCalls: -1", "`maxToolCalls`", "a whole number of tool calls, 0 or more"],
			["maxToolCalls: 1.5", "`maxToolCalls`", "a whole number of tool calls, 0 or more"],
			['maxToolCalls: "5"', "`maxToolCalls`", "a whole number of tool calls, 0 or more"],
			["context: inherit", "`context`", "`fresh` or `fork`"],
			["context: [fork]", "`context`", "`fresh` or `fork`"],
			["label: 42", "`label`", "a text of 1 to 40 characters"],
			["label: ''", "`label`", "a text of 1 to 40 characters"],
			["label: xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "`label`", "a text of 1 to 40 characters"],
		];
		for (const [line, field, expected] of cases) {
			const entry = parseAgentDefinition(definition(`${VALID_FRONTMATTER}\n${line}`), "reviewer", "/p", "user");
			assert.ok(isInvalidAgentDefinition(entry), line);
			assert.equal(entry.reason.startsWith(`${field} must be ${expected}; `), true, `${line} -> ${entry.reason}`);
			assert.equal(entry.reason.endsWith(" was given."), true, `${line} -> ${entry.reason}`);
		}
	});

	it("reports only the first field that is wrong, in the order of the frontmatter rules", () => {
		const entry = parseAgentDefinition(
			definition("version: 3\nname: Reviewer\ndescription: ok\nmodel: 42"),
			"judge",
			"/p",
			"user",
		);

		assert.ok(isInvalidAgentDefinition(entry));
		assert.equal(entry.reason, "`version` is 3; only `1` is known.");
	});

	it("reads a version written as 1.0, which YAML reads as the number 1", () => {
		const entry = parseAgentDefinition(
			definition(VALID_FRONTMATTER.replace("version: 1", "version: 1.0")),
			"reviewer",
			"/p",
			"user",
		);

		assert.ok(!isInvalidAgentDefinition(entry));
	});

	it("reports frontmatter that is not valid YAML, with the first line of the parser's message", () => {
		const entry = parseAgentDefinition("---\nname: [reviewer\n---\nbody", "reviewer", "/p", "user");

		assert.ok(isInvalidAgentDefinition(entry));
		assert.match(
			entry.reason,
			/^the frontmatter is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a \] at line 1, column \d+:$/,
		);
	});

	it("reports frontmatter that is not a list of fields", () => {
		for (const text of ["---\n- a\n- b\n---\nbody", "---\njust a word\n---\nbody"]) {
			const entry = parseAgentDefinition(text, "reviewer", "/p", "user");
			assert.ok(isInvalidAgentDefinition(entry), text);
			assert.equal(entry.reason, "the frontmatter must be a list of `field: value` lines.");
		}
	});
});

describe("validateAgentDefinition", () => {
	it("returns undefined for fields that are all well formed", () => {
		assert.equal(
			validateAgentDefinition(
				{
					version: 1,
					name: "reviewer",
					description: "Reviews a diff",
					whenToUse: "Before a merge",
					tools: "read",
					model: "m",
					thinking: "high",
					mcp: false,
					maxToolCalls: 0,
				},
				"reviewer",
			),
			undefined,
		);
	});

	it("returns the reason of the first field that is not well formed", () => {
		assert.equal(
			validateAgentDefinition({ version: 1, name: "reviewer" }, "reviewer"),
			"`description` is missing; it must say in one paragraph what the agent does.",
		);
		assert.equal(
			validateAgentDefinition({ version: 1, name: "reviewer", description: "ok" }, "judge"),
			'`name` is "reviewer", but the file is named "judge.md".',
		);
	});
});

describe("loadAgentDefinitions", () => {
	it("returns nothing when neither directory exists", async () => {
		await withAgentDir();
		const project = await temporary();

		assert.deepEqual(loadAgentDefinitions(project, true), []);
		assert.deepEqual(loadAgentDefinitions(project, false), []);
	});

	it("lists the definitions of a trusted project by name, then those of the user by name, each with its path and scope", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		const implementer = await write(
			join(project, ".pi", "agents", "implementer.md"),
			definition(VALID_FRONTMATTER.replace("reviewer", "implementer")),
		);
		const judge = await write(
			join(project, ".pi", "agents", "judge.md"),
			definition(VALID_FRONTMATTER.replace("reviewer", "judge")),
		);
		const explorer = await write(
			join(agentDir, "agents", "explorer.md"),
			definition(VALID_FRONTMATTER.replace("reviewer", "explorer")),
		);
		const reviewer = await write(join(agentDir, "agents", "reviewer.md"), definition(VALID_FRONTMATTER));

		const entries = loadAgentDefinitions(project, true);

		assert.deepEqual(
			entries.map((entry) => [entry.name, entry.scope, entry.path]),
			[
				["implementer", "project", implementer],
				["judge", "project", judge],
				["explorer", "user", explorer],
				["reviewer", "user", reviewer],
			],
		);
		assert.equal(
			entries.every((entry) => !isInvalidAgentDefinition(entry)),
			true,
		);
	});

	it("leaves the project out when the project is not trusted", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(
			join(project, ".pi", "agents", "implementer.md"),
			definition(VALID_FRONTMATTER.replace("reviewer", "implementer")),
		);
		await write(join(agentDir, "agents", "reviewer.md"), definition(VALID_FRONTMATTER));

		const entries = loadAgentDefinitions(project, false);

		assert.deepEqual(
			entries.map((entry) => entry.name),
			["reviewer"],
		);
	});

	it("lists a file that cannot be used with its name, scope, and reason, instead of leaving it out", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		const mismatched = await write(
			join(project, ".pi", "agents", "reviewer.md"),
			definition(VALID_FRONTMATTER.replace("name: reviewer", "name: judge")),
		);
		await write(join(agentDir, "agents", "broken.md"), "no frontmatter here\n");

		const entries = loadAgentDefinitions(project, true);

		assert.equal(entries.length, 2);
		const [projectEntry, userEntry] = entries;
		assert.ok(isInvalidAgentDefinition(projectEntry));
		assert.equal(projectEntry.path, mismatched);
		assert.equal(projectEntry.name, "reviewer");
		assert.equal(projectEntry.scope, "project");
		assert.equal(projectEntry.reason, '`name` is "judge", but the file is named "reviewer.md".');
		assert.ok(isInvalidAgentDefinition(userEntry));
		assert.equal(userEntry.name, "broken");
		assert.equal(userEntry.scope, "user");
		assert.equal(userEntry.reason, "`version` is missing; it must be `1`.");
	});

	it("reads only files that end in .md", async () => {
		const agentDir = await withAgentDir();
		const project = await temporary();
		await write(join(agentDir, "agents", "reviewer.md"), definition(VALID_FRONTMATTER));
		await write(join(agentDir, "agents", "notes.txt"), definition(VALID_FRONTMATTER));
		await write(join(agentDir, "agents", "reviewer.md.bak"), definition(VALID_FRONTMATTER));
		await mkdir(join(agentDir, "agents", "folder.md"), { recursive: true });

		assert.deepEqual(
			loadAgentDefinitions(project, false).map((entry) => entry.name),
			["reviewer"],
		);
	});

	it("returns nothing for a working directory that does not exist", async () => {
		await withAgentDir();
		const project = await temporary();

		assert.deepEqual(loadAgentDefinitions(join(project, "does-not-exist"), true), []);
	});

	it("does not throw when a definitions directory cannot be listed, and leaves it out", async (context) => {
		// Root reads a directory whatever its permissions, so the refusal cannot be produced there.
		if (process.getuid?.() === 0) {
			context.skip("the tests run as root, which may list any directory");
			return;
		}
		const agentDir = await withAgentDir();
		const project = await temporary();
		const locked = join(agentDir, "agents");
		await write(join(locked, "reviewer.md"), definition(VALID_FRONTMATTER));
		await chmod(locked, 0o000);
		try {
			assert.deepEqual(loadAgentDefinitions(project, false), []);
			assert.equal(discoverAgentDefinition("reviewer", project, false), undefined);
		} finally {
			await chmod(locked, 0o700);
		}
	});
});
