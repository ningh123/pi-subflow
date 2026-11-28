import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { compileScript } from "../compiler/index.ts";
import type { SavedArg, SavedMetadata } from "../compiler/types.ts";
import { savedDirs } from "../store/paths.ts";
import {
	findSavedWorkflow,
	isDamagedSavedWorkflow,
	listSavedWorkflows,
	listSavedWorkflowsSync,
	parseSavedWorkflow,
	type SavedWorkflow,
	type SavedWorkflowEntry,
	saveWorkflow,
	validateSavedArgs,
} from "../store/saved.ts";

/** A script that compiles. */
const SCRIPT = 'phase("One")\nlog("Reviewing.");\nawait world.run("ls");\n';

/** The metadata block of the saved workflow format, with every field an argument can have. */
const BLOCK = [
	'{ "name": "pr-review", "description": "Reviews a pull request.", "whenToUse": "When asked to review a PR.",',
	'  "args": { "pr": { "type": "string", "required": true, "description": "The PR number" }, "deep": { "type": "boolean", "default": true } } }',
].join("\n");

/** What the tests of validating declare: an argument of every type, with every field. */
const VALIDATED: SavedMetadata = {
	name: "pr-review",
	description: "",
	args: {
		pr: { type: "string", required: true },
		count: { type: "number", default: 3 },
		deep: { type: "boolean" },
		cfg: { type: "json", default: { deep: true } },
	},
};

/** What the block above declares, as the store reads it. */
const DECLARED: SavedMetadata = {
	name: "pr-review",
	description: "Reviews a pull request.",
	whenToUse: "When asked to review a PR.",
	args: {
		pr: { type: "string", description: "The PR number", required: true },
		deep: { type: "boolean", default: true },
	},
};

/** The arguments the tests of validating and of saving declare: one of every kind of field. */
const ARGS: Record<string, SavedArg> = {
	pr: { type: "string", required: true, description: "The PR number" },
	deep: { type: "boolean", default: true },
};

const directories: string[] = [];

after(async () => {
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary workspace and agent directory; neither directory of saved workflows is made. */
async function places(): Promise<{ cwd: string; agentDir: string; project: string; global: string }> {
	const root = await mkdtemp(join(tmpdir(), "pi-subflow-saved-"));
	directories.push(root);
	const cwd = join(root, "work", "proj");
	const agentDir = join(root, "agent");
	await mkdir(cwd, { recursive: true });
	await mkdir(agentDir, { recursive: true });
	const [project, global] = savedDirs(cwd, agentDir);
	return { cwd, agentDir, project, global };
}

/** The text of a saved workflow file: the metadata block, a blank line, and a script. */
function saved(json: string, script = SCRIPT): string {
	return `/* pi-subflow\n${json}\n*/\n\n${script}`;
}

/** Puts a file by hand into a directory of saved workflows, which is made when it is not there. */
async function put(dir: string, file: string, text: string): Promise<string> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, file);
	await writeFile(path, text);
	return path;
}

/** A value that cannot be written as JSON. */
function circular(): unknown {
	const loop: Record<string, unknown> = {};
	loop.self = loop;
	return loop;
}

/** The workflow a file holds; the assertion says that none was found, or that the file is damaged and why, instead. */
function workflowOf(entry: SavedWorkflowEntry | undefined): SavedWorkflow {
	assert.ok(entry !== undefined, "no saved workflow was found");
	if (isDamagedSavedWorkflow(entry)) assert.fail(`the file is damaged: ${entry.reason}`);
	return entry;
}

/** The arguments `validateSavedArgs` fills in when everything is right; the assertion says what was wrong instead. */
function validated(values: unknown, metadata: SavedMetadata = VALIDATED): Record<string, unknown> {
	const result = validateSavedArgs(metadata, values);
	assert.ok(result.ok, `the arguments were refused: ${JSON.stringify(result.ok ? undefined : result.problems)}`);
	return result.args;
}

/** The problems `validateSavedArgs` returns when something is wrong; the assertion says what was accepted instead. */
function refused(values: unknown, metadata: SavedMetadata = VALIDATED): string[] {
	const result = validateSavedArgs(metadata, values);
	assert.ok(!result.ok, `the arguments were accepted as ${JSON.stringify(result.ok ? result.args : undefined)}`);
	return result.problems;
}

describe("parseSavedWorkflow", () => {
	it("reads what the metadata block declares, and names the file and its scope", async () => {
		const { project } = await places();
		const path = await put(project, "pr-review.workflow.ts", saved(BLOCK));
		const entry = await parseSavedWorkflow(path, "project");
		assert.equal(isDamagedSavedWorkflow(entry), false);
		assert.deepEqual(entry, { ...DECLARED, name: "pr-review", path, scope: "project" });
	});

	it("leaves out what the block does not hold, and reads a description that is not there as empty", async () => {
		const { global } = await places();
		const path = await put(global, "deploy.workflow.ts", saved('{ "name": "deploy" }'));
		const entry = await parseSavedWorkflow(path, "global");
		assert.equal(isDamagedSavedWorkflow(entry), false);
		assert.deepEqual(entry, { name: "deploy", path, scope: "global", description: "" });
	});

	it("keeps a default that is null, one that is false, and one that is an empty text, and leaves out one that is not declared", async () => {
		const { project } = await places();
		const json =
			'{ "name": "pr-review", "args": { "none": { "type": "json", "default": null }, "off": { "type": "boolean", "default": false }, ' +
			'"blank": { "type": "string", "default": "" }, "given": { "type": "number", "required": false } } }';
		const entry = await parseSavedWorkflow(await put(project, "pr-review.workflow.ts", saved(json)), "project");
		assert.equal(isDamagedSavedWorkflow(entry), false);
		assert.deepEqual(entry, {
			name: "pr-review",
			path: join(project, "pr-review.workflow.ts"),
			scope: "project",
			description: "",
			args: {
				none: { type: "json", default: null },
				off: { type: "boolean", default: false },
				blank: { type: "string", default: "" },
				given: { type: "number", required: false },
			},
		});
	});

	it("reads a block whose lines end in a carriage return and a line feed, and blanks around its markers", async () => {
		const { project } = await places();
		const path = await put(project, "pr-review.workflow.ts", `/* pi-subflow\r\n{ "name": "pr-review" }\r\n*/\r\n\r\n${SCRIPT}`);
		const entry = await parseSavedWorkflow(path, "project");
		assert.equal(isDamagedSavedWorkflow(entry), false);
		assert.deepEqual(entry, { name: "pr-review", path, scope: "project", description: "" });
		const blanked = await parseSavedWorkflow(
			await put(project, "deploy.workflow.ts", `  /*  pi-subflow  \n{ "name": "deploy" }  \t*/\n${SCRIPT}`),
			"project",
		);
		assert.equal(isDamagedSavedWorkflow(blanked), false);
		assert.equal(blanked.name, "deploy");
	});

	it("returns a file whose block cannot be read as damaged, with the reason, instead of throwing", async () => {
		const { project } = await places();
		const cases: [what: string, json: string, reason: RegExp][] = [
			["a block that holds no JSON", '{ name: "pr-review" }', /its metadata comment holds no valid JSON/],
			["a block that holds an array", '["pr-review"]', /its metadata comment must hold one JSON object/],
			["a block with no name", '{ "description": "d" }', /its metadata has no "name" that is a non-empty string/],
			["a block with an empty name", '{ "name": "" }', /its metadata has no "name"/],
			["a block whose name is not a text", '{ "name": 7 }', /its metadata has no "name"/],
			[
				"a description that is not a text",
				'{ "name": "pr-review", "description": 3 }',
				/the "description" of its metadata is not a string/,
			],
			[
				"a whenToUse that is not a text",
				'{ "name": "pr-review", "whenToUse": 3 }',
				/the "whenToUse" of its metadata is not a string/,
			],
			["args that are not an object", '{ "name": "pr-review", "args": ["pr"] }', /the "args" of its metadata are not an object/],
			[
				"an argument that is not an object",
				'{ "name": "pr-review", "args": { "pr": "string" } }',
				/the argument "pr" of its metadata has no "type"/,
			],
			[
				"an argument with no type",
				'{ "name": "pr-review", "args": { "pr": { "required": true } } }',
				/the argument "pr" of its metadata has no "type"/,
			],
			[
				"an argument of a type there is not",
				'{ "name": "pr-review", "args": { "pr": { "type": "text" } } }',
				/the argument "pr" of its metadata has no "type" that is one of string, number, boolean, json/,
			],
			[
				"an argument whose description is not a text",
				'{ "name": "pr-review", "args": { "pr": { "type": "string", "description": 7 } } }',
				/the "description" of the argument "pr" of its metadata is not a string/,
			],
			[
				"an argument whose required is not true or false",
				'{ "name": "pr-review", "args": { "pr": { "type": "string", "required": "yes" } } }',
				/the "required" of the argument "pr" of its metadata is not true or false/,
			],
			["a block that names another workflow than its file", '{ "name": "release" }', /its metadata names the workflow "release"/],
		];
		for (const [what, json, reason] of cases) {
			const path = await put(project, "pr-review.workflow.ts", saved(json));
			const entry = await parseSavedWorkflow(path, "project");
			assert.ok(isDamagedSavedWorkflow(entry), what);
			assert.deepEqual([entry.name, entry.path, entry.scope], ["pr-review", path, "project"], what);
			assert.match(entry.reason, reason, what);
		}
	});

	it("returns a file that does not start with the metadata comment as damaged", async () => {
		const { project } = await places();
		const cases: [what: string, text: string][] = [
			["a script with no comment at all", SCRIPT],
			["a comment that only looks like the block", `/* pi-subflow-ish\n*/\n${SCRIPT}`],
			["a blank line before the block", `\n${saved('{ "name": "pr-review" }')}`],
			["the block after a line of script", `log("first");\n${saved('{ "name": "pr-review" }')}`],
		];
		for (const [what, text] of cases) {
			const entry = await parseSavedWorkflow(await put(project, "pr-review.workflow.ts", text), "project");
			assert.ok(isDamagedSavedWorkflow(entry), what);
			assert.match(entry.reason, /it does not start with a pi-subflow comment that holds its metadata/, what);
		}
	});

	it("returns a file whose name is not a name a saved workflow can have as damaged, and says what a name is", async () => {
		const { project } = await places();
		for (const name of ["PR Review", "审查", ".hidden", "-lead", "_lead", "a".repeat(65), "a b", "a:b"]) {
			const entry = await parseSavedWorkflow(await put(project, `${name}.workflow.ts`, saved('{ "name": "x" }')), "project");
			assert.ok(isDamagedSavedWorkflow(entry), name);
			assert.equal(entry.name, name);
			assert.match(entry.reason, /its name is not one a saved workflow can have: a name is 1 to 64 characters/, name);
		}
	});

	it("returns a file named after a device Windows keeps as damaged, and reads names that only look like them", async () => {
		const { project } = await places();
		for (const name of ["con", "prn", "aux", "nul", "com1", "lpt9"]) {
			const entry = await parseSavedWorkflow(
				await put(project, `${name}.workflow.ts`, saved(`{ "name": "${name}" }`)),
				"project",
			);
			assert.ok(isDamagedSavedWorkflow(entry), name);
			assert.match(entry.reason, /its name is one Windows keeps for a device, so no file can have it/, name);
		}
		for (const name of ["console", "con-x", "auxiliary", "com10", "com0", "nulx"]) {
			const entry = await parseSavedWorkflow(
				await put(project, `${name}.workflow.ts`, saved(`{ "name": "${name}" }`)),
				"project",
			);
			assert.equal(isDamagedSavedWorkflow(entry), false, name);
			assert.equal(entry.name, name);
		}
	});

	it("returns a file that is not there, one that cannot be read, and one that does not end in .workflow.ts as damaged", async () => {
		const { project } = await places();
		const missing = await parseSavedWorkflow(join(project, "pr-review.workflow.ts"), "project");
		assert.ok(isDamagedSavedWorkflow(missing));
		assert.match(missing.reason, /there is no file by that name/);
		await mkdir(join(project, "deploy.workflow.ts"), { recursive: true });
		const unreadable = await parseSavedWorkflow(join(project, "deploy.workflow.ts"), "global");
		assert.ok(isDamagedSavedWorkflow(unreadable));
		assert.match(unreadable.reason, /it cannot be read/);
		const misnamed = await parseSavedWorkflow(await put(project, "pr-review.ts", saved('{ "name": "pr-review" }')), "project");
		assert.ok(isDamagedSavedWorkflow(misnamed));
		assert.equal(misnamed.name, "pr-review.ts");
		assert.match(misnamed.reason, /its name does not end in \.workflow\.ts/);
	});

	it("reads what the compiler reads: the same metadata from a file the compiler accepts, and damage where the compiler refuses", async () => {
		const { project } = await places();
		const path = "/virtual/pr-review.workflow.ts";
		const accepted = [
			saved(BLOCK),
			saved('{ "name": "pr-review" }'),
			`/* pi-subflow\r\n{ "name": "pr-review", "unknown": [1, 2], "args": { "n": { "type": "number", "default": null, "extra": true } } }\r\n*/\r\n${SCRIPT}`,
		];
		for (const text of accepted) {
			const compiled = await compileScript({ text, path }, "run");
			assert.ok(
				compiled.ok,
				`the compiler refused a file the store reads: ${JSON.stringify(compiled.ok ? undefined : compiled.diagnostics)}`,
			);
			const file = await put(project, "pr-review.workflow.ts", text);
			const entry = await parseSavedWorkflow(file, "project");
			assert.equal(isDamagedSavedWorkflow(entry), false);
			assert.deepEqual(entry, { ...compiled.metadata, name: "pr-review", path: file, scope: "project" });
		}
		const refusedTexts = [
			saved('{ name: "pr-review" }'),
			saved('{ "description": "d" }'),
			saved('{ "name": "pr-review", "args": { "pr": { "type": "text" } } }'),
			saved('{ "name": "pr-review", "description": 7 }'),
		];
		for (const text of refusedTexts) {
			const compiled = await compileScript({ text, path }, "run");
			assert.ok(!compiled.ok, "the compiler reads a file the store refuses");
			assert.ok(
				compiled.diagnostics.some((diagnostic) => diagnostic.code === "9013"),
				"the compiler refuses it for another reason",
			);
			assert.ok(isDamagedSavedWorkflow(await parseSavedWorkflow(await put(project, "pr-review.workflow.ts", text), "project")));
		}
		// A file with no block has no metadata for the compiler either; for the store it is no saved workflow.
		const bare = await compileScript({ text: SCRIPT, path }, "run");
		assert.ok(bare.ok);
		assert.equal(bare.metadata, undefined);
		assert.ok(isDamagedSavedWorkflow(await parseSavedWorkflow(await put(project, "pr-review.workflow.ts", SCRIPT), "project")));
	});
});

describe("validateSavedArgs", () => {
	const metadata = (args: Record<string, SavedArg>): SavedMetadata => ({ name: "pr-review", description: "", args });

	it("takes a value of each type and fills in the defaults of the arguments that were not given", () => {
		assert.deepEqual(validated({ pr: "123", count: 7, deep: false, cfg: [1, "two", null] }), {
			pr: "123",
			count: 7,
			deep: false,
			cfg: [1, "two", null],
		});
		assert.deepEqual(validated({ pr: "123" }), { pr: "123", count: 3, cfg: { deep: true } });
	});

	it("leaves out an argument that was not given, is not required, and has no default", () => {
		const args = validated({ pr: "123" }, metadata({ pr: { type: "string" }, quiet: { type: "boolean" } }));
		assert.deepEqual(args, { pr: "123" });
		assert.equal(Object.hasOwn(args, "quiet"), false);
	});

	it("takes a given value in place of the default, a false one and a zero included", () => {
		assert.deepEqual(validated({ pr: "1", count: 0, deep: false, cfg: null }), { pr: "1", count: 0, deep: false, cfg: null });
	});

	it("a required argument that was not given is one problem; one that is required and has a default takes the default", () => {
		assert.deepEqual(refused({ count: 1 }), ['The argument "pr" of "pr-review" is required and was not given.']);
		assert.deepEqual(validated({}, metadata({ count: { type: "number", required: true, default: 4 } })), { count: 4 });
	});

	it("refuses a value of another type than the one declared, for each type", () => {
		assert.deepEqual(refused({ pr: 123 }), ['The argument "pr" of "pr-review" must be a string; 123 was given.']);
		assert.deepEqual(refused({ pr: null }), ['The argument "pr" of "pr-review" must be a string; null was given.']);
		assert.deepEqual(refused({ pr: "1", count: "5" }), ['The argument "count" of "pr-review" must be a number; "5" was given.']);
		assert.deepEqual(refused({ pr: "1", count: Number.NaN }), [
			'The argument "count" of "pr-review" must be a number; NaN was given.',
		]);
		assert.deepEqual(refused({ pr: "1", count: Number.POSITIVE_INFINITY }), [
			'The argument "count" of "pr-review" must be a number; Infinity was given.',
		]);
		assert.deepEqual(refused({ pr: "1", deep: "yes" }), [
			'The argument "deep" of "pr-review" must be true or false; "yes" was given.',
		]);
		assert.deepEqual(refused({ pr: "1", deep: 0 }), ['The argument "deep" of "pr-review" must be true or false; 0 was given.']);
	});

	it("names a value that has no JSON in its problem instead of failing over it", () => {
		assert.deepEqual(refused({ pr: circular() }), [
			'The argument "pr" of "pr-review" must be a string; a value of type object was given.',
		]);
		assert.deepEqual(refused({ pr: 1n }), [
			'The argument "pr" of "pr-review" must be a string; a value of type bigint was given.',
		]);
		assert.deepEqual(refused({ pr: undefined, verbose: circular() }), [
			'The argument "pr" of "pr-review" is required and was not given.',
			'"verbose" was given, but "pr-review" declares no argument of that name.',
		]);
		// A structure that refers to itself is an object still: it is read as argument values, and it names no argument.
		assert.deepEqual(refused(circular()), [
			'The argument "pr" of "pr-review" is required and was not given.',
			'"self" was given, but "pr-review" declares no argument of that name.',
		]);
	});

	it("refuses a value for a json argument that cannot be written as JSON", () => {
		const problem = 'The argument "cfg" of "pr-review" must be a JSON value; what was given cannot be written as JSON.';
		assert.deepEqual(refused({ pr: "1", cfg: 1n }), [problem]);
		assert.deepEqual(refused({ pr: "1", cfg: () => 1 }), [problem]);
		assert.deepEqual(refused({ pr: "1", cfg: circular() }), [problem]);
	});

	it("refuses a default of another type than the one declared, instead of passing it into the script", () => {
		assert.deepEqual(
			refused({ pr: "1" }, metadata({ count: { type: "number", default: "5" }, pr: { type: "string", required: true } })),
			['The default of the argument "count" of "pr-review" must be a number; "5" was given.'],
		);
		assert.deepEqual(refused({}, metadata({ who: { type: "string", default: null } })), [
			'The default of the argument "who" of "pr-review" must be a string; null was given.',
		]);
	});

	it("refuses a name that the workflow does not declare, and names it", () => {
		assert.deepEqual(refused({ pr: "1", verbose: true }), [
			'"verbose" was given, but "pr-review" declares no argument of that name.',
		]);
	});

	it("refuses values that are not an object as one problem", () => {
		for (const values of [42, "pr=1", true, ["pr"]]) {
			assert.deepEqual(refused(values), [`The arguments of "pr-review" must be an object; ${JSON.stringify(values)} was given.`]);
		}
	});

	it("reads no values, and undefined for one, as nothing given", () => {
		assert.deepEqual(refused(undefined), ['The argument "pr" of "pr-review" is required and was not given.']);
		assert.deepEqual(refused(null), ['The argument "pr" of "pr-review" is required and was not given.']);
		assert.deepEqual(validated({ pr: "1", count: undefined }), { pr: "1", count: 3, cfg: { deep: true } });
	});

	it("returns every problem, in the order of the declarations and then of the names given", () => {
		assert.deepEqual(refused({ pr: 1, count: "x", deep: "no", cfg: circular(), extra: 1, another: 2 }), [
			'The argument "pr" of "pr-review" must be a string; 1 was given.',
			'The argument "count" of "pr-review" must be a number; "x" was given.',
			'The argument "deep" of "pr-review" must be true or false; "no" was given.',
			'The argument "cfg" of "pr-review" must be a JSON value; what was given cannot be written as JSON.',
			'"extra" was given, but "pr-review" declares no argument of that name.',
			'"another" was given, but "pr-review" declares no argument of that name.',
		]);
	});

	it("takes a workflow that declares no argument as taking none", () => {
		const plain: SavedMetadata = { name: "plain", description: "" };
		assert.deepEqual(validateSavedArgs(plain, {}), { ok: true, args: {} });
		assert.deepEqual(validateSavedArgs(plain, undefined), { ok: true, args: {} });
		assert.deepEqual(refused({ pr: "1" }, plain), ['"pr" was given, but "plain" declares no argument of that name.']);
	});

	it("treats an argument named __proto__ as an argument like any other", async () => {
		const { project } = await places();
		const json = '{ "name": "pr-review", "args": { "__proto__": { "type": "string" } } }';
		const entry = workflowOf(await parseSavedWorkflow(await put(project, "pr-review.workflow.ts", saved(json)), "project"));
		// The values come out of a tool call, which is JSON: the name is an own property of what was given.
		const result = validateSavedArgs(entry, JSON.parse('{"__proto__": "by name"}') as unknown);
		assert.ok(result.ok);
		assert.equal(Object.getPrototypeOf(result.args), Object.prototype);
		assert.equal(Object.hasOwn(result.args, "__proto__"), true);
		assert.equal(Object.getOwnPropertyDescriptor(result.args, "__proto__")?.value, "by name");
	});
});

describe("listSavedWorkflows", () => {
	it("lists the workflows of the project by name, then those of the user by name", async () => {
		const { cwd, agentDir, project, global } = await places();
		await put(project, "deploy.workflow.ts", saved('{ "name": "deploy" }'));
		await put(project, "audit.workflow.ts", saved('{ "name": "audit" }'));
		await put(project, "b10.workflow.ts", saved('{ "name": "b10" }'));
		await put(project, "b2.workflow.ts", saved('{ "name": "b2" }'));
		await put(global, "release-notes.workflow.ts", saved('{ "name": "release-notes" }'));
		const listing = await listSavedWorkflows(cwd, agentDir);
		assert.deepEqual(
			listing.workflows.map((workflow) => [workflow.name, workflow.scope]),
			[
				["audit", "project"],
				["b10", "project"],
				["b2", "project"],
				["deploy", "project"],
				["release-notes", "global"],
			],
		);
		assert.equal(listing.workflows[0]?.path, join(project, "audit.workflow.ts"));
		assert.equal(listing.workflows[4]?.path, join(global, "release-notes.workflow.ts"));
		assert.deepEqual(listing.damaged, []);
	});

	it("a file of the project hides the file of the user that has the same name", async () => {
		const { cwd, agentDir, project, global } = await places();
		await put(global, "deploy.workflow.ts", saved('{ "name": "deploy", "description": "The deploy of the user." }'));
		await put(project, "deploy.workflow.ts", saved('{ "name": "deploy", "description": "The deploy of the project." }'));
		const listing = await listSavedWorkflows(cwd, agentDir);
		assert.deepEqual(
			listing.workflows.map((workflow) => [workflow.name, workflow.scope, workflow.description, workflow.path]),
			[["deploy", "project", "The deploy of the project.", join(project, "deploy.workflow.ts")]],
		);
		assert.deepEqual(listing.damaged, []);
	});

	it("a file of the project that cannot be used hides the file of the user of the same name, and is listed as damaged", async () => {
		const { cwd, agentDir, project, global } = await places();
		await put(global, "deploy.workflow.ts", saved('{ "name": "deploy", "description": "The deploy of the user." }'));
		await put(project, "deploy.workflow.ts", SCRIPT);
		const listing = await listSavedWorkflows(cwd, agentDir);
		assert.deepEqual(listing.workflows, []);
		assert.deepEqual(
			listing.damaged.map(({ name, scope, path }) => [name, scope, path]),
			[["deploy", "project", join(project, "deploy.workflow.ts")]],
		);
		assert.match(listing.damaged[0]?.reason ?? "", /does not start with a pi-subflow comment/);
	});

	it("lists a file that cannot be used as damaged with its reason and its scope, and goes on with the others", async () => {
		const { cwd, agentDir, project, global } = await places();
		await put(project, "audit.workflow.ts", saved('{ "name": "audit" }'));
		await put(project, "broken.workflow.ts", saved('{ "name": "broken", "args": { "pr": { "type": "text" } } }'));
		await put(project, "Misnamed.workflow.ts", saved('{ "name": "misnamed" }'));
		await put(global, "deploy.workflow.ts", saved('{ "name": "deploy" }'));
		await put(global, "nameless.workflow.ts", saved('{ "description": "d" }'));
		const listing = await listSavedWorkflows(cwd, agentDir);
		assert.deepEqual(
			listing.workflows.map((workflow) => [workflow.name, workflow.scope]),
			[
				["audit", "project"],
				["deploy", "global"],
			],
		);
		assert.deepEqual(
			listing.damaged.map(({ name, scope }) => [name, scope]),
			[
				["Misnamed", "project"],
				["broken", "project"],
				["nameless", "global"],
			],
		);
		assert.match(listing.damaged[0]?.reason ?? "", /its name is not one a saved workflow can have/);
		assert.match(listing.damaged[1]?.reason ?? "", /has no "type" that is one of/);
		assert.match(listing.damaged[2]?.reason ?? "", /has no "name"/);
	});

	it("looks only at files whose name ends in .workflow.ts and that are not hidden", async () => {
		const { cwd, agentDir, project } = await places();
		await put(project, "audit.workflow.ts", saved('{ "name": "audit" }'));
		await put(project, "notes.md", saved('{ "name": "notes" }'));
		await put(project, "deploy.ts", saved('{ "name": "deploy" }'));
		await put(project, "release.workflow.ts.bak", saved('{ "name": "release" }'));
		await put(project, ".hidden.workflow.ts", saved('{ "name": "hidden" }'));
		await put(project, ".broken.workflow.ts", "no block here");
		await mkdir(join(project, "dir.workflow.ts"), { recursive: true });
		const listing = await listSavedWorkflows(cwd, agentDir);
		assert.deepEqual(
			listing.workflows.map((workflow) => workflow.name),
			["audit"],
		);
		assert.deepEqual(listing.damaged, []);
	});

	it("is empty when neither directory is there", async () => {
		const { cwd, agentDir } = await places();
		assert.deepEqual(await listSavedWorkflows(cwd, agentDir), { workflows: [], damaged: [] });
	});

	it("is read without waiting as well, as `listSavedWorkflows` reads it, on every call", async () => {
		const { cwd, agentDir, project, global } = await places();
		assert.deepEqual(listSavedWorkflowsSync(cwd, agentDir), { workflows: [], damaged: [] });
		await put(project, "deploy.workflow.ts", saved('{ "name": "deploy", "description": "The deploy." }'));
		await put(global, "release-notes.workflow.ts", saved('{ "name": "release-notes" }'));
		await put(project, "broken.workflow.ts", SCRIPT);
		const direct = listSavedWorkflowsSync(cwd, agentDir);
		assert.deepEqual(direct, await listSavedWorkflows(cwd, agentDir), "the two read the same");
		assert.deepEqual(
			direct.workflows.map((workflow) => [workflow.name, workflow.scope, workflow.description, workflow.path]),
			[
				["deploy", "project", "The deploy.", join(project, "deploy.workflow.ts")],
				["release-notes", "global", "", join(global, "release-notes.workflow.ts")],
			],
		);
		assert.deepEqual(
			direct.damaged.map(({ name, scope, path }) => [name, scope, path]),
			[["broken", "project", join(project, "broken.workflow.ts")]],
		);
		// A file that comes and one that goes are seen by the call that follows.
		await put(project, "audit.workflow.ts", saved('{ "name": "audit" }'));
		await rm(join(project, "deploy.workflow.ts"));
		assert.deepEqual(
			listSavedWorkflowsSync(cwd, agentDir).workflows.map((workflow) => workflow.name),
			["audit", "release-notes"],
		);
	});

	it("throws what the file system reports when a directory that is there cannot be read, read without waiting as without", async () => {
		const { cwd, agentDir, project } = await places();
		// A directory one may enter but not read; the root user reads it all the same, and Windows keeps no such mode.
		await mkdir(project, { recursive: true });
		await chmod(project, 0o300);
		try {
			if (process.platform === "win32" || process.getuid?.() === 0) return;
			await assert.rejects(listSavedWorkflows(cwd, agentDir), { code: "EACCES" });
			assert.throws(() => listSavedWorkflowsSync(cwd, agentDir), { code: "EACCES" });
		} finally {
			await chmod(project, 0o700);
		}
	});
});

describe("findSavedWorkflow", () => {
	it("finds a workflow of the project by its name", async () => {
		const { cwd, agentDir, project } = await places();
		const path = await put(project, "pr-review.workflow.ts", saved(BLOCK));
		const found = workflowOf(await findSavedWorkflow(cwd, agentDir, "pr-review"));
		assert.deepEqual(found, { ...DECLARED, name: "pr-review", path, scope: "project" });
	});

	it("finds a workflow of the user when the project has none of the name", async () => {
		const { cwd, agentDir, global } = await places();
		const path = await put(global, "deploy.workflow.ts", saved('{ "name": "deploy" }'));
		const found = workflowOf(await findSavedWorkflow(cwd, agentDir, "deploy"));
		assert.deepEqual(found, { name: "deploy", path, scope: "global", description: "" });
	});

	it("returns the workflow of the project when both have the name", async () => {
		const { cwd, agentDir, project, global } = await places();
		await put(global, "deploy.workflow.ts", saved('{ "name": "deploy", "description": "The deploy of the user." }'));
		const path = await put(
			project,
			"deploy.workflow.ts",
			saved('{ "name": "deploy", "description": "The deploy of the project." }'),
		);
		const found = workflowOf(await findSavedWorkflow(cwd, agentDir, "deploy"));
		assert.equal(found.path, path);
		assert.equal(found.description, "The deploy of the project.");
	});

	it("is undefined when neither has the name, and when neither directory is there", async () => {
		const { cwd, agentDir, project } = await places();
		assert.equal(await findSavedWorkflow(cwd, agentDir, "deploy"), undefined);
		await put(project, "audit.workflow.ts", saved('{ "name": "audit" }'));
		assert.equal(await findSavedWorkflow(cwd, agentDir, "deploy"), undefined);
	});

	it("returns a damaged file of the project with its reason, and does not pass over it for the file of the user", async () => {
		const { cwd, agentDir, project, global } = await places();
		await put(global, "deploy.workflow.ts", saved('{ "name": "deploy", "description": "The deploy of the user." }'));
		const path = await put(project, "deploy.workflow.ts", saved('{ "name": "release" }'));
		const found = await findSavedWorkflow(cwd, agentDir, "deploy");
		assert.ok(found !== undefined && isDamagedSavedWorkflow(found));
		assert.deepEqual([found.name, found.path, found.scope], ["deploy", path, "project"]);
		assert.match(found.reason, /its metadata names the workflow "release"/);
	});

	it("returns a file whose name only its case sets apart from the given name as damaged, and does not pass over it for the file of the user", async () => {
		const { cwd, agentDir, project, global } = await places();
		// A file system that folds case answers to "deploy.workflow.ts" for a file named
		// "Deploy.workflow.ts": taken under the name that was asked for, the file would start a run
		// that the listing reports as damaged, for its name is not one a saved workflow can have.
		const path = await put(project, "Deploy.workflow.ts", saved('{ "name": "deploy" }'));
		await put(global, "deploy.workflow.ts", saved('{ "name": "deploy", "description": "The deploy of the user." }'));
		const found = await findSavedWorkflow(cwd, agentDir, "deploy");
		assert.ok(found !== undefined && isDamagedSavedWorkflow(found), "the folded name was taken as a workflow");
		assert.deepEqual([found.name, found.path, found.scope], ["Deploy", path, "project"]);
		assert.match(found.reason, /its name is not one a saved workflow can have/);
	});

	it("refuses a name that is not a name a saved workflow can have, so that none is ever joined into a path", async () => {
		const { cwd, agentDir, project } = await places();
		await put(project, "pr-review.workflow.ts", saved('{ "name": "pr-review" }'));
		for (const name of ["", ".", "..", "../pr-review", "/etc", "a/b", "a\\b", "a\0b", "PR Review", "con"]) {
			await assert.rejects(
				findSavedWorkflow(cwd, agentDir, name),
				(error: Error) => {
					assert.match(
						error.message,
						/The name of the workflow is (not one a saved workflow can have|one Windows keeps for a device)/,
					);
					// The name itself is in the message, as its JSON, whatever characters it holds.
					assert.ok(error.message.endsWith(`; ${JSON.stringify(name)} was given.`), error.message);
					return true;
				},
				JSON.stringify(name),
			);
		}
	});
});

describe("saveWorkflow", () => {
	it("writes a file that reads back as what was given: the metadata block, a blank line, and the script", async () => {
		const { cwd, agentDir, project } = await places();
		const path = await saveWorkflow(cwd, agentDir, {
			name: "pr-review",
			scope: "project",
			description: "Reviews a pull request.",
			whenToUse: "When asked to review a PR.",
			args: ARGS,
			script: SCRIPT,
		});
		assert.equal(path, join(project, "pr-review.workflow.ts"));
		const text = await readFile(path, "utf8");
		assert.ok(text.startsWith("/* pi-subflow\n"), text.slice(0, 40));
		assert.ok(text.endsWith(`*/\n\n${SCRIPT}`));
		const entry = await parseSavedWorkflow(path, "project");
		assert.equal(isDamagedSavedWorkflow(entry), false);
		assert.deepEqual(entry, {
			name: "pr-review",
			path,
			scope: "project",
			description: "Reviews a pull request.",
			whenToUse: "When asked to review a PR.",
			args: ARGS,
		});
		assert.deepEqual(await readdir(project), ["pr-review.workflow.ts"]);
	});

	it("makes the directory of the scope when it is not there: that of the project, or that of the user", async () => {
		const { cwd, agentDir, project, global } = await places();
		const first = await saveWorkflow(cwd, agentDir, { name: "audit", scope: "project", script: SCRIPT });
		const second = await saveWorkflow(cwd, agentDir, { name: "deploy", scope: "global", script: SCRIPT });
		assert.equal(first, join(project, "audit.workflow.ts"));
		assert.equal(second, join(global, "deploy.workflow.ts"));
		assert.equal(global, join(agentDir, "subflows"));
	});

	it("writes an empty description and leaves whenToUse and args out when they are not given", async () => {
		const { cwd, agentDir } = await places();
		const path = await saveWorkflow(cwd, agentDir, { name: "audit", scope: "project", script: SCRIPT });
		const entry = await parseSavedWorkflow(path, "project");
		assert.equal(isDamagedSavedWorkflow(entry), false);
		assert.deepEqual(entry, { name: "audit", path, scope: "project", description: "" });
		const text = await readFile(path, "utf8");
		assert.ok(!text.includes("whenToUse"));
		assert.ok(!text.includes('"args"'));
	});

	it("replaces the metadata block the script starts with", async () => {
		const { cwd, agentDir } = await places();
		const script = saved('{ "name": "old-name", "description": "The old description." }');
		const path = await saveWorkflow(cwd, agentDir, {
			name: "audit",
			scope: "project",
			description: "The new description.",
			script,
		});
		const text = await readFile(path, "utf8");
		assert.equal(text.match(/\/\* pi-subflow/g)?.length, 1);
		assert.ok(!text.includes("old-name"));
		assert.ok(text.endsWith(`*/\n\n${SCRIPT}`));
		const entry = await parseSavedWorkflow(path, "project");
		assert.equal(isDamagedSavedWorkflow(entry), false);
		assert.equal(entry.name, "audit");
	});

	it("keeps every character of the script that follows the block it replaces", async () => {
		const { cwd, agentDir } = await places();
		// The script that follows the block, with its own line breaks and indentation, byte for byte.
		const body = `phase("One")\r\n\tlog("审查 🚀");\r\n`;
		const path = await saveWorkflow(cwd, agentDir, {
			name: "audit",
			scope: "project",
			script: `/* pi-subflow\r\n{ "name": "old" }\r\n*/\r\n${body}`,
		});
		assert.ok((await readFile(path, "utf8")).endsWith(`*/\n\n${body}`));
	});

	it("writes a text that holds the end of a comment, so that the block still ends where it should", async () => {
		const { cwd, agentDir } = await places();
		const description = "Close over */ and open /* again, then end. */";
		const tricky: Record<string, SavedArg> = { pr: { type: "string", description: "a */ b", required: true } };
		const path = await saveWorkflow(cwd, agentDir, {
			name: "pr-review",
			scope: "project",
			description,
			whenToUse: "When asked */",
			args: tricky,
			script: SCRIPT,
		});
		const entry = await parseSavedWorkflow(path, "project");
		assert.equal(isDamagedSavedWorkflow(entry), false);
		assert.deepEqual(entry, { name: "pr-review", path, scope: "project", description, whenToUse: "When asked */", args: tricky });
		// The compiler reads it the same way.
		const compiled = await compileScript({ text: await readFile(path, "utf8"), path }, "run");
		assert.ok(compiled.ok);
		assert.deepEqual(compiled.metadata, { name: "pr-review", description, whenToUse: "When asked */", args: tricky });
	});

	it("writes a file the compiler reads as what was given", async () => {
		const { cwd, agentDir } = await places();
		const path = await saveWorkflow(cwd, agentDir, {
			name: "pr-review",
			scope: "project",
			description: "Reviews.",
			whenToUse: "When asked.",
			args: ARGS,
			script: SCRIPT,
		});
		const compiled = await compileScript({ text: await readFile(path, "utf8"), path }, "run");
		assert.ok(compiled.ok, JSON.stringify(compiled.ok ? undefined : compiled.diagnostics));
		assert.deepEqual(compiled.metadata, { name: "pr-review", description: "Reviews.", whenToUse: "When asked.", args: ARGS });
	});

	it("refuses to overwrite a file that is there, and leaves it as it is", async () => {
		const { cwd, agentDir } = await places();
		const save = (description: string) =>
			saveWorkflow(cwd, agentDir, { name: "audit", scope: "project", description, script: SCRIPT });
		const path = await save("The first.");
		const before = await readFile(path, "utf8");
		await assert.rejects(save("The second."), (error: Error) => {
			assert.match(error.message, /A saved workflow is already at .*; it is not overwritten unless asked/);
			assert.match(error.message, /overwrite: true/, "the refusal says how to ask");
			assert.ok(error.message.includes(path));
			return true;
		});
		assert.equal(await readFile(path, "utf8"), before);
		assert.deepEqual(await readdir(dirname(path)), ["audit.workflow.ts"]);
	});

	it("gives the script to `check` as the file would hold it, before anything is written, and stores nothing when it refuses", async () => {
		const { cwd, agentDir, project } = await places();
		const refusal = new Error("The script does not typecheck.");
		await assert.rejects(
			saveWorkflow(
				cwd,
				agentDir,
				{ name: "broken", scope: "project", description: "Broken.", script: 'const count: number = "two";\nreturn count;' },
				async (script) => {
					// The text is the one the file holds, block and all, at the path of the file.
					assert.equal(script.path, join(project, "broken.workflow.ts"));
					assert.match(
						script.text,
						/^\/\* pi-subflow\n\{\n\t"name": "broken",\n\t"description": "Broken\."\n\}\n\*\/\n\nconst count: number = "two";\nreturn count;$/,
					);
					throw refusal;
				},
			),
			(error: Error) => error === refusal,
		);
		await assert.rejects(stat(project), { code: "ENOENT" }, "not even the directory was made");

		// What a passing check was given is what the file holds.
		const seen: string[] = [];
		const path = await saveWorkflow(cwd, agentDir, { name: "whole", scope: "project", script: SCRIPT }, async (script) => {
			seen.push(script.text);
		});
		assert.deepEqual(seen, [await readFile(path, "utf8")]);
	});

	it("asks `check` nothing when the call is refused before the script is looked at", async () => {
		const { cwd, agentDir, project } = await places();
		let checked = 0;
		const check = async (): Promise<void> => {
			checked++;
		};
		await assert.rejects(
			saveWorkflow(cwd, agentDir, { name: "Not A Name", scope: "project", script: SCRIPT }, check),
			/is not one a saved workflow can have/,
		);
		await assert.rejects(
			saveWorkflow(cwd, agentDir, { name: "audit", scope: "nope" as unknown as "project", script: SCRIPT }, check),
			/scope of a saved workflow/,
		);
		await assert.rejects(
			saveWorkflow(
				cwd,
				agentDir,
				{
					name: "audit",
					scope: "project",
					script: SCRIPT,
					args: { pr: { type: "text" } } as unknown as Record<string, SavedArg>,
				},
				check,
			),
			/has no "type"/,
		);
		await assert.rejects(stat(project), { code: "ENOENT" }, "nothing of what was refused reached the disk");
		// A file that stands in the way is named before the script is compiled: it would not be stored anyway.
		await saveWorkflow(cwd, agentDir, { name: "audit", scope: "project", script: SCRIPT });
		await assert.rejects(saveWorkflow(cwd, agentDir, { name: "audit", scope: "project", script: SCRIPT }, check), /already at/);
		assert.equal(checked, 0);
	});

	it("overwrites the file when asked, in one step", async () => {
		const { cwd, agentDir } = await places();
		const path = await saveWorkflow(cwd, agentDir, {
			name: "audit",
			scope: "project",
			description: "The first.",
			script: SCRIPT,
		});
		const before = await stat(path);
		// Long enough for the file system to write it in many steps, which is when a file written in place would show a part of itself.
		const long = `${SCRIPT}\n// ${"a line that makes the script long. ".repeat(50_000)}\n`;
		const writing = saveWorkflow(cwd, agentDir, {
			name: "audit",
			scope: "project",
			description: "The second.",
			script: long,
			overwrite: true,
		});
		let ended = false;
		// The reader stops when the write has ended, well or badly, so a file that never appears fails the test instead of hanging it.
		void writing.then(
			() => (ended = true),
			() => (ended = true),
		);
		const seen = new Set<number>();
		while (!ended) seen.add((await stat(path)).size);
		await writing;
		const after = await stat(path);
		// The new content is a new file that was renamed over the old one.
		assert.notEqual(after.ino, before.ino);
		// Every look found the whole old file or the whole new one, never a part of either.
		assert.deepEqual(
			[...seen].filter((size) => size !== before.size && size !== after.size),
			[],
		);
		const entry = workflowOf(await parseSavedWorkflow(path, "project"));
		assert.equal(entry.description, "The second.");
		assert.ok((await readFile(path, "utf8")).endsWith(`*/\n\n${long}`));
		assert.deepEqual(await readdir(dirname(path)), ["audit.workflow.ts"]);
	});

	it("refuses a name that is not a name a saved workflow can have, and writes nothing", async () => {
		const { cwd, agentDir, project, global } = await places();
		for (const name of ["", "PR Review", "../escape", "a/b", ".hidden", "审查", "a".repeat(65), "con"]) {
			await assert.rejects(saveWorkflow(cwd, agentDir, { name, scope: "project", script: SCRIPT }), /name/, JSON.stringify(name));
		}
		await assert.rejects(stat(project));
		await assert.rejects(stat(global));
	});

	it("refuses a declaration that is not well formed, and writes nothing", async () => {
		const { cwd, agentDir, project } = await places();
		const base = { name: "pr-review", scope: "project", script: SCRIPT } as const;
		await assert.rejects(
			saveWorkflow(cwd, agentDir, { ...base, args: { pr: { type: "text" } } as unknown as Record<string, SavedArg> }),
			/cannot be written: .*the argument "pr" of its metadata has no "type"/,
		);
		await assert.rejects(
			saveWorkflow(cwd, agentDir, {
				...base,
				args: { pr: { type: "string", required: "yes" } } as unknown as Record<string, SavedArg>,
			}),
			/cannot be written: .*the "required" of the argument "pr"/,
		);
		await assert.rejects(
			saveWorkflow(cwd, agentDir, { ...base, args: ["pr"] as unknown as Record<string, SavedArg> }),
			/cannot be written: .*the "args" of its metadata are not an object/,
		);
		await assert.rejects(
			saveWorkflow(cwd, agentDir, { ...base, description: 7 as unknown as string }),
			/"description" of its metadata is not a string/,
		);
		await assert.rejects(
			saveWorkflow(cwd, agentDir, { ...base, whenToUse: 7 as unknown as string }),
			/"whenToUse" of its metadata is not a string/,
		);
		await assert.rejects(stat(project));
	});

	it("refuses a scope that is neither project nor global, and writes nothing", async () => {
		const { cwd, agentDir, project, global } = await places();
		await assert.rejects(
			saveWorkflow(cwd, agentDir, { name: "audit", scope: "team" as "project", script: SCRIPT }),
			/The scope of a saved workflow is "project" or "global", not "team"/,
		);
		await assert.rejects(stat(project));
		await assert.rejects(stat(global));
	});

	it("refuses a default that has no JSON, and writes nothing", async () => {
		const { cwd, agentDir, project } = await places();
		const args: Record<string, SavedArg> = { cfg: { type: "json", default: 1n } };
		await assert.rejects(saveWorkflow(cwd, agentDir, { name: "audit", scope: "project", args, script: SCRIPT }), TypeError);
		await assert.rejects(stat(project));
	});
});
