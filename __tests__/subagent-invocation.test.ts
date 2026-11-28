import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_SETTINGS, type WorkflowSettings } from "../settings.ts";
import {
	type AskRequest,
	askDirectory,
	buildChildConfig,
	buildInvocation,
	CHILD_CONFIG_ENV,
	CHILD_ENV,
	CONFIG_FILE,
	childEnvironment,
	effectiveTools,
	findSessionFile,
	formatInstructions,
	hasToolBudget,
	modelOf,
	PERSONA_FILE,
	personaOf,
	piInvocation,
	RESULT_FILE,
	relocateSession,
	resultIsWrapped,
	resultParameters,
	runDirectoryOf,
	thinkingOf,
	unwrapResult,
	writeAskFiles,
	writeJsonFile,
} from "../subagent/invocation.ts";

const RUN_DIR = "/runs/wf-0123456789ab";
const ASK_DIR = `${RUN_DIR}/asks/ask-1`;
const AGENT_KEY = "n-reviewer-2d70999a";
const CHILD_EXTENSION = "/packages/pi-subflow/subagent/child-extension.ts";
const RESULT_SENTENCE =
	"When you are done, submit your final answer by calling the `workflow_result` tool with the answer as its arguments; do not put the answer in your reply.";

/** pi started from the path, so that the pi arguments are the whole command line. */
const PI_ON_PATH = { command: "pi", prefix: [] as string[] };

const OBJECT_SCHEMA = {
	type: "object",
	properties: {
		verdict: { type: "string", enum: ["approve", "reject"] },
		blockers: { type: "array", items: { type: "string" } },
	},
	required: ["verdict"],
	additionalProperties: false,
};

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

/** An ask of its bare minimum, with what a test changes on top. */
function request(overrides: Partial<AskRequest> = {}): AskRequest {
	return {
		runId: "wf-0123456789ab",
		askId: "ask-1",
		agentKey: AGENT_KEY,
		name: "reviewer",
		ordinal: 1,
		instructions: "Review the diff.",
		result: { kind: "text" },
		mcp: false,
		sessionDir: `${RUN_DIR}/sessions`,
		cwd: "/workspace",
		trusted: true,
		...overrides,
	};
}

/** The options of an invocation a test changes on top; the child extension path is fixed so that the result does not depend on where the package is. */
function options(overrides: Partial<Parameters<typeof buildInvocation>[1]> = {}): Parameters<typeof buildInvocation>[1] {
	return { tools: ["read", "bash"], childExtensions: "none", childExtensionPath: CHILD_EXTENSION, ...overrides };
}

/** The pi arguments of the invocation, without what the driver puts in front of them. */
function piArgs(ask = request(), settings = options(), driver = PI_ON_PATH): string[] {
	const invocation = buildInvocation(ask, settings, driver);
	return invocation.args.slice(driver.prefix.length);
}

describe("buildInvocation", () => {
	it("starts pi in RPC mode on the session of the agent with the tools of the ask and nothing else discovered", () => {
		const invocation = buildInvocation(request(), options(), PI_ON_PATH);

		assert.equal(invocation.command, "pi");
		assert.deepEqual(invocation.args, [
			"--mode",
			"rpc",
			"--session-dir",
			`${RUN_DIR}/sessions`,
			"--session-id",
			AGENT_KEY,
			"--tools",
			"read,bash,workflow_result,workflow_ask",
			"--no-skills",
			"--no-prompt-templates",
			"--no-context-files",
			"--extension",
			CHILD_EXTENSION,
			"--approve",
			"--no-extensions",
		]);
		assert.equal(invocation.askDir, ASK_DIR);
	});

	it("loads no user skills, prompt templates, or context files in the child, fresh or forked", () => {
		for (const ask of [request(), request({ sessionId: `${AGENT_KEY}.fork` })]) {
			const args = piArgs(ask);
			for (const flag of ["--no-skills", "--no-prompt-templates", "--no-context-files"]) {
				assert.equal(args.filter((arg) => arg === flag).length, 1, `${flag} of a ${ask.sessionId ?? "fresh"} ask`);
			}
		}
	});

	it("starts a fork in the session of its copy instead of the session of the agent", () => {
		const forkId = `${AGENT_KEY}.fork`;
		const args = piArgs(request({ sessionId: forkId }));

		assert.deepEqual(args.slice(args.indexOf("--session-id") + 1, args.indexOf("--tools")), [forkId]);
		// The agent key stays the identity of the ask: its questions and notes carry it.
		assert.equal(buildInvocation(request({ sessionId: forkId }), options(), PI_ON_PATH).askDir, ASK_DIR);
	});

	it("gives the same command line to a typed ask and to a text ask", () => {
		assert.deepEqual(piArgs(request({ result: { kind: "json", schema: OBJECT_SCHEMA } })), piArgs(request()));
	});

	it("names no model and no thinking level when neither the agent nor the parent session names one", () => {
		const args = piArgs(request({ model: "", thinking: "  ", defaultModel: undefined, defaultThinking: undefined }));

		assert.equal(args.includes("--model"), false);
		assert.equal(args.includes("--thinking"), false);
	});

	it("takes the model and the thinking level of the agent over those of the parent session", () => {
		const args = piArgs(
			request({ model: "acme/agent-model", thinking: "high", defaultModel: "acme/session-model", defaultThinking: "medium" }),
		);

		assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--extension")), [
			"--model",
			"acme/agent-model",
			"--thinking",
			"high",
		]);
	});

	it("takes the model and the thinking level of the parent session when the agent leaves them blank", () => {
		const args = piArgs(request({ model: " ", defaultModel: "acme/session-model", defaultThinking: "medium" }));

		assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--extension")), [
			"--model",
			"acme/session-model",
			"--thinking",
			"medium",
		]);
	});

	it("appends the persona file to the system prompt only when the persona says something", () => {
		const withPersona = piArgs(request({ persona: "You are a strict reviewer.\n" }));

		assert.deepEqual(withPersona.slice(withPersona.indexOf("--append-system-prompt"), withPersona.indexOf("--extension")), [
			"--append-system-prompt",
			`${ASK_DIR}/${PERSONA_FILE}`,
		]);
		for (const persona of [undefined, "", "  \n\t"]) {
			assert.equal(piArgs(request({ persona })).includes("--append-system-prompt"), false, JSON.stringify(persona));
		}
	});

	it("connects the configured MCP servers only when the ask wants them, as the one built-in extension", () => {
		const withMcp = piArgs(request({ mcp: true }));

		assert.deepEqual(withMcp.slice(withMcp.indexOf("--approve")), ["--approve", "--no-extensions", "--extension", "builtin:mcp"]);
		assert.equal(piArgs(request({ mcp: false })).includes("builtin:mcp"), false);
		assert.equal(piArgs(request({ mcp: false })).includes("--no-mcp"), false);
	});

	it("lets the child read project-local configuration only when the project is trusted", () => {
		assert.equal(piArgs(request({ trusted: true })).includes("--approve"), true);
		assert.equal(piArgs(request({ trusted: true })).includes("--no-approve"), false);
		assert.equal(piArgs(request({ trusted: false })).includes("--no-approve"), true);
		assert.equal(piArgs(request({ trusted: false })).includes("--approve"), false);
	});

	it("loads no discovered extension unless the setting says the child may, and then keeps MCP off unless the ask wants it", () => {
		const closed = piArgs(request(), options({ childExtensions: "none" }));
		const openWithoutMcp = piArgs(request({ mcp: false }), options({ childExtensions: "user" }));
		const openWithMcp = piArgs(request({ mcp: true }), options({ childExtensions: "user" }));

		assert.deepEqual(closed.slice(closed.indexOf("--approve")), ["--approve", "--no-extensions"]);
		assert.deepEqual(openWithoutMcp.slice(openWithoutMcp.indexOf("--approve")), ["--approve", "--no-mcp"]);
		assert.deepEqual(openWithMcp.slice(openWithMcp.indexOf("--approve")), ["--approve", "--extension", "builtin:mcp"]);
	});

	it("ends the command line with exactly one of three tails, by the extensions setting and the MCP of the ask", () => {
		const tails: Record<string, string[]> = {
			"none/off": ["--no-extensions"],
			"none/on": ["--no-extensions", "--extension", "builtin:mcp"],
			"user/off": ["--no-mcp"],
			"user/on": ["--extension", "builtin:mcp"],
		};
		for (const [situation, tail] of Object.entries(tails)) {
			const [childExtensions, mcp] = situation.split("/") as [WorkflowSettings["childExtensions"], "on" | "off"];
			const args = piArgs(request({ mcp: mcp === "on" }), options({ childExtensions }));

			// `--no-mcp` comes exactly when `--no-extensions` is dropped, and `builtin:mcp` exactly when the ask wants MCP.
			assert.deepEqual(args.slice(args.indexOf("--approve") + 1), tail, situation);
			assert.equal(args.includes("--no-extensions"), tail.includes("--no-extensions"), situation);
			assert.equal(args.includes("--no-mcp"), tail.includes("--no-mcp"), situation);
			assert.equal(args.includes("builtin:mcp"), mcp === "on", situation);
		}
	});

	it("passes the excluded tools only when there are any, after the tools themselves", () => {
		const args = piArgs(request(), options({ tools: ["read"], excluded: ["bash", "mcp__*"] }));

		assert.deepEqual(args.slice(0, 13), [
			"--mode",
			"rpc",
			"--session-dir",
			`${RUN_DIR}/sessions`,
			"--session-id",
			AGENT_KEY,
			"--tools",
			"read,workflow_result,workflow_ask",
			"--no-skills",
			"--no-prompt-templates",
			"--no-context-files",
			"--exclude-tools",
			"bash,mcp__*",
		]);
		assert.equal(piArgs(request(), options({ excluded: [] })).includes("--exclude-tools"), false);
		assert.equal(piArgs(request(), options()).includes("--exclude-tools"), false);
	});

	it("names the two protocol tools once each, after the working tools", () => {
		const args = piArgs(request(), options({ tools: ["workflow_ask", "read", "read", "workflow_result"] }));

		assert.equal(args[7], "workflow_ask,read,workflow_result");
	});

	it("uses the child extension of this package when no other is given, which is a file that exists", async () => {
		const args = piArgs(request(), { tools: ["read"], childExtensions: "none" });
		const path = args[args.indexOf("--extension") + 1];

		assert.equal(path.endsWith(join("subagent", "child-extension.ts")), true);
		await readFile(path, "utf8");
	});

	it("puts the arguments of the runtime in front of the pi arguments", () => {
		const invocation = buildInvocation(request(), options(), { command: "/opt/node/bin/node", prefix: ["/opt/pi/cli.js"] });

		assert.equal(invocation.command, "/opt/node/bin/node");
		assert.deepEqual(invocation.args.slice(0, 3), ["/opt/pi/cli.js", "--mode", "rpc"]);
	});
});

describe("runDirectoryOf, askDirectory, and the model, thinking, and persona of an ask", () => {
	it("derives the run directory from the session directory, and the ask directory from the run and the ask", () => {
		assert.equal(runDirectoryOf({ sessionDir: `${RUN_DIR}/sessions` }), RUN_DIR);
		assert.equal(askDirectory(RUN_DIR, "ask-1"), ASK_DIR);
		assert.equal(askDirectory("/runs", "ask-2"), "/runs/asks/ask-2");
	});

	it("takes the model and the thinking level of the agent over the session's, and takes a blank as nothing", () => {
		assert.equal(modelOf({ model: "acme/agent-model", defaultModel: "acme/session-model" }), "acme/agent-model");
		assert.equal(modelOf({ model: "  ", defaultModel: "acme/session-model" }), "acme/session-model");
		assert.equal(modelOf({ model: "acme/agent-model" }), "acme/agent-model");
		assert.equal(modelOf({}), undefined);
		assert.equal(thinkingOf({ thinking: "high", defaultThinking: "medium" }), "high");
		assert.equal(thinkingOf({ thinking: " ", defaultThinking: "medium" }), "medium");
		assert.equal(thinkingOf({ thinking: "high" }), "high");
		assert.equal(thinkingOf({}), undefined);
	});

	it("has a persona only when the agent says something", () => {
		assert.equal(personaOf({ persona: "You are strict." }), "You are strict.");
		assert.equal(personaOf({ persona: " \n\t" }), undefined);
		assert.equal(personaOf({}), undefined);
	});
});

describe("piInvocation", () => {
	it("starts the script the process was started with under the executable of the process when that file exists", () => {
		const entry = fileURLToPath(import.meta.url);

		assert.deepEqual(piInvocation({ execPath: "/opt/node/bin/node", entry }), { command: "/opt/node/bin/node", prefix: [entry] });
	});

	it("starts the executable itself when it is not a plain node or bun, because it is pi", () => {
		assert.deepEqual(piInvocation({ execPath: "/usr/local/bin/pi", entry: "/$bunfs/root/pi" }), {
			command: "/usr/local/bin/pi",
			prefix: [],
		});
		assert.deepEqual(piInvocation({ execPath: "/usr/local/bin/pi" }), { command: "/usr/local/bin/pi", prefix: [] });
	});

	it("starts pi from the path when the runtime is a plain node or bun and its script cannot be run again", () => {
		assert.deepEqual(piInvocation({ execPath: "/opt/node/bin/node", entry: undefined }), { command: "pi", prefix: [] });
		assert.deepEqual(piInvocation({ execPath: "/opt/node/bin/node", entry: join(tmpdir(), "no-such-script.js") }), {
			command: "pi",
			prefix: [],
		});
		assert.deepEqual(piInvocation({ execPath: "/opt/nodejs/node.exe", entry: "/nope/cli.js" }), { command: "pi", prefix: [] });
		assert.deepEqual(piInvocation({ execPath: "/Users/me/.bun/bin/bun", entry: "/missing.js" }), { command: "pi", prefix: [] });
	});

	it("starts pi from the path for the entry a bun-compiled binary reports, which is inside its own file system and not a file", () => {
		assert.deepEqual(piInvocation({ execPath: "/opt/node/bin/bun", entry: "/$bunfs/root/cli.js" }), {
			command: "pi",
			prefix: [],
		});
		assert.deepEqual(piInvocation({ execPath: "/opt/bun.exe", entry: "B:/~BUN/root/cli.js" }), { command: "pi", prefix: [] });
	});

	it("reads the runtime of the current process when none is given", () => {
		assert.deepEqual(piInvocation(), piInvocation({ execPath: process.execPath, entry: process.argv[1] }));
	});
});

describe("childEnvironment", () => {
	it("is the environment of the parent with the two variables the child extension reads", () => {
		assert.deepEqual(childEnvironment("/asks/ask-1", { PATH: "/bin", HOME: "/home/me" }), {
			PATH: "/bin",
			HOME: "/home/me",
			PI_SUBFLOW_CHILD: "1",
			PI_SUBFLOW_CHILD_CONFIG: "/asks/ask-1/config.json",
		});
		assert.equal(CHILD_ENV, "PI_SUBFLOW_CHILD");
		assert.equal(CHILD_CONFIG_ENV, "PI_SUBFLOW_CHILD_CONFIG");
	});

	it("leaves out a variable of the parent that has no value", () => {
		assert.deepEqual(childEnvironment("/asks/ask-1", { EMPTY: undefined, KEPT: "1" }), {
			KEPT: "1",
			PI_SUBFLOW_CHILD: "1",
			PI_SUBFLOW_CHILD_CONFIG: "/asks/ask-1/config.json",
		});
	});

	it("overrides the two variables when the parent is a subagent itself", () => {
		const env = childEnvironment("/asks/ask-1", { PI_SUBFLOW_CHILD: "0", PI_SUBFLOW_CHILD_CONFIG: "/asks/other/config.json" });

		assert.equal(env.PI_SUBFLOW_CHILD, "1");
		assert.equal(env.PI_SUBFLOW_CHILD_CONFIG, "/asks/ask-1/config.json");
	});

	it("is what the invocation starts the child with", () => {
		const invocation = buildInvocation(request(), options());

		assert.deepEqual(invocation.env, childEnvironment(ASK_DIR));
		assert.equal(invocation.env.PI_SUBFLOW_CHILD_CONFIG, `${ASK_DIR}/config.json`);
		assert.equal(invocation.env.PATH, process.env.PATH);
	});
});

describe("writeAskFiles", () => {
	it("writes the configuration of the ask with tab indentation and a closing newline", async () => {
		const runDir = await temporary();
		const sessionDir = join(runDir, "sessions");
		const askDir = join(runDir, "asks", "ask-1");
		const schema = { type: "array", items: { type: "string" } };

		await writeAskFiles(
			request({ sessionDir, result: { kind: "json", schema }, maxToolCalls: 5, persona: "You are strict." }),
			askDir,
		);

		const text = await readFile(join(askDir, CONFIG_FILE), "utf8");
		assert.deepEqual(JSON.parse(text), {
			runId: "wf-0123456789ab",
			askId: "ask-1",
			agentKey: AGENT_KEY,
			questionsDir: join(runDir, "questions"),
			answersDir: join(runDir, "answers"),
			notesDir: join(runDir, "notes"),
			maxToolCalls: 5,
			maxQuestions: 3,
			result: { kind: "json", schema },
		});
		assert.equal(text.endsWith("}\n"), true);
		assert.equal(text.includes('\n\t"runId"'), true);
		assert.equal(await readFile(join(askDir, PERSONA_FILE), "utf8"), "You are strict.");
	});

	it("writes a text ask as one and names no tool budget when there is none", async () => {
		for (const maxToolCalls of [undefined, 0, -1, 1.5]) {
			const config = buildChildConfig(request({ maxToolCalls }), RUN_DIR);

			assert.deepEqual(config, {
				runId: "wf-0123456789ab",
				askId: "ask-1",
				agentKey: AGENT_KEY,
				questionsDir: `${RUN_DIR}/questions`,
				answersDir: `${RUN_DIR}/answers`,
				notesDir: `${RUN_DIR}/notes`,
				maxQuestions: 3,
				result: { kind: "text" },
			});
		}
	});

	it("names the tool calls earlier attempts of the ask made beside its budget, and nothing of them when there is nothing to carry over", () => {
		const config = buildChildConfig(request({ maxToolCalls: 5, toolCallsUsed: 3 }), RUN_DIR);

		assert.equal(config.maxToolCalls, 5);
		assert.equal(config.toolCallsUsed, 3);

		// Nothing used, nothing said, and a value that is no count is not one either: the child then counts from zero.
		for (const toolCallsUsed of [undefined, 0, -1, 1.5, Number.NaN]) {
			const carried = buildChildConfig(request({ maxToolCalls: 5, toolCallsUsed }), RUN_DIR);
			assert.equal("toolCallsUsed" in carried, false, String(toolCallsUsed));
		}

		// Without a budget there is nothing to carry the count over to.
		assert.equal("toolCallsUsed" in buildChildConfig(request({ toolCallsUsed: 3 }), RUN_DIR), false);
	});

	it("writes no persona file when the agent has no persona, and removes the one of an earlier attempt", async () => {
		const runDir = await temporary();
		const sessionDir = join(runDir, "sessions");
		const askDir = join(runDir, "asks", "ask-1");
		await mkdir(askDir, { recursive: true });
		await writeFile(join(askDir, PERSONA_FILE), "old", "utf8");

		await writeAskFiles(request({ sessionDir, persona: undefined }), askDir);

		await assert.rejects(readFile(join(askDir, PERSONA_FILE), "utf8"), { code: "ENOENT" });
		assert.equal(JSON.parse(await readFile(join(askDir, CONFIG_FILE), "utf8")).askId, "ask-1");
	});

	it("removes the result of an earlier attempt of the same ask, so that it is never read as the result of this one", async () => {
		const runDir = await temporary();
		const askDir = join(runDir, "asks", "ask-1");
		await mkdir(askDir, { recursive: true });
		await writeFile(join(askDir, RESULT_FILE), '{"verdict":"approve"}', "utf8");

		await writeAskFiles(
			request({ sessionDir: join(runDir, "sessions"), result: { kind: "json", schema: OBJECT_SCHEMA } }),
			askDir,
		);

		await assert.rejects(readFile(join(askDir, RESULT_FILE), "utf8"), { code: "ENOENT" });
	});

	it("creates the ask directory and every directory on the way to it", async () => {
		const runDir = await temporary();
		const askDir = join(runDir, "asks", "nested", "ask-1");

		await writeAskFiles(request({ sessionDir: join(runDir, "sessions") }), askDir);

		assert.equal((await readFile(join(askDir, CONFIG_FILE), "utf8")).length > 0, true);
	});
});

describe("findSessionFile", () => {
	it("returns the session file pi names after the agent key", async () => {
		const sessionDir = await temporary();
		const path = join(sessionDir, `2026-11-24T10-00-00-000Z_${AGENT_KEY}.jsonl`);
		await writeFile(path, "", "utf8");

		assert.equal(await findSessionFile(sessionDir, AGENT_KEY), path);
	});

	it("returns the newest of the files of the agent", async () => {
		const sessionDir = await temporary();
		const older = join(sessionDir, `1_${AGENT_KEY}.jsonl`);
		const newer = join(sessionDir, `2_${AGENT_KEY}.jsonl`);
		await writeFile(older, "", "utf8");
		await writeFile(newer, "", "utf8");
		await utimes(older, 10, 10);
		await utimes(newer, 20, 20);

		assert.equal(await findSessionFile(sessionDir, AGENT_KEY), newer);
	});

	it("ignores files of other agents, files of other kinds, and a directory that looks like a session file", async () => {
		const sessionDir = await temporary();
		const key = "a-3-5-1";
		const own = join(sessionDir, `1_${key}.jsonl`);
		await writeFile(join(sessionDir, `1_a-3-5-10.jsonl`), "", "utf8");
		await writeFile(join(sessionDir, `1_x${key}.jsonl`), "", "utf8");
		await writeFile(join(sessionDir, `1_${key}.jsonl.bak`), "", "utf8");
		await writeFile(join(sessionDir, `1_${key}.json`), "", "utf8");
		await mkdir(join(sessionDir, `0_${key}.jsonl`), { recursive: true });
		await utimes(join(sessionDir, `0_${key}.jsonl`), 99, 99);
		await writeFile(own, "", "utf8");

		assert.equal(await findSessionFile(sessionDir, key), own);
	});

	it("returns undefined when the directory has no session of the agent, or cannot be read", async () => {
		const sessionDir = await temporary();
		await writeFile(join(sessionDir, "1_other.jsonl"), "", "utf8");

		assert.equal(await findSessionFile(sessionDir, AGENT_KEY), undefined);
		assert.equal(await findSessionFile(join(sessionDir, "missing"), AGENT_KEY), undefined);
	});

	it("skips a session file it cannot look at, such as a symlink that points nowhere", async () => {
		const sessionDir = await temporary();
		await symlink(join(sessionDir, "no-such-target"), join(sessionDir, `1_${AGENT_KEY}.jsonl`));

		assert.equal(await findSessionFile(sessionDir, AGENT_KEY), undefined);
	});

	it("follows a symlink to the session file it points at", async () => {
		const sessionDir = await temporary();
		const target = join(sessionDir, "session-store.jsonl");
		await writeFile(target, "", "utf8");
		const link = join(sessionDir, `1_${AGENT_KEY}.jsonl`);
		await symlink(target, link);

		assert.equal(await findSessionFile(sessionDir, AGENT_KEY), link);
	});
});

describe("relocateSession", () => {
	/** A line of a session file of pi: one message. */
	const entry = (role: string, text: string): string =>
		JSON.stringify({ type: "message", id: `m-${text}`, message: { role, content: text } });

	/** The header of a session file of pi as pi writes it: one line, with the directory the session was started in. */
	const headerLine = (cwd: string | undefined): string =>
		JSON.stringify({
			type: "session",
			version: 3,
			id: AGENT_KEY,
			timestamp: "2026-11-26T10-00-00.000Z",
			...(cwd === undefined ? {} : { cwd }),
		});

	/** The lines of a file, without the line feed that ends the last one. */
	async function linesOf(path: string): Promise<string[]> {
		return (await readFile(path, "utf8")).split("\n").slice(0, -1);
	}

	/** A run directory with a worktree of the agent and a directory of sessions, as an amend leaves them. */
	async function amended(): Promise<{ root: string; sessionDir: string; worktree: string; before: string }> {
		const root = await temporary();
		const sessionDir = join(root, "new-run", "sessions");
		const worktree = join(root, "new-run", "worktrees", AGENT_KEY);
		await mkdir(sessionDir, { recursive: true });
		await mkdir(worktree, { recursive: true });
		return { root, sessionDir, worktree, before: join(root, "old-run", "worktrees", AGENT_KEY) };
	}

	it("gives the newest session of the agent the directory of the ask for its own when its header names another, and changes nothing else", async () => {
		const { sessionDir, worktree, before } = await amended();
		const entries = [entry("user", "Review the diff."), entry("assistant", "It looks good.")];
		const file = join(sessionDir, `2026-11-26T10-00-00-000Z_${AGENT_KEY}.jsonl`);
		await writeFile(file, `${[headerLine(before), ...entries].join("\n")}\n`, "utf8");

		assert.equal(await relocateSession(request({ sessionDir, cwd: worktree })), true);

		// The directory is written the way the child reports its own, by its real path, because that is what pi compares it with.
		assert.deepEqual(await linesOf(file), [headerLine(await realpath(worktree)), ...entries]);
		assert.equal(await readFile(file, "utf8"), `${[headerLine(await realpath(worktree)), ...entries].join("\n")}\n`);
		assert.deepEqual(await readdir(sessionDir), [basename(file)]);
	});

	it("leaves the session alone when its header already names the directory of the ask, which the driver may reach through a link", async () => {
		const { sessionDir, worktree } = await amended();
		const file = join(sessionDir, `1_${AGENT_KEY}.jsonl`);
		const text = `${[headerLine(await realpath(worktree)), entry("user", "Review the diff.")].join("\n")}\n`;
		await writeFile(file, text, "utf8");
		// Ten seconds after the epoch: `utimes` takes seconds.
		await utimes(file, 10, 10);
		const link = join(dirname(worktree), "linked-worktree");
		await symlink(worktree, link);

		assert.equal(await relocateSession(request({ sessionDir, cwd: worktree })), false);
		assert.equal(await relocateSession(request({ sessionDir, cwd: link })), false);
		assert.equal(await relocateSession(request({ sessionDir, cwd: `${worktree}${sep}` })), false);

		assert.equal(await readFile(file, "utf8"), text);
		assert.equal((await stat(file)).mtimeMs, 10_000);
	});

	it("moves the newest session of the agent alone: an older one of the agent and one of another agent keep their header", async () => {
		const { sessionDir, worktree, before } = await amended();
		const older = join(sessionDir, `1_${AGENT_KEY}.jsonl`);
		const newest = join(sessionDir, `2_${AGENT_KEY}.jsonl`);
		const other = join(sessionDir, `1_other-agent.jsonl`);
		for (const [path, at] of [
			[older, 10],
			[newest, 20],
			[other, 30],
		] as const) {
			await writeFile(path, `${headerLine(before)}\n`, "utf8");
			await utimes(path, at, at);
		}

		assert.equal(await relocateSession(request({ sessionDir, cwd: worktree })), true);

		assert.equal((await linesOf(newest))[0], headerLine(await realpath(worktree)));
		assert.equal((await linesOf(older))[0], headerLine(before));
		assert.equal((await linesOf(other))[0], headerLine(before));
	});

	it("does nothing when the agent has no session yet, and when the directory of the ask is gone", async () => {
		const { root, sessionDir, worktree, before } = await amended();
		const file = join(sessionDir, `1_${AGENT_KEY}.jsonl`);
		await writeFile(file, `${headerLine(before)}\n`, "utf8");

		assert.equal(await relocateSession(request({ sessionDir: join(root, "no-sessions"), cwd: worktree })), false);
		assert.equal(await relocateSession(request({ sessionDir, cwd: join(root, "gone") })), false);
		assert.equal((await linesOf(file))[0], headerLine(before));
	});

	it("gives a header that names no directory the directory of the ask", async () => {
		const { sessionDir, worktree } = await amended();
		const file = join(sessionDir, `1_${AGENT_KEY}.jsonl`);
		await writeFile(file, `${headerLine(undefined)}\n`, "utf8");

		assert.equal(await relocateSession(request({ sessionDir, cwd: worktree })), true);

		assert.deepEqual(await linesOf(file), [headerLine(await realpath(worktree))]);
	});

	it("follows a link to the session file, which stays a link", async () => {
		const { sessionDir, worktree, before } = await amended();
		const target = join(sessionDir, "session-store.jsonl");
		const link = join(sessionDir, `1_${AGENT_KEY}.jsonl`);
		await writeFile(target, `${headerLine(before)}\n`, "utf8");
		await symlink(basename(target), link);

		assert.equal(await relocateSession(request({ sessionDir, cwd: worktree })), true);

		assert.equal((await lstat(link)).isSymbolicLink(), true);
		assert.equal((await linesOf(target))[0], headerLine(await realpath(worktree)));
	});

	it("leaves alone a file whose first line is not the header of a session, and one whose header names another agent", async () => {
		const { sessionDir, worktree, before } = await amended();
		const broken = join(sessionDir, `1_${AGENT_KEY}.jsonl`);
		await writeFile(broken, "not a session file\n", "utf8");
		assert.equal(await relocateSession(request({ sessionDir, cwd: worktree })), false);
		assert.equal(await readFile(broken, "utf8"), "not a session file\n");

		await writeFile(broken, `${JSON.stringify({ type: "session", version: 3, id: "someone-else", cwd: before })}\n`, "utf8");
		assert.equal(await relocateSession(request({ sessionDir, cwd: worktree })), false);
		assert.deepEqual(await linesOf(broken), [JSON.stringify({ type: "session", version: 3, id: "someone-else", cwd: before })]);
	});
});

describe("formatInstructions", () => {
	it("is the instructions of a text ask as they are", () => {
		assert.equal(formatInstructions(request({ instructions: "Review the diff.\n" })), "Review the diff.");
	});

	it("tells a typed ask to submit its answer through workflow_result in a paragraph of its own", () => {
		const text = formatInstructions(
			request({ instructions: "Review the diff.", result: { kind: "json", schema: OBJECT_SCHEMA } }),
		);

		assert.equal(text, `Review the diff.\n\n${RESULT_SENTENCE}`);
	});

	it("tells an ask with an output file to write the full report there and to answer with a summary, naming the path as it was given", () => {
		const text = formatInstructions(request({ instructions: "Review the diff.", outputPath: "/workspace/docs/report.md" }));

		assert.equal(
			text,
			"Review the diff.\n\nWrite your full report to the file /workspace/docs/report.md and answer with a short summary of it.",
		);
	});

	it("resolves nothing itself: a relative output path is named as the driver passed it", () => {
		const text = formatInstructions(request({ outputPath: "docs/report.md", cwd: "/workspace" }));

		assert.equal(
			text,
			"Review the diff.\n\nWrite your full report to the file docs/report.md and answer with a short summary of it.",
		);
	});

	it("puts what a typed ask with an output file expects in one paragraph, the tool before the file", () => {
		const text = formatInstructions(
			request({
				instructions: "Review the diff.",
				result: { kind: "json", schema: OBJECT_SCHEMA },
				outputPath: "/workspace/report.md",
			}),
		);

		assert.equal(
			text,
			`Review the diff.\n\n${RESULT_SENTENCE} Write your full report to the file /workspace/report.md and answer with a short summary of it.`,
		);
	});

	it("says nothing about an output file when the path is blank", () => {
		assert.equal(formatInstructions(request({ outputPath: "  " })), "Review the diff.");
	});

	it("says only what the answer must be when the instructions are nothing but space", () => {
		assert.equal(
			formatInstructions(request({ instructions: " \n ", result: { kind: "json", schema: OBJECT_SCHEMA } })),
			RESULT_SENTENCE,
		);
	});

	it("keeps the instructions of several paragraphs and trims only their end", () => {
		assert.equal(formatInstructions(request({ instructions: "  First.\n\nSecond.\n\n" })), "  First.\n\nSecond.");
	});
});

describe("effectiveTools", () => {
	const settings: WorkflowSettings = { ...DEFAULT_SETTINGS };

	it("uses the tools of the settings when the agent names none", () => {
		assert.deepEqual(effectiveTools({}, settings, "darwin"), ["read", "bash", "edit", "write", "grep", "find", "ls"]);
	});

	it("adds powershell to the tools of the settings on Windows", () => {
		assert.deepEqual(effectiveTools({}, settings, "win32"), [
			"read",
			"bash",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"powershell",
		]);
	});

	it("lets the tools of an agent definition replace the tools of the settings, on every platform", () => {
		assert.deepEqual(effectiveTools({ tools: ["grep", "read"] }, settings, "win32"), ["grep", "read"]);
	});

	it("removes the excluded tools from either list and names no tool twice", () => {
		const excluding: WorkflowSettings = { ...settings, childExcludeTools: ["bash", "ls"] };

		assert.deepEqual(effectiveTools({}, excluding, "darwin"), ["read", "edit", "write", "grep", "find"]);
		assert.deepEqual(effectiveTools({ tools: ["bash", "read", "read", "ls"] }, excluding, "darwin"), ["read"]);
	});

	it("drops an empty name", () => {
		assert.deepEqual(effectiveTools({ tools: ["read", ""] }, settings, "darwin"), ["read"]);
	});

	it("refuses a +name or -name entry: with the plain protocol tools the list would mix the two forms, which pi refuses to start", () => {
		assert.throws(() => effectiveTools({ tools: ["read", "+write"] }, settings, "darwin"), /\+write/);
		assert.throws(() => effectiveTools({ tools: ["-read", "grep"] }, settings, "darwin"), /-read/);
		assert.throws(() => effectiveTools({}, { ...settings, childTools: ["+codemode"] }, "darwin"), /\+codemode/);
	});

	it("lets a definition that names no tool at all have none, while one that leaves the field out takes the tools of the settings", () => {
		const ofSettings = ["read", "bash", "edit", "write", "grep", "find", "ls"];

		assert.deepEqual(effectiveTools({ tools: [] }, settings, "darwin"), []);
		assert.deepEqual(effectiveTools({ tools: [] }, { ...settings, childExcludeTools: ["bash"] }, "win32"), []);
		assert.deepEqual(effectiveTools({}, settings, "darwin"), ofSettings);
		assert.equal(piArgs(request({ tools: [] }), options({ tools: [] }))[7], "workflow_result,workflow_ask");
	});
});

describe("hasToolBudget", () => {
	it("is true for a positive whole number and false for zero, a negative number, a fraction, or nothing", () => {
		assert.equal(hasToolBudget(1), true);
		assert.equal(hasToolBudget(25), true);
		for (const value of [0, -1, 1.5, Number.NaN, undefined]) {
			assert.equal(hasToolBudget(value), false, String(value));
		}
	});
});

describe("resultParameters", () => {
	it("is the schema of the ask itself when its top level is an object, and the answer is taken as it was submitted", () => {
		assert.equal(resultIsWrapped(OBJECT_SCHEMA), false);
		assert.deepEqual(resultParameters(OBJECT_SCHEMA), OBJECT_SCHEMA);
		assert.deepEqual(unwrapResult({ verdict: "approve", blockers: [] }, OBJECT_SCHEMA), { verdict: "approve", blockers: [] });
	});

	it("puts a schema whose top level is not an object behind one value property, and takes the answer out from behind it", () => {
		const schema = { type: "array", items: { type: "string" } };

		assert.equal(resultIsWrapped(schema), true);
		assert.deepEqual(resultParameters(schema), {
			type: "object",
			properties: { value: schema },
			required: ["value"],
			additionalProperties: false,
		});
		assert.deepEqual(unwrapResult({ value: ["a", "b"] }, schema), ["a", "b"]);
	});

	it("wraps every other top level the compiler can produce: a union, a literal, and a bare boolean", () => {
		const union = { anyOf: [{ type: "string" }, { type: "number" }] };
		const literal = { type: "string", enum: ["approve", "reject"] };

		assert.equal(resultIsWrapped(union), true);
		assert.equal(resultIsWrapped(literal), true);
		assert.equal(resultIsWrapped(true), true);
		assert.deepEqual(unwrapResult({ value: null }, union), null);
	});

	it("returns undefined for a wrapped answer that was submitted without its value property", () => {
		assert.equal(unwrapResult("bare answer", { type: "string" }), undefined);
		assert.equal(unwrapResult(undefined, { type: "string" }), undefined);
	});
});

describe("writeJsonFile", () => {
	it("writes JSON with tab indentation and a closing newline, and leaves no temporary file behind", async () => {
		const directory = await temporary();
		const path = join(directory, "config.json");

		await writeJsonFile(path, { askId: "ask-1", result: { kind: "text" } });

		assert.equal(await readFile(path, "utf8"), '{\n\t"askId": "ask-1",\n\t"result": {\n\t\t"kind": "text"\n\t}\n}\n');
		assert.deepEqual(await readdir(directory), ["config.json"]);
	});

	it("lets two writes to one path go on at once, as a tool call pi runs twice in parallel would: both finish and the file is whole", async () => {
		const directory = await temporary();
		const path = join(directory, "result.json");

		// With one temporary file for both, the rename of the second write would find nothing to rename.
		await Promise.all([writeJsonFile(path, { verdict: "approve" }), writeJsonFile(path, { verdict: "reject" })]);

		const text = await readFile(path, "utf8");
		assert.ok(['{\n\t"verdict": "approve"\n}\n', '{\n\t"verdict": "reject"\n}\n'].includes(text), text);
		assert.deepEqual(await readdir(directory), ["result.json"]);
	});

	it("writes into a directory of any depth once the directory exists, and fails when it does not", async () => {
		const directory = await temporary();

		await assert.rejects(writeJsonFile(join(directory, "missing", "config.json"), {}), { code: "ENOENT" });
	});
});
