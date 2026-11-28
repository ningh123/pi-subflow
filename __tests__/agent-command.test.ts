import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";

import { registerAgentCommand } from "../agent-command.ts";
import { commandOutputFor, OUTPUT_ENTRY_TYPE } from "../notify.ts";
import type { WorkflowSettings } from "../settings.ts";
import { DEFAULT_SETTINGS } from "../settings.ts";
import type { AgentDefinition, AgentDefinitionEntry, InvalidAgentDefinition } from "../subagent/agents.ts";
import type { Engine } from "../tools.ts";

/** The environment variable pi reads its agent directory from. */
const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

/** Where the stand-in for the session works, and that it does not trust the project. */
const CWD = "/project";

/** The modes the command names for a call that asks for another, or misuses one. */
const MODES = [
	"/agent list                    every definition, and every file that cannot be used",
	"/agent show <name>             one definition as it resolves in this session",
	"/agent create <name> [--scope project|user]   open an authoring the model drafts in",
	"/agent edit <name>             open an authoring over an existing definition",
	"/agent remove <name>           move the file to .trash, after your confirmation",
	"/agent cancel                  end an open authoring, writing nothing",
	"/agent disable <name>          keep a definition from spawning",
	"/agent enable <name>           let a disabled definition spawn again",
];

/** A definition that sets every optional field. */
const REVIEWER: AgentDefinition = {
	name: "reviewer",
	description: "Reviews a diff for defects.\n\nIt says\twhich file and which line.",
	whenToUse: "Before a merge,\nafter the tests pass",
	tools: ["read", "grep", "bash"],
	model: "anthropic/claude-sonnet-4-5",
	thinking: "high",
	mcp: true,
	maxToolCalls: 40,
	context: "fork",
	label: "Diff reader",
	systemPrompt: "You review diffs.\nReport only defects.\r\nThird line.\rFourth line.",
	path: `${CWD}/.pi/agents/reviewer.md`,
	scope: "project",
};

/** A definition that sets no optional field: everything else comes from the settings, or from the run. */
const JUDGE: AgentDefinition = {
	name: "judge",
	description: "审查一次改动\n\n只报告缺陷。",
	systemPrompt: "",
	path: "/Users/ning/.pi/agent/agents/judge.md",
	scope: "user",
};

/** A definition that names no tool and no model, with a prompt of one line. */
const SCOUT: AgentDefinition = {
	name: "scout",
	description: "Looks around 🧭",
	tools: [],
	systemPrompt: "Look.",
	path: `${CWD}/.pi/agents/scout.md`,
	scope: "project",
};

/** A file that cannot be a definition, and why. */
const BROKEN: InvalidAgentDefinition = {
	name: "fixer",
	path: `${CWD}/.pi/agents/fixer.md`,
	scope: "project",
	reason: "`description` is missing; it must say in one paragraph what the agent does.",
};

/** The settings of a session that names what a definition leaves out. */
const SETTING_EVERYTHING: WorkflowSettings = {
	...DEFAULT_SETTINGS,
	childTools: ["read", "bash", "grep"],
	childExcludeTools: ["bash"],
	childMcp: true,
	subagentModel: "openai/gpt-5",
};

/** The tools of the definitions the settings above leave, on this platform. */
const KEPT_TOOLS = process.platform === "win32" ? "read, grep, powershell" : "read, grep";

/** The lines of `show` for a definition, from its title on: every field, then the system prompt. */
const REVIEWER_LINES = [
	`reviewer · project · ${CWD}/.pi/agents/reviewer.md`,
	"version      1",
	"name         reviewer",
	"description  Reviews a diff for defects. It says which file and which line.",
	"whenToUse    Before a merge, after the tests pass",
	"tools        read, grep, bash (definition)",
	"model        anthropic/claude-sonnet-4-5 (definition)",
	"thinking     high (definition)",
	"mcp          on (definition)",
	"maxToolCalls 40 per ask (definition)",
	"context      fork (definition)",
	"label        Diff reader (definition)",
	"enabled      enabled (or not set, which is the same)",
	"System prompt:",
	"You review diffs. Report only defects.",
	"Third line.",
	"Fourth line.",
];

const savedAgentDir = process.env[AGENT_DIR_VARIABLE];
const directories: string[] = [];

after(async () => {
	restoreAgentDir();
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-agent-command-"));
	directories.push(dir);
	return dir;
}

/** Points pi's agent directory at a new temporary directory, so no definition of the user is read. */
async function withAgentDir(): Promise<string> {
	const agentDir = join(await temporary(), "agent");
	process.env[AGENT_DIR_VARIABLE] = agentDir;
	return agentDir;
}

function restoreAgentDir(): void {
	if (savedAgentDir === undefined) delete process.env[AGENT_DIR_VARIABLE];
	else process.env[AGENT_DIR_VARIABLE] = savedAgentDir;
}

/** The frontmatter of a definition file that can be used, of the user's directory. */
const JUDGE_FILE = "version: 1\nname: judge\ndescription: Judges a test";

/** Writes a definition file of the user's definitions directory, and returns its path. */
async function userDefinition(agentDir: string, fileName: string, frontmatter: string): Promise<string> {
	const path = join(agentDir, "agents", fileName);
	await mkdir(join(agentDir, "agents"), { recursive: true });
	await writeFile(path, `---\n${frontmatter}\n---\nDo the work.\n`);
	return path;
}

/** A hand-written stand-in for the `pi` object an extension receives, which records what it is given. */
function fakePi() {
	const commands: { name: string; options: Omit<RegisteredCommand, "name" | "sourceInfo"> }[] = [];
	const entries: { customType: string; data: unknown }[] = [];
	const messages: Array<{ customType: string; content: string; display: boolean; options?: { triggerTurn?: boolean } }> = [];
	let activeTools: string[] = [];
	return {
		commands,
		entries,
		messages,
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			commands.push({ name, options });
		},
		appendEntry(customType: string, data?: unknown): void {
			entries.push({ customType, data });
		},
		sendMessage(message: { customType: string; content: string; display: boolean }, options?: { triggerTurn?: boolean }): void {
			messages.push({ ...message, ...(options === undefined ? {} : { options }) });
		},
		getActiveTools(): string[] {
			return [...activeTools];
		},
		setActiveTools(names: string[]): void {
			activeTools = [...names];
		},
		/** The active tools as they stand, for an assertion. */
		tools: (): string[] => [...activeTools],
	};
}

/**
 * Registers the command on a stand-in for `pi` over a stand-in for the engine. The engine holds only
 * what `/agent` may read, and lists every property it was asked for, so a test sees what was touched.
 */
function setup(
	definitions: readonly AgentDefinitionEntry[],
	settings: WorkflowSettings = { ...DEFAULT_SETTINGS },
	failure?: Error,
) {
	const fake = fakePi();
	const touched: string[] = [];
	const facts = {
		cwd: CWD,
		trusted: false,
		settings,
		agentDefinitions: (): AgentDefinitionEntry[] => {
			if (failure !== undefined) throw failure;
			return definitions.map((entry) => ({ ...entry }));
		},
	};
	const engine = new Proxy(facts, {
		get(target, key) {
			if (typeof key === "string") touched.push(key);
			return Reflect.get(target, key);
		},
	}) as unknown as Engine;
	const written: string[] = [];
	registerAgentCommand(fake as unknown as ExtensionAPI, engine, (pi, lines, mode) =>
		commandOutputFor(pi, lines, mode, (text) => {
			written.push(text);
		}),
	);
	const command = fake.commands.find((registered) => registered.name === "agent");
	assert.ok(command !== undefined, "/agent was not registered");
	/** Runs `/agent` with its arguments in a mode, as pi does; in the terminal UI unless a test says otherwise. What print mode writes is collected in `written`. The context a test hands in is used as it is. */
	const run = (
		args: string,
		mode: ExtensionCommandContext["mode"] = "tui",
		ctx?: Partial<ExtensionCommandContext>,
	): Promise<void> => Promise.resolve(command.options.handler(args, { mode, ...(ctx ?? {}) } as ExtensionCommandContext));
	/** What the command printed, one list of lines per entry it appended. */
	const printed = (): string[][] => fake.entries.map((entry) => (entry.data as { lines: string[] }).lines);
	return { fake, touched, run, printed, written };
}

describe("registerAgentCommand", () => {
	it("registers /agent once, with a description that says what it takes", () => {
		const { fake } = setup([REVIEWER]);

		assert.deepEqual(
			fake.commands.map((registered) => registered.name),
			["agent"],
		);
		assert.equal(
			fake.commands[0].options.description,
			"Agent definitions: list, show <name>; create <name>, edit <name>, remove <name>, cancel, disable <name>, enable <name>",
		);
	});

	it("prints through commandOutput alone, whatever the spacing and the mode, and no message to the model", async () => {
		const { fake, run, printed } = setup([REVIEWER]);

		await run("  list ", "tui");
		await run("list", "rpc");
		await run("list", "json");
		await run("show\treviewer  ", "rpc");

		assert.deepEqual(
			fake.entries.map((entry) => entry.customType),
			[OUTPUT_ENTRY_TYPE, OUTPUT_ENTRY_TYPE, OUTPUT_ENTRY_TYPE, OUTPUT_ENTRY_TYPE],
		);
		assert.deepEqual(printed(), [
			["reviewer · project · model anthropic/claude-sonnet-4-5 · Reviews a diff for defects."],
			["reviewer · project · model anthropic/claude-sonnet-4-5 · Reviews a diff for defects."],
			["reviewer · project · model anthropic/claude-sonnet-4-5 · Reviews a diff for defects."],
			REVIEWER_LINES,
		]);
	});

	it("prints in print mode to the standard output of pi, where nothing handles an entry: the list, a show, and an open of an authoring", async () => {
		const agentDir = await withAgentDir();
		await mkdir(join(agentDir, "agents"), { recursive: true });
		const real = await realpath(agentDir);
		const { run, printed, written, fake } = setup([REVIEWER]);

		await run("list", "print");
		await run("show reviewer", "print");
		await run("create reviewer", "print");

		/** What print mode writes for lines: the lines and a line break at the end. */
		const page = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

		assert.deepEqual(printed(), []);
		assert.deepEqual(written.slice(0, 2), [
			page(["reviewer · project · model anthropic/claude-sonnet-4-5 · Reviews a diff for defects."]),
			page(REVIEWER_LINES),
		]);
		// An authoring opens in print mode too: it is announced there, and the model is told to draft.
		assert.equal(
			written[2]?.startsWith(`✓ New agent reviewer · user scope · ${join(real, "agents", "reviewer.md")}`),
			true,
			written[2],
		);
		assert.equal(fake.messages.length, 1, "the model is told once to draft");
		assert.equal(fake.messages[0]?.customType, "pi-subflow-authoring");
		await run("cancel", "print");
	});

	it("writes what it prints in print mode to the standard output of the process itself, and keeps the standard output of json mode free of text", async () => {
		// A process of its own, as pi in print mode is: nothing of the test runner shares its output.
		const entry = join(import.meta.dirname, "..", "agent-command.ts");
		const script = (mode: "print" | "json"): string =>
			[
				`const { registerAgentCommand } = await import(${JSON.stringify(entry)});`,
				"const commands = new Map();",
				'const pi = { registerCommand: (name, options) => commands.set(name, options), appendEntry: (type, data) => process.stderr.write("ENTRY " + JSON.stringify([type, data]) + String.fromCharCode(10)), sendMessage() { throw new Error("nothing may reach the model"); } };',
				'const engine = { cwd: "/project", trusted: false, settings: {}, agentDefinitions: () => [{ name: "judge", description: "Judges a test", systemPrompt: "Do the work.", path: "/agent/agents/judge.md", scope: "user" }] };',
				"registerAgentCommand(pi, engine);",
				`await commands.get("agent").handler("list", { mode: ${JSON.stringify(mode)} });`,
			].join("\n");
		const inAProcess = (mode: "print" | "json"): Promise<{ stdout: string; stderr: string }> =>
			new Promise((resolve, reject) => {
				execFile(process.execPath, ["--no-warnings", "--input-type=module", "-e", script(mode)], (error, stdout, stderr) => {
					if (error !== null) reject(new Error(`the process ended with ${error.code}: ${stderr}`));
					else resolve({ stdout, stderr });
				});
			});
		const line = "judge · user · Judges a test\n";

		const printed = await inAProcess("print");
		assert.equal(printed.stdout, line, "the line is the standard output of the process");
		assert.equal(printed.stderr, "", "nothing is appended in print mode");
		const streamed = await inAProcess("json");
		assert.equal(streamed.stdout, "", "the standard output of json mode carries no text");
		assert.match(streamed.stderr, /^ENTRY \["pi-subflow-output",\{"lines":\[.*\]\}\]\n$/, "the entry goes out as ever");
	});
});

describe("list", () => {
	it("prints one line per definition in the order the engine lists them, and a file that cannot be used with its reason", async () => {
		const { run, printed, touched } = setup([REVIEWER, BROKEN, JUDGE]);

		await run("list");

		assert.deepEqual(touched, ["agentDefinitions"]);
		assert.deepEqual(printed(), [
			[
				"reviewer · project · model anthropic/claude-sonnet-4-5 · Reviews a diff for defects.",
				`! fixer · project · ${CWD}/.pi/agents/fixer.md cannot be used: \`description\` is missing; it must say in one paragraph what the agent does.`,
				"judge · user · 审查一次改动",
			],
		]);
	});

	it("takes the model from the definition only when the file names one, and keeps the first line only", async () => {
		const { run, printed } = setup([SCOUT, { ...JUDGE, description: "\n  🧭 Looks first.\n\nThen reports." }]);

		await run("list");

		assert.deepEqual(printed(), [["scout · project · Looks around 🧭", "judge · user · 🧭 Looks first."]]);
	});

	it("says that no definition is defined here, where to put one, and what it holds", async () => {
		const agentDir = await withAgentDir();
		const { run, printed } = setup([]);

		await run("list");

		assert.deepEqual(printed(), [
			[
				"No agent definition is defined here.",
				"Create one with /agent create <name>, or by hand: a Markdown file named <name>.md with YAML frontmatter (version, name, description; optionally whenToUse, tools, model, thinking, mcp, maxToolCalls, enabled) and the system prompt as its body.",
				`Put it in ${CWD}/.pi/agents (project; read only when the project is trusted) or in ${agentDir}/agents (user).`,
			],
		]);
	});
});

describe("show", () => {
	it("prints every field of a definition that sets them all, each with the definition as its source, then the prompt", async () => {
		const { run, printed, touched } = setup([REVIEWER]);

		await run("show reviewer");

		assert.deepEqual(touched, ["agentDefinitions", "settings"]);
		assert.deepEqual(printed(), [REVIEWER_LINES]);
	});

	it("takes what the definition leaves out from the settings, and says so for each", async () => {
		const { run, printed } = setup([REVIEWER, JUDGE], SETTING_EVERYTHING);

		await run("show judge");

		assert.deepEqual(printed(), [
			[
				`judge · user · ${JUDGE.path}`,
				"version      1",
				"name         judge",
				"description  审查一次改动 只报告缺陷。",
				"whenToUse    not set",
				`tools        ${KEPT_TOOLS} (settings: childTools)`,
				"model        openai/gpt-5 (settings: subagentModel)",
				"thinking     the thinking level of the run (not set in the definition)",
				"mcp          on (settings: childMcp)",
				"maxToolCalls no limit (not set in the definition)",
				"context      the context of the run (not set in the definition)",
				"label        not set",
				"enabled      enabled (or not set, which is the same)",
				"System prompt:",
				"  (empty)",
			],
		]);
	});

	it("keeps the tools of the definition except for those the settings exclude, and names what it removed", async () => {
		const { run, printed } = setup([REVIEWER], { ...DEFAULT_SETTINGS, childExcludeTools: ["bash", "edit"] });

		await run("show reviewer");

		assert.deepEqual(printed(), [
			[
				...REVIEWER_LINES.slice(0, 5),
				"tools        read, grep (definition; childExcludeTools removed bash)",
				...REVIEWER_LINES.slice(6),
			],
		]);
	});

	it("says when neither the definition nor the settings names a model, and names a definition that lists no tool", async () => {
		const { run, printed } = setup([JUDGE, SCOUT]);

		await run("show scout");
		await run("show judge");

		assert.deepEqual(printed(), [
			[
				`scout · project · ${SCOUT.path}`,
				"version      1",
				"name         scout",
				"description  Looks around 🧭",
				"whenToUse    not set",
				"tools        none (definition)",
				"model        the model of the session (neither the definition nor the settings names one)",
				"thinking     the thinking level of the run (not set in the definition)",
				"mcp          off (a run may still turn it on)",
				"maxToolCalls no limit (not set in the definition)",
				"context      the context of the run (not set in the definition)",
				"label        not set",
				"enabled      enabled (or not set, which is the same)",
				"System prompt:",
				"Look.",
			],
			[
				`judge · user · ${JUDGE.path}`,
				"version      1",
				"name         judge",
				"description  审查一次改动 只报告缺陷。",
				"whenToUse    not set",
				"tools        read, bash, edit, write, grep, find, ls (settings: childTools)",
				"model        the model of the session (neither the definition nor the settings names one)",
				"thinking     the thinking level of the run (not set in the definition)",
				"mcp          off (a run may still turn it on)",
				"maxToolCalls no limit (not set in the definition)",
				"context      the context of the run (not set in the definition)",
				"label        not set",
				"enabled      enabled (or not set, which is the same)",
				"System prompt:",
				"  (empty)",
			],
		]);
	});

	it("takes the first definition of the name that can be used, not a file that cannot", async () => {
		const { run, printed } = setup([BROKEN, { ...REVIEWER, name: "fixer", path: `${CWD}/.pi/agents/fixer-2.md` }]);

		await run("show fixer");

		assert.equal(printed()[0][0], `fixer · project · ${CWD}/.pi/agents/fixer-2.md`);
	});

	it("prints the message of a name nothing defines: where it looked, what is defined, and the two ways out", async () => {
		const agentDir = await withAgentDir();
		await userDefinition(agentDir, "judge.md", JUDGE_FILE);
		const { run, printed } = setup([JUDGE]);

		await run("show reviewer");

		assert.deepEqual(printed(), [
			[
				'No agent named "reviewer" is defined.',
				`Looked in ${CWD}/.pi/agents (read only when the project is trusted) and ${agentDir}/agents.`,
				"Defined here: judge.",
				"Run /agent create reviewer to author it in the terminal, or write",
				`${join(agentDir, "agents", "reviewer.md")} by hand (fields: /agent show <an existing name>), or give`,
				'agent("reviewer") a persona with a system prompt.',
			],
		]);
	});

	it("names a file of that name which cannot be used, with its reason, instead of leaving it out", async () => {
		const agentDir = await withAgentDir();
		await userDefinition(agentDir, "judge.md", JUDGE_FILE);
		const broken = await userDefinition(agentDir, "scout.md", JUDGE_FILE);
		const { run, printed } = setup([JUDGE]);

		await run("show scout");

		assert.deepEqual(printed(), [
			[
				'No agent named "scout" is defined.',
				`${broken} cannot be used: \`name\` is "judge", but the file is named "scout.md".`,
				`Looked in ${CWD}/.pi/agents (read only when the project is trusted) and ${agentDir}/agents.`,
				"Defined here: judge.",
				"Run /agent create scout to author it in the terminal, or write",
				`${join(agentDir, "agents", "scout.md")} by hand (fields: /agent show <an existing name>), or give`,
				'agent("scout") a persona with a system prompt.',
			],
		]);
	});

	it("says that nothing is defined here, and where to write the first one", async () => {
		const agentDir = await withAgentDir();
		const { run, printed, touched } = setup([]);

		await run("show reviewer");

		assert.deepEqual(touched, ["agentDefinitions", "cwd", "trusted"]);
		assert.deepEqual(printed(), [
			[
				'No agent named "reviewer" is defined.',
				`Looked in ${CWD}/.pi/agents (read only when the project is trusted) and ${agentDir}/agents.`,
				"Defined here: none.",
				"Run /agent create reviewer to author it in the terminal, or write",
				`${join(agentDir, "agents", "reviewer.md")} by hand, or give`,
				'agent("reviewer") a persona with a system prompt.',
			],
		]);
	});

	it("says of a name that cannot be one what a name is made of, and asks for no file of it", async () => {
		const agentDir = await withAgentDir();
		await userDefinition(agentDir, "judge.md", JUDGE_FILE);
		const { run, printed } = setup([JUDGE]);

		await run("show Reviewer");

		assert.deepEqual(printed(), [
			[
				'No agent named "Reviewer" is defined.',
				`Looked in ${CWD}/.pi/agents (read only when the project is trusted) and ${agentDir}/agents.`,
				"Defined here: judge.",
				'An agent is named by its file name: a lower-case letter or a digit first, then lower-case letters, digits, ".", "_", and "-", at most 64 characters.',
				'Give agent("Reviewer") a persona with a system prompt instead.',
			],
		]);
	});
});

describe("the authoring commands", () => {
	it("marks a disabled definition in the list", async () => {
		const { run, printed } = setup([{ ...JUDGE, enabled: false }, REVIEWER]);

		await run("list");

		assert.deepEqual(printed(), [
			[
				"judge · user · disabled · 审查一次改动",
				"reviewer · project · model anthropic/claude-sonnet-4-5 · Reviews a diff for defects.",
			],
		]);
	});

	it("says a definition is disabled in show", async () => {
		const { run, printed } = setup([{ ...JUDGE, enabled: false }]);

		await run("show judge");

		assert.ok(
			printed()[0]?.some((line) => line.includes("disabled: nothing spawns it")),
			printed()[0]?.join("\n"),
		);
	});

	it("disables and enables a definition through the file, keeping the previous text as .bak", async () => {
		const agentDir = await withAgentDir();
		const path = await userDefinition(agentDir, "judge.md", JUDGE_FILE);
		const { run, printed } = setup([]);

		await run("disable judge");
		const disabled = await readFile(path, "utf8");
		assert.ok(disabled.includes("enabled: false"), `${path} does not disable the agent:\n${disabled}`);
		await run("disable judge");
		await run("enable judge");
		const enabled = await readFile(path, "utf8");
		assert.ok(enabled.includes("enabled: true"), `enabling turns the flag on in place:\n${enabled}`);
		assert.ok(
			await readFile(`${path}.bak`, "utf8")
				.then(() => true)
				.catch(() => false),
			"the previous text is kept as .bak",
		);
		assert.deepEqual(printed(), [
			[`✓ Agent judge is disabled: nothing spawns it until /agent enable judge. The previous text is kept as ${path}.bak.`],
			["Agent judge is disabled already."],
			[`✓ Agent judge is enabled again: delegations may use it. The previous text is kept as ${path}.bak.`],
		]);
	});

	it("moves a removed definition to .trash, where the user confirms, and refuses where no dialog can be shown", async () => {
		const agentDir = await withAgentDir();
		const path = await userDefinition(agentDir, "judge.md", JUDGE_FILE);
		const { run, printed, written } = setup([]);
		const confirmations: Array<{ title: string; message: string }> = [];

		await run("remove judge", "print");
		const answers = (title: string, message: string): boolean => {
			confirmations.push({ title, message });
			return true;
		};
		await run("remove judge", "tui", {
			hasUI: true,
			ui: { confirm: answers },
		} as unknown as Partial<ExtensionCommandContext>);

		const trash = join(agentDir, "agents", ".trash");
		const kept = await readdir(trash);
		assert.deepEqual(kept.filter((name) => name.startsWith("judge.")).length, 1, `the trash holds one judge: ${kept.join(", ")}`);
		await assert.rejects(() => readFile(path, "utf8"));
		// The refusal of print mode goes to the standard output, the move of the terminal UI to the transcript.
		assert.deepEqual(written, [
			`✗ Removing an agent needs your answer, and no dialog can be shown here.\nNothing was removed. Move ${path} aside by hand, or run /agent remove judge where a dialog can be shown.\n`,
		]);
		assert.deepEqual(printed(), [
			[`✓ Agent judge moved to ${join(trash, kept[0] ?? "")}.`, "It stays there for 30 days, then retention deletes it."],
		]);
		assert.equal(confirmations.length, 1);
		assert.ok(confirmations[0]?.title.includes("judge"));
	});

	it("opens an authoring: the model is told once with a hidden message, the tool goes active, and cancel takes it back out", async () => {
		const agentDir = await withAgentDir();
		await mkdir(join(agentDir, "agents"), { recursive: true });
		const real = await realpath(agentDir);
		const { run, printed, fake } = setup([]);

		await run("create reviewer");
		assert.deepEqual(fake.tools(), ["workflow_agent"], "the tool is active while an authoring is open");
		await run("create judge");
		await run("cancel");
		assert.deepEqual(fake.tools(), [], "cancel takes the tool back out");
		await run("cancel");

		assert.equal(fake.messages.length, 1, "one authoring at a time: the second create is refused");
		const message = fake.messages[0];
		assert.equal(message?.customType, "pi-subflow-authoring");
		assert.equal(message?.display, false);
		assert.equal(message?.options?.triggerTurn, true);
		const path = join(real, "agents", "reviewer.md");
		assert.equal(printed()?.[0]?.[0], `✓ New agent reviewer · user scope · ${path}`);
		assert.deepEqual(printed()?.[2], ["The authoring of reviewer is closed; nothing was written."]);
		assert.deepEqual(printed()?.[3], ["No authoring is open."]);
		await assert.rejects(() => readFile(path, "utf8"), "an open writes nothing");
	});

	it("refuses a name that is not a safe file name, and writes nothing", async () => {
		const agentDir = await withAgentDir();
		const { run, printed } = setup([]);

		await run("create ../evil");
		await run("create Reviewer");
		await run("create /tmp/absolute");
		await run("remove ../evil");
		await run("disable ../evil");
		await run("enable Reviewer");

		const agents = await readdir(join(agentDir, "agents")).catch(() => [] as string[]);
		assert.deepEqual(agents, [], `nothing is written for a bad name: ${agents.join(", ")}`);
		const lines = printed().flat();
		assert.ok(
			lines.some((line) => line.includes("not a safe file name")),
			lines.join("\n"),
		);
		assert.ok(lines.filter((line) => line.includes("is not a name of an agent")).length >= 2, lines.join("\n"));
	});

	it("refuses a create whose name is taken, and names the edit that fits", async () => {
		const agentDir = await withAgentDir();
		await userDefinition(agentDir, "judge.md", JUDGE_FILE);
		const { run, printed } = setup([]);

		await run("create judge");

		assert.ok(printed()[0]?.[0]?.includes("exists already"), printed()[0]?.join("\n"));
	});

	it("refuses a project scope where the project is not trusted, and offers the user scope", async () => {
		await withAgentDir();
		const { run, printed } = setup([]);

		await run("create reviewer --scope project");

		assert.deepEqual(printed()[0]?.[0], "✗ Project scope needs a trusted project: its definitions are read only then.");
	});

	it("refuses an edit of a name nothing defines, with the message of a spawn that names it", async () => {
		const agentDir = await withAgentDir();
		await userDefinition(agentDir, "judge.md", JUDGE_FILE);
		const { run, printed } = setup([]);

		await run("edit reviewer");

		assert.equal(printed()[0]?.[0], '✗ No agent named "reviewer" is defined.');
	});

	it("is refused with the modes it has, for a call that misuses one", async () => {
		const { run, printed, touched } = setup([REVIEWER]);

		await run("");
		await run("bogus");
		await run("list judge");
		await run("show");
		await run("show judge twice");
		await run("create");
		await run("create a b");
		await run("create x --scope sideways");
		await run("remove");
		await run("disable");

		assert.deepEqual(touched, []);
		assert.deepEqual(printed(), [
			["/agent shows and authors the agent definitions of this workspace.", ...MODES],
			[`✗ /agent takes no "bogus".`, ...MODES],
			[`✗ /agent takes no "list judge".`, ...MODES],
			[`✗ /agent takes no "show".`, ...MODES],
			[`✗ /agent takes no "show judge twice".`, ...MODES],
			[`✗ /agent create: it takes the name of the agent, as /agent create reviewer.`, ...MODES],
			[`✗ /agent create: an authoring is of one agent, and "b" names another.`, ...MODES],
			[`✗ /agent create: --scope takes "project" or "user".`, ...MODES],
			["✗ /agent remove takes one name.", ...MODES],
			["✗ /agent disable takes one name.", ...MODES],
		]);
	});
});

describe("what the engine throws", () => {
	it("is printed as a failing line and reaches nobody else", async () => {
		const { run, printed, fake } = setup([REVIEWER], undefined, new Error("the store is gone"));

		await run("list");
		await run("show reviewer");

		assert.deepEqual(printed(), [["✗ /agent failed: the store is gone"], ["✗ /agent failed: the store is gone"]]);
		assert.deepEqual(
			fake.entries.map((entry) => entry.customType),
			[OUTPUT_ENTRY_TYPE, OUTPUT_ENTRY_TYPE],
		);
	});
});
