import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ExtensionAPI, RegisteredCommand, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
	type AgentDraft,
	type AuthoringEngine,
	type AuthoringUi,
	agentNameProblem,
	authoringUiOf,
	cancelAuthoring,
	directoriesOf,
	draftOfDefinition,
	type EngineFailure,
	handleWorkflowAgentCall,
	IDLE_TIMEOUT_MS,
	locateDefinition,
	openAuthoring,
	removeAgentDefinition,
	type SettledRun,
	type StartedRun,
	serializeAgentDefinition,
	setAgentEnabled,
	targetPathOf,
	type WorkflowAgentCall,
	type WorkflowAgentOutcome,
} from "../agent-authoring.ts";
import { preflightDelegate } from "../delegate.ts";
import { type AgentDefinition, discoverAgentDefinition, parseAgentDefinition } from "../subagent/agents.ts";
import { registerTools } from "../tools.ts";
import type { KeySource, TuiSource } from "../tui/confirm.ts";
import { engineOf, FakeUi, makeWorld } from "./index-fixture.ts";

/** The environment variable pi reads its agent directory from. */
const AGENT_DIR_VARIABLE = "PI_CODING_AGENT_DIR";

const directories: string[] = [];
const savedAgentDir = process.env[AGENT_DIR_VARIABLE];

after(async () => {
	restoreAgentDir();
	await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary directory that is removed when the tests end. */
async function temporary(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-subflow-agent-authoring-"));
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

/** The agent directory as the authoring resolves it: made, and through the file system. */
async function realAgentDir(): Promise<string> {
	const agentDir = await withAgentDir();
	await mkdir(join(agentDir, "agents"), { recursive: true });
	return realpath(agentDir);
}

/** Writes a definition file of the user's directory, and returns its path. */
async function userDefinition(agentDir: string, fileName: string, text: string): Promise<string> {
	const path = join(agentDir, "agents", fileName);
	await mkdir(join(agentDir, "agents"), { recursive: true });
	await writeFile(path, text);
	return path;
}

/** A hand-written stand-in for the `pi` object, which records what it is given. */
function fakePi() {
	const commands: { name: string; options: Omit<RegisteredCommand, "name" | "sourceInfo"> }[] = [];
	const entries: { customType: string; data: unknown }[] = [];
	const messages: Array<{ customType: string; display: boolean; content: string; options?: { triggerTurn?: boolean } }> = [];
	const tools: { name: string }[] = [];
	let active: string[] = [];
	return {
		commands,
		entries,
		messages,
		registered: tools,
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			commands.push({ name, options });
		},
		registerTool(tool: { name: string }): void {
			tools.push(tool);
		},
		appendEntry(customType: string, data?: unknown): void {
			entries.push({ customType, data });
		},
		sendMessage(message: { customType: string; content: string; display: boolean }, options?: { triggerTurn?: boolean }): void {
			messages.push({ ...message, ...(options === undefined ? {} : { options }) });
		},
		getActiveTools(): string[] {
			return [...active];
		},
		setActiveTools(names: string[]): void {
			active = [...names];
		},
		/** The active tools as they stand, for an assertion. */
		activeTools: (): string[] => [...active],
	};
}

/** A stand-in for the engine: the facts of the session, and the delegation a test run takes. */
function fakeEngine(cwd: string, trusted = false) {
	const calls: Array<{ method: string; args: unknown }> = [];
	const engine: AuthoringEngine = {
		cwd,
		trusted,
		createDelegation: async (input) => {
			calls.push({ method: "createDelegation", args: input });
			return { ok: true, data: { runId: "wf-test00000001", status: "running" } };
		},
		waitFor: async (runId) => {
			calls.push({ method: "waitFor", args: runId });
			return {
				ok: true,
				data: { run: { status: "completed", usage: { input: 12, output: 8, costUsd: 0.02 } }, returnValue: `answer of ${runId}` },
			};
		},
	};
	return { engine, calls };
}

/** The UI of a terminal session: the review screen of `FakeUi`, and the answers a test queues. */
function tuiUi(ui = new FakeUi()): { ui: AuthoringUi; fake: FakeUi } {
	return {
		fake: ui,
		ui: {
			mode: "tui",
			hasUI: true,
			confirm: (title, message) => {
				ui.confirm(title, message);
				return Promise.resolve(ui.answers.shift() ?? true);
			},
			input: (title, placeholder) => {
				ui.selections.push({ title, options: [placeholder ?? ""] });
				return Promise.resolve(ui.choices.shift() ?? placeholder);
			},
			custom: (factory) => ui.custom(factory as never),
		},
	};
}

/** The UI of print and json, where nothing can be answered. */
const printUi: AuthoringUi = { mode: "print", hasUI: false };

/** The UI of RPC: a confirm, and nothing else. */
function rpcUi(answers: boolean[]): { ui: AuthoringUi; asked: Array<{ title: string; message: string }> } {
	const asked: Array<{ title: string; message: string }> = [];
	return {
		asked,
		ui: {
			mode: "rpc",
			hasUI: true,
			confirm: (title, message) => {
				asked.push({ title, message });
				return Promise.resolve(answers.shift() ?? false);
			},
		},
	};
}

/** A draft that loads, with every optional field set. */
const DRAFT: AgentDraft = {
	name: "reviewer",
	description: "Reviews a diff for defects.",
	whenToUse: "Before a merge",
	tools: "read, grep",
	model: "anthropic/claude-sonnet-4-5",
	thinking: "high",
	mcp: true,
	maxToolCalls: 40,
	context: "fresh",
	label: "Reviewer",
	system: "You review diffs.\nReport every finding as path:line.",
};

/** Calls the temporary tool the way pi does, over a stand-in context. */
async function callTool(pi: ReturnType<typeof fakePi>, params: WorkflowAgentCall, uiObject: unknown) {
	const tool = pi.registered.find((candidate) => candidate.name === "workflow_agent") as
		| {
				execute: (
					id: string,
					params: unknown,
					signal: undefined,
					update: undefined,
					ctx: unknown,
				) => Promise<{ isError?: boolean; content: { text: string }[] }>;
		  }
		| undefined;
	assert.ok(tool !== undefined, "workflow_agent was not registered");
	const result = await tool.execute("call-1", params, undefined, undefined, uiObject);
	return { isError: result.isError === true, text: result.content[0]?.text ?? "" };
}

describe("the temporary tool", () => {
	it("is registered inactive, and refuses a call while no authoring is open", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		registerTools(pi as unknown as ExtensionAPI, engine as never);
		assert.deepEqual(
			pi.registered.map((tool) => tool.name),
			["workflow", "workflow_run", "workflow_steer", "workflow_reply", "workflow_delegate", "workflow_agent"],
		);
		const registration = pi.registered.at(-1) as { defaultActive?: boolean; exposure?: string };
		assert.equal(registration.defaultActive, false);
		assert.equal(registration.exposure, "direct");
		assert.deepEqual(pi.activeTools(), [], "the tool is declared to no model yet");

		const answer = await callTool(pi, { draft: { ...DRAFT } }, { mode: "print", hasUI: false, ui: {} });
		assert.equal(answer.isError, true, answer.text);
		assert.match(answer.text, /^authoring_closed: /);
		assert.equal(agentDir !== "", true);
	});
});

describe("an authoring", () => {
	it("opens: the tool goes active, the model is told once with a hidden message, and cancel takes it back out", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();

		const opened = await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		assert.equal(pi.messages.length, 1, "the model is told once to draft");
		assert.equal(pi.messages[0]?.customType, "pi-subflow-authoring");
		assert.equal(pi.messages[0]?.display, false);
		assert.equal(pi.messages[0]?.options?.triggerTurn, true);
		assert.deepEqual(pi.activeTools(), ["workflow_agent"]);
		assert.equal(opened[0]?.startsWith("✓ New agent reviewer · user scope ·"), true, opened[0]);
		assert.match(pi.messages[0]?.content ?? "", /workflow_agent/);

		const cancelled = await openAuthoring(pi, engine, { action: "create", name: "judge" });
		assert.ok(cancelled[0]?.includes("is open already"), "one authoring at a time");
		assert.equal(agentDir !== "", true);
		assert.deepEqual(await cancelAuthoring(pi, engine), ["The authoring of reviewer is closed; nothing was written."]);
		assert.deepEqual(pi.activeTools(), [], "cancel takes the tool back out");
		assert.deepEqual(await cancelAuthoring(pi, engine), ["No authoring is open."]);
	});

	it("carries a proposal from the model to the review, and the save writes the shown file", async () => {
		const agentDir = await realAgentDir();
		const workspace = join(await temporary(), "workspace");
		const { engine } = fakeEngine(workspace);
		const pi = fakePi();
		const { ui, fake } = tuiUi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		fake.exits.push({ value: "saved" });
		const answer = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT }, summary: "First proposal." }, ui);
		assert.equal(answer.ok, true);
		const saved = answer as { decision: string; path?: string };
		assert.equal(saved.decision, "saved");
		const path = join(agentDir, "agents", "reviewer.md");
		assert.equal(saved.path, path);
		const text = await readFile(path, "utf8");
		assert.equal(text, serializeAgentDefinition(DRAFT), "what was saved is what the review showed");
		assert.deepEqual(pi.activeTools(), [], "the close takes the tool out in the same update");
		assert.deepEqual(
			pi.entries.map((entry) => entry.customType),
			["pi-subflow-output"],
		);
		assert.match(JSON.stringify(pi.entries[0]?.data), /Agent saved · reviewer/);
		// What was written loads.
		const loaded = parseAgentDefinition(text, "reviewer", path, "user");
		assert.equal("reason" in loaded, false, JSON.stringify(loaded));
	});

	it("keeps the authoring open when the save cannot write the file", async () => {
		const agentDir = await realAgentDir();
		const workspace = join(await temporary(), "workspace");
		const { engine } = fakeEngine(workspace);
		const pi = fakePi();
		const { ui, fake } = tuiUi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		await chmod(join(agentDir, "agents"), 0o500);
		try {
			fake.exits.push({ value: "saved" });
			const answer = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT }, summary: "First proposal." }, ui);
			assert.equal(answer.ok, true);
			const failed = answer as { decision: string; text?: string };
			assert.equal(failed.decision, "edited");
			assert.match(failed.text ?? "", /could not be written/);
			assert.deepEqual(pi.activeTools(), ["workflow_agent"], "the authoring stays open");

			// The write works again, and the proposal after it saves.
			await chmod(join(agentDir, "agents"), 0o700);
			fake.exits.length = 0;
			fake.exits.push({ value: "saved" });
			const saved = (await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT }, summary: "Second proposal." }, ui)) as {
				decision: string;
			};
			assert.equal(saved.decision, "saved");
			assert.deepEqual(pi.activeTools(), [], "the close takes the tool out");
		} finally {
			await chmod(join(agentDir, "agents"), 0o700).catch(() => {});
		}
	});

	it("refuses a draft that does not load, shows the user nothing, and keeps the authoring open", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		const { ui, fake } = tuiUi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		fake.exits.push({ value: "saved" });
		const answer = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT, description: "  " } }, ui);
		assert.equal(answer.ok, true);
		const edited = answer as { decision: string; validation?: { field: string; message: string }[] };
		assert.equal(edited.decision, "edited");
		assert.equal(edited.validation?.length, 1);
		assert.match(edited.validation?.[0]?.message ?? "", /description/);
		assert.equal(fake.customs, 0, "the user is shown nothing that does not load");
		assert.deepEqual(pi.activeTools(), ["workflow_agent"], "the authoring stays open");
		assert.equal(
			await readFile(join(agentDir, "agents", "reviewer.md"), "utf8")
				.then(() => true)
				.catch(() => false),
			false,
		);

		// A draft of another name is refused the same way: the path was fixed when the authoring opened.
		fake.exits.length = 0;
		fake.exits.push({ value: "saved" });
		const other = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT, name: "judge" } }, ui);
		assert.equal((other as { validation?: [] }).validation?.length, 1);
	});

	it("keeps the previous text of an edit as .bak, and a discard writes nothing", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		const { ui, fake } = tuiUi();
		const path = await userDefinition(
			agentDir,
			"judge.md",
			"---\nversion: 1\nname: judge\ndescription: Judges a test\n---\n\nDo the work.\n",
		);
		const original = await readFile(path, "utf8");
		const revised = { name: "judge", description: "Judges a test, fairly.", system: "You judge." };

		await openAuthoring(pi, engine, { action: "edit", name: "judge" });
		const first = await handleWorkflowAgentCall(pi, engine, { draft: { ...revised } }, ui);
		assert.equal((first as { decision: string }).decision, "discarded", "the review opened, and the user discarded");
		assert.equal(await readFile(path, "utf8"), original, "a discard writes nothing");

		await openAuthoring(pi, engine, { action: "edit", name: "judge" });
		fake.exits.push({ value: "saved" });
		const answer = await handleWorkflowAgentCall(pi, engine, { draft: { ...revised } }, ui);
		assert.equal((answer as { decision: string }).decision, "saved");
		assert.equal(await readFile(path, "utf8"), serializeAgentDefinition(revised));
		assert.equal(await readFile(`${path}.bak`, "utf8"), original, "the previous text is kept");
	});

	it("returns the proposal as text in print mode, and writes nothing", async () => {
		const agentDir = await realAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		const first = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT } }, printUi);
		assert.equal(first.ok, true);
		const proposal = first as { decision: string; text: string };
		assert.equal(proposal.decision, "proposal");
		assert.ok(proposal.text.includes(join(agentDir, "agents", "reviewer.md")), proposal.text);
		assert.ok(proposal.text.includes("version: 1"), "the complete file text is in the proposal");
		assert.equal(pi.activeTools().includes("workflow_agent"), true, "the authoring stays open for the next proposal");
		const second = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT, description: "Changed." } }, printUi);
		assert.equal((second as { decision: string }).decision, "proposal");
		assert.equal(
			await readFile(join(agentDir, "agents", "reviewer.md"), "utf8")
				.then(() => true)
				.catch(() => false),
			false,
			"nothing was written",
		);
		assert.deepEqual(pi.entries, []);
	});

	it("falls back to one confirm in RPC, where the answer saves or discards", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		const yes = rpcUi([true]);
		const saved = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT }, summary: "A new reviewer." }, yes.ui);
		assert.equal((saved as { decision: string }).decision, "saved");
		assert.equal(yes.asked.length, 1);
		assert.equal(yes.asked[0]?.title, "Save agent reviewer?");
		assert.match(yes.asked[0]?.message ?? "", /A new reviewer\./);
		assert.equal(
			await readFile(join(agentDir, "agents", "reviewer.md"), "utf8")
				.then(() => true)
				.catch(() => false),
			true,
		);
		assert.deepEqual(pi.activeTools(), []);

		await openAuthoring(pi, engine, { action: "create", name: "judge" });
		const no = rpcUi([false]);
		const discarded = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT, name: "judge" } }, no.ui);
		assert.equal((discarded as { decision: string }).decision, "discarded");
		assert.deepEqual(pi.activeTools(), [], "a discard ends the authoring");
	});

	it("runs a test run as a real delegation of one ask, at most three, and shows the answer under the prompt", async () => {
		const agentDir = await withAgentDir();
		const { engine, calls } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		const { ui, fake } = tuiUi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		fake.exits.push({ value: "test-run" });
		fake.choices.push("Review the change.");
		fake.exits.push({ value: "saved" });
		const answer = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT }, task: "Review the change." }, ui);
		assert.equal((answer as { decision: string }).decision, "saved");
		const delegation = calls.find((call) => call.method === "createDelegation");
		assert.ok(delegation !== undefined, "the test run is a delegation");
		const input = delegation.args as { tasks: { name: string; persona: string; task: string; context?: string }[]; name: string };
		assert.equal(input.name, "agent test: reviewer");
		assert.equal(input.tasks.length, 1);
		assert.equal(input.tasks[0]?.name, "reviewer");
		assert.equal(input.tasks[0]?.persona, DRAFT.system, "the draft is the persona of the ask");
		assert.equal(input.tasks[0]?.task, "Review the change.");
		assert.equal(input.tasks[0]?.context, DRAFT.context, "the draft says where the conversation of the ask starts");
		assert.match(calls.find((call) => call.method === "waitFor")?.args as string, /wf-/);
		assert.equal(
			await readFile(join(agentDir, "agents", "reviewer.md"), "utf8")
				.then(() => true)
				.catch(() => false),
			true,
		);

		// The action the model calls itself runs the ask without a screen, and is bounded too.
		await openAuthoring(pi, engine, { action: "create", name: "scout" });
		await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT, name: "scout" } }, printUi);
		const one = await handleWorkflowAgentCall(pi, engine, { action: "test_run", task: "one" }, printUi);
		const two = await handleWorkflowAgentCall(pi, engine, { action: "test_run", task: "two" }, printUi);
		const three = await handleWorkflowAgentCall(pi, engine, { action: "test_run", task: "three" }, printUi);
		const four = await handleWorkflowAgentCall(pi, engine, { action: "test_run", task: "four" }, printUi);
		assert.equal((one as { runId?: string }).runId, "wf-test00000001");
		// The answer says which fields of the draft a delegation task cannot carry, then what the run answered.
		const twoAnswer = (two as { answer?: string }).answer ?? "";
		assert.match(twoAnswer, /no field for tools, maxToolCalls and thinking/);
		assert.match(twoAnswer, /answer of wf-test00000001/);
		assert.equal((three as { decision: string }).decision, "test-run");
		assert.equal(four.ok, false);
		assert.equal((four as { code: string }).code, "test_run_limit");
	});

	it("ends after eight proposals, and refuses a call after every close", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		let answer: WorkflowAgentOutcome = { ok: true, decision: "proposal", text: "" };
		for (let count = 0; count < 8; count += 1) {
			answer = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT, description: "  " } }, printUi);
			assert.equal(answer.ok, true, `proposal ${count + 1} was taken`);
		}
		assert.equal(pi.activeTools().includes("workflow_agent"), false, "the eighth proposal ends the authoring");
		const ninth = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT, description: "  " } }, printUi);
		assert.equal(ninth.ok, false);
		assert.equal((ninth as { code: string }).code, "authoring_closed");
		assert.equal(agentDir !== "", true);
	});

	it("closes after ten idle minutes, which the tests shorten, and refuses the tool afterwards", async () => {
		await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		const { ui } = tuiUi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" }, { idleTimeoutMs: 5 });
		assert.equal(IDLE_TIMEOUT_MS > 0, true);
		assert.deepEqual(pi.activeTools(), ["workflow_agent"]);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.deepEqual(pi.activeTools(), [], "the idle timeout takes the tool out");
		const answer = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT } }, ui);
		assert.equal(answer.ok, false);
		assert.equal((answer as { code: string }).code, "authoring_closed");
	});

	it("moves a removed definition to .trash with thirty days of retention", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const path = await userDefinition(
			agentDir,
			"judge.md",
			"---\nversion: 1\nname: judge\ndescription: Judges a test\n---\n\nDo the work.\n",
		);
		const trash = join(agentDir, "agents", ".trash");
		await mkdir(trash, { recursive: true });
		const stale = join(trash, "older.1000000000.md");
		await writeFile(stale, "old");
		const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
		await utimes(stale, old, old);
		const fresh = join(trash, "newer.1000000001.md");
		await writeFile(fresh, "new");

		const lines = await removeAgentDefinition(engine, "judge", async () => true);
		assert.match(lines[0] ?? "", /✓ Agent judge moved to /);
		await assert.rejects(() => readFile(path, "utf8"));
		const kept = await readdir(trash);
		assert.equal(
			kept.some((name) => name.startsWith("judge.")),
			true,
			`the definition is in the trash: ${kept.join(", ")}`,
		);
		assert.equal(kept.includes("older.1000000000.md"), false, "retention deleted the entry past thirty days");
		assert.equal(kept.includes("newer.1000000001.md"), true, "retention keeps the fresh entry");
		assert.equal(
			await stat(join(trash, kept.find((name) => name.startsWith("judge.")) ?? ""))
				.then(() => true)
				.catch(() => false),
			true,
		);

		const refused = await removeAgentDefinition(engine, "judge", async () => true);
		assert.equal(refused[0], '✗ No agent named "judge" is defined.', "a second remove is refused");
	});

	it("flips the enabled flag through the same write as an edit", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const path = await userDefinition(
			agentDir,
			"judge.md",
			"---\nversion: 1\nname: judge\ndescription: Judges a test\n---\n\nDo the work.\n",
		);

		await setAgentEnabled(engine, "judge", false);
		const disabled = parseAgentDefinition(await readFile(path, "utf8"), "judge", path, "user");
		assert.equal("reason" in disabled, false);
		assert.equal((disabled as { enabled?: boolean }).enabled, false);
		await setAgentEnabled(engine, "judge", true);
		const enabled = parseAgentDefinition(await readFile(path, "utf8"), "judge", path, "user");
		assert.equal((enabled as { enabled?: boolean }).enabled, true, "an enabled definition spawns again");
	});

	it("patches the enabled key in place: a hand-written file survives the flips byte for byte, but for the enabled line", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const lines = [
			"---",
			"version: 1",
			"name: judge",
			"description: Judges a test",
			"# a comment a hand that edited the file left, which a reserialize would drop",
			"unknown_frontmatter_key: kept",
			"---",
			"",
			"Do the work.",
			"",
		];
		const path = await userDefinition(agentDir, "judge.md", `${lines.join("\n")}`);
		// The key is patched in where the frontmatter ends, so nothing else moves.
		const expected = (flag: string): string => [...lines.slice(0, 6), `enabled: ${flag}`, ...lines.slice(6)].join("\n");

		await setAgentEnabled(engine, "judge", false);
		assert.equal(await readFile(path, "utf8"), expected("false"), "disable adds the key and nothing else");
		await setAgentEnabled(engine, "judge", true);
		assert.equal(await readFile(path, "utf8"), expected("true"), "enable replaces the value of the key and nothing else");
		await setAgentEnabled(engine, "judge", false);
		await setAgentEnabled(engine, "judge", true);
		assert.equal(
			await readFile(path, "utf8"),
			expected("true"),
			"the file survives disable, enable, disable, enable byte for byte",
		);
		assert.equal(await readFile(`${path}.bak`, "utf8"), expected("false"), "the previous text is kept as .bak");

		const parsed = parseAgentDefinition(await readFile(path, "utf8"), "judge", path, "user");
		assert.equal("reason" in parsed, false, "the patched file still loads");
		assert.equal((parsed as { enabled?: boolean }).enabled, true);
		assert.equal(
			discoverAgentDefinition("judge", join(await temporary(), "workspace"), false) !== undefined,
			true,
			"the hand-written fields of the file survive the patch",
		);
	});
});

describe("a test run on the engine of the session", () => {
	it("starts a real delegation of one ask, named as a test, and reads its answer", async () => {
		const world = await makeWorld({}, "session-authoring");
		process.env[AGENT_DIR_VARIABLE] = world.agentDir;
		// The fake pi of the fixtures refuses the tool actions until a test gives them to it.
		let active: string[] = [];
		(world.pi as unknown as { getActiveTools: () => string[] }).getActiveTools = () => [...active];
		(world.pi as unknown as { setActiveTools: (names: string[]) => void }).setActiveTools = (names: string[]) => {
			active = [...names];
		};
		const engine = engineOf(world);
		try {
			await openAuthoring(world.pi as unknown as Parameters<typeof openAuthoring>[0], engine as unknown as AuthoringEngine, {
				action: "create",
				name: "tester",
			});
			const proposal = await handleWorkflowAgentCall(
				world.pi as unknown as Parameters<typeof openAuthoring>[0],
				engine as unknown as AuthoringEngine,
				{ draft: { name: "tester", description: "A test agent.", system: "You test." } },
				printUi,
			);
			assert.equal((proposal as { decision: string }).decision, "proposal", JSON.stringify(proposal));
			const answer = await handleWorkflowAgentCall(
				world.pi as unknown as Parameters<typeof openAuthoring>[0],
				engine as unknown as AuthoringEngine,
				{
					action: "test_run",
					task: "Say something.",
					draft: { name: "tester", description: "A test agent.", system: "You test." },
				},
				printUi,
			);
			assert.equal(answer.ok, true, JSON.stringify(answer));
			const ran = answer as { decision: string; runId?: string; answer?: string };
			assert.equal(ran.decision, "test-run");
			assert.match(ran.runId ?? "", /^wf-[0-9a-f]{12}$/);
			assert.match(ran.answer ?? "", /done: Say something\./, "the answer of the ask is the return value of the run");
			const record = engine.runs().find((run) => run.id === ran.runId);
			assert.equal(record?.name, "agent test: tester", "the run is kept under the name of a test");
			assert.equal(record?.source.kind, "delegate", "the run is a delegation, the path workflow_delegate takes");
			assert.deepEqual(active, ["workflow_agent"], "the tool stays active for the next proposal");
		} finally {
			await world.cleanup();
		}
	});
});

describe("the enabled flag of the loader", () => {
	it("keeps a disabled definition from spawning, the way a missing one is refused", async () => {
		const agentDir = await withAgentDir();
		const workspace = join(await temporary(), "workspace");
		await userDefinition(
			agentDir,
			"judge.md",
			"---\nversion: 1\nname: judge\ndescription: Judges a test\nenabled: false\n---\n\nDo the work.\n",
		);

		assert.equal(
			discoverAgentDefinition("judge", workspace, false),
			undefined,
			"a disabled definition is not found for spawning",
		);
		const preflight = preflightDelegate({
			tasks: [{ agent: "judge", task: "Judge it." }],
			cwd: workspace,
			trusted: false,
			agentDir,
		});
		assert.equal(preflight.ok, false, "the preflight refuses the call");
		assert.equal(preflight.ok ? "" : preflight.error.name, "AgentDefinitionNotFound");

		await setAgentEnabled(fakeEngine(workspace).engine, "judge", true);
		assert.ok(discoverAgentDefinition("judge", workspace, false) !== undefined, "an enabled definition spawns again");
	});
});

describe("the review screen", () => {
	it("renders the drafted file and the three options, at every width without a line wider than it", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		const { ui, fake } = tuiUi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		fake.hold = true;
		const pending = handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT }, summary: "First proposal." }, ui);
		await new Promise((resolve) => setTimeout(resolve, 10));
		for (const width of [120, 80, 60]) {
			const lines = fake.renderTop(width);
			assert.ok(lines.length > 0, `the review renders at ${width} columns`);
			for (const line of lines) {
				assert.ok(
					visibleWidth(stripTerminalSequences(line)) <= width,
					`a line of the review is wider than ${width}: ${stripTerminalSequences(line)}`,
				);
			}
			assert.ok(
				lines.some((line) => stripTerminalSequences(line).includes("Save")),
				`the options are at ${width}`,
			);
			assert.ok(lines.join("\n").includes("Reviews a diff"), `the draft is shown at ${width}`);
		}
		fake.close("saved");
		assert.equal(((await pending) as { decision: string }).decision, "saved");
		assert.equal(agentDir !== "", true);
	});
});

describe("authoringUiOf", () => {
	it("reads what a context has, and leaves out what it has not", () => {
		const full = authoringUiOf({ mode: "rpc", hasUI: true, ui: { confirm: async () => true, input: async () => "x" } });
		assert.equal(full.mode, "rpc");
		assert.equal(full.hasUI, true);
		assert.ok(full.confirm !== undefined && full.input !== undefined);
		assert.equal(full.custom, undefined, "RPC has no component slot here");

		const bare = authoringUiOf({ mode: "print", hasUI: false });
		assert.equal(bare.mode, "print");
		assert.equal(bare.confirm, undefined);

		const unknown = authoringUiOf(undefined);
		assert.equal(unknown.mode, "tui");
		assert.equal(unknown.hasUI, false);
	});

	it("hands a component slot through where the context has one, whatever the mode is", async () => {
		let asked = 0;
		const ui = authoringUiOf({
			mode: "json",
			hasUI: true,
			ui: {
				custom: async <T>(_: (tui: TuiSource, theme: Theme, keys: KeySource, done: (result: T) => void) => never) => {
					asked += 1;
					return { render: () => [], invalidate: () => {} } as T;
				},
			},
		});
		assert.equal(ui.mode, "json");
		assert.ok(ui.custom !== undefined, "the component slot is kept");
		assert.equal(ui.confirm, undefined);
		assert.equal(ui.input, undefined);
		const made = await ui.custom(() => ({ render: () => [] as string[], invalidate: () => {} }));
		assert.equal(asked, 1, "the call went to the context");
		assert.ok(made !== undefined);
	});
});

describe("the small helpers of the authoring", () => {
	it("carries the enabled flag of a definition into the draft only when the flag is given", () => {
		const definition = {
			name: "judge",
			description: "Judges.",
			whenToUse: "At a dispute",
			systemPrompt: "Work.",
			path: "/tmp/judge.md",
			scope: "user",
		} as AgentDefinition;
		const plain = draftOfDefinition(definition);
		assert.equal("enabled" in plain, false, "without a flag the draft says nothing about enabled");
		assert.equal(plain.system, "Work.");
		assert.equal(plain.whenToUse, "At a dispute");
		assert.equal(draftOfDefinition(definition, false).enabled, false);
		assert.equal(draftOfDefinition(definition, true).enabled, true);
	});
});

describe("names and their targets", () => {
	it("judges names: the safe pass, and paths, bad shapes, and non-strings do not", () => {
		assert.equal(agentNameProblem("reviewer"), undefined);
		assert.equal(agentNameProblem("a1.b_c-d"), undefined);
		assert.equal(agentNameProblem("a".repeat(64)), undefined, "64 characters is the most a name takes");
		for (const bad of ["/tmp/reviewer", "a/b", "a\\b", "a\0b", "", ".."]) {
			assert.match(agentNameProblem(bad) ?? "", /is not a (safe file name|name of an agent)/, bad);
		}
		assert.match(agentNameProblem("Reviewer") ?? "", /is not a name of an agent/);
		assert.match(agentNameProblem(".hidden") ?? "", /is not a name of an agent/);
		assert.match(agentNameProblem("a".repeat(65)) ?? "", /is not a name of an agent/);
		assert.equal(agentNameProblem(42 as unknown as string), '"42" is not a safe file name: a name carries no path.');
	});

	it("makes and resolves the directory of a scope, and refuses a target that leads out of it", async () => {
		const agentDir = await realAgentDir();
		const workspace = join(await temporary(), "workspace");
		assert.equal(targetPathOf(workspace, "user", "reviewer"), join(agentDir, "agents", "reviewer.md"));
		const project = targetPathOf(workspace, "project", "reviewer");
		assert.equal(project, join(await realpath(join(workspace, ".pi", "agents")), "reviewer.md"));
		assert.throws(() => targetPathOf(workspace, "user", "../escape"), /leads out of/);
	});

	it("locates a definition in the directory of its scope, and finds nothing for an unsafe name", async () => {
		const agentDir = await withAgentDir();
		const workspace = join(await temporary(), "workspace");
		await userDefinition(agentDir, "judge.md", "---\nversion: 1\nname: judge\ndescription: Judges.\n---\n\nWork.\n");
		assert.equal(await locateDefinition(workspace, false, "../escape"), undefined);
		const user = await locateDefinition(workspace, false, "judge");
		assert.deepEqual(user, { path: join(agentDir, "agents", "judge.md"), scope: "user" });
		assert.deepEqual(directoriesOf(workspace, false), [[join(process.env[AGENT_DIR_VARIABLE] ?? "", "agents"), "user"]]);

		await mkdir(join(workspace, ".pi", "agents"), { recursive: true });
		const projectPath = join(workspace, ".pi", "agents", "judge.md");
		await writeFile(projectPath, "---\nversion: 1\nname: judge\ndescription: The project one.\n---\n\nWork.\n");
		const project = await locateDefinition(workspace, true, "judge");
		assert.deepEqual(project, { path: projectPath, scope: "project" });
	});
});

describe("the gates of an authoring", () => {
	it("refuses an unsafe name, and project scope in a project that is not trusted", async () => {
		await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		assert.deepEqual(await openAuthoring(pi, engine, { action: "create", name: "../escape" }), [
			'✗ /agent create: "../escape" is not a safe file name: a name carries no path.',
		]);
		assert.match((await openAuthoring(pi, engine, { action: "edit", name: "a/b" }))[0] ?? "", /✗ \/agent edit: /);
		assert.deepEqual(await openAuthoring(pi, engine, { action: "create", name: "reviewer", scope: "project" }), [
			"✗ Project scope needs a trusted project: its definitions are read only then.",
			"Open the authoring with /agent create --scope user, or trust the project first.",
		]);
		assert.deepEqual(pi.messages, [], "the model is told nothing on a refusal");
		assert.deepEqual(pi.activeTools(), []);
	});

	it("takes the scope the session allows: the project when it is trusted, the user on request", async () => {
		await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"), true);
		const pi = fakePi();
		const project = await openAuthoring(pi, engine, { action: "create", name: "judge" });
		assert.match(project[0] ?? "", /· project scope ·/);
		await cancelAuthoring(pi, engine);
		const user = await openAuthoring(pi, engine, { action: "create", name: "scout", scope: "user" });
		assert.match(user[0] ?? "", /· user scope ·/);
	});

	it("refuses an authoring whose target directory cannot be made", async () => {
		const base = await temporary();
		const blocker = join(base, "blocker");
		await writeFile(blocker, "a file, not a directory");
		const saved = process.env[AGENT_DIR_VARIABLE];
		process.env[AGENT_DIR_VARIABLE] = join(blocker, "agent");
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		try {
			const lines = await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
			assert.equal(lines.length, 1);
			assert.match(lines[0] ?? "", /^✗ \/agent create: /);
			assert.deepEqual(pi.messages, []);
		} finally {
			if (saved === undefined) delete process.env[AGENT_DIR_VARIABLE];
			else process.env[AGENT_DIR_VARIABLE] = saved;
		}
		// The same refusal for a project whose `.pi` is a file, not a directory.
		const workspace = join(await temporary(), "workspace");
		await mkdir(workspace, { recursive: true });
		await writeFile(join(workspace, ".pi"), "a file, not a directory");
		const { engine: trusted } = fakeEngine(workspace, true);
		const project = await openAuthoring(pi, trusted, { action: "create", name: "judge", scope: "project" });
		assert.match(project[0] ?? "", /^✗ \/agent create: /);
	});

	it("refuses a create of a file that is there, and an edit of one that is not", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		const path = await userDefinition(agentDir, "judge.md", "---\nversion: 1\nname: judge\ndescription: Judges.\n---\n\nWork.\n");
		const create = await openAuthoring(pi, engine, { action: "create", name: "judge" });
		assert.equal(create.length, 1);
		assert.ok(create[0]?.includes(`${path} exists already`), create[0]);
		assert.match(create[0] ?? "", /\/agent edit judge/);

		const edit = await openAuthoring(pi, engine, { action: "edit", name: "ghost" });
		assert.equal(edit[0], '✗ No agent named "ghost" is defined.');
		assert.deepEqual(pi.messages, []);
	});

	it("refuses an edit of a file that cannot be used, or cannot be read at all", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		await userDefinition(agentDir, "broken.md", "---\n- a\n- b\n---\n\nA list is not a definition.\n");
		const invalid = await openAuthoring(pi, engine, { action: "edit", name: "broken" });
		assert.equal(invalid.length, 2);
		assert.match(invalid[0] ?? "", /cannot be used: /);
		assert.equal(invalid[1], "Fix the file by hand, or remove it with /agent remove.");

		await mkdir(join(agentDir, "agents", "unreadable.md"));
		const unreadable = await openAuthoring(pi, engine, { action: "edit", name: "unreadable" });
		assert.equal(unreadable.length, 1);
		assert.match(unreadable[0] ?? "", /cannot be read: /);
		assert.deepEqual(pi.messages, []);
	});

	it("opens with the draft a seed gives, and leaves the tools alone when the tool is active already", async () => {
		await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		pi.setActiveTools(["workflow_agent"]);
		let updates = 0;
		const original = pi.setActiveTools.bind(pi);
		pi.setActiveTools = (names: string[]): void => {
			updates += 1;
			original(names);
		};
		const opened = await openAuthoring(pi, engine, { action: "create", name: "reviewer", seed: { ...DRAFT } });
		assert.match(opened[0] ?? "", /^✓ New agent reviewer/);
		assert.deepEqual(pi.activeTools(), ["workflow_agent"]);
		assert.equal(updates, 0, "the tool is active already, so no update of the tools is made");
	});
});

describe("the refusals of enable and disable", () => {
	it("refuses an unsafe name, and answers where no definition of the name is", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		assert.deepEqual(await setAgentEnabled(engine, "a/b", false), [
			'✗ /agent disable: "a/b" is not a safe file name: a name carries no path.',
		]);
		assert.deepEqual(await setAgentEnabled(engine, "a/b", true), [
			'✗ /agent enable: "a/b" is not a safe file name: a name carries no path.',
		]);
		const missing = await setAgentEnabled(engine, "ghost", false);
		assert.equal(missing[0], '✗ No agent named "ghost" is defined.');
		assert.ok(missing.length > 1, "the not-found answer says where it looked");
		assert.equal(agentDir !== "", true);
	});

	it("says so when the flag stands as it is asked to stand already", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		await userDefinition(agentDir, "judge.md", "---\nversion: 1\nname: judge\ndescription: Judges.\n---\n\nWork.\n");
		assert.deepEqual(await setAgentEnabled(engine, "judge", true), ["Agent judge is enabled already."]);
		assert.deepEqual(await setAgentEnabled(engine, "judge", false), [
			`✓ Agent judge is disabled: nothing spawns it until /agent enable judge. The previous text is kept as ${join(agentDir, "agents", "judge.md")}.bak.`,
		]);
		assert.deepEqual(await setAgentEnabled(engine, "judge", false), ["Agent judge is disabled already."]);
	});

	it("answers for a file that cannot be used, cannot be read, or cannot be written", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		await userDefinition(agentDir, "broken.md", "---\n- a\n- b\n---\n\nA list is not a definition.\n");
		const invalid = await setAgentEnabled(engine, "broken", false);
		assert.equal(invalid.length, 1);
		assert.match(invalid[0] ?? "", /cannot be used: /);

		await mkdir(join(agentDir, "agents", "unreadable.md"));
		const unreadable = await setAgentEnabled(engine, "unreadable", false);
		assert.equal(unreadable.length, 1);
		assert.match(unreadable[0] ?? "", /cannot be read: /);

		await userDefinition(agentDir, "judge.md", "---\nversion: 1\nname: judge\ndescription: Judges.\n---\n\nWork.\n");
		await chmod(join(agentDir, "agents"), 0o555);
		try {
			const unwritable = await setAgentEnabled(engine, "judge", false);
			assert.deepEqual(unreadable.length, 1);
			assert.match(unwritable[0] ?? "", /could not be written: /);
		} finally {
			await chmod(join(agentDir, "agents"), 0o755);
		}
	});

	it("answers for a file whose frontmatter the enabled key cannot be patched into", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		// The frontmatter of one line parses as a flow mapping, but no line of the file is `---` alone.
		await userDefinition(agentDir, "judge.md", `--- {"version": 1, "name": "judge", "description": "Judges."}\n---\n\nWork.\n`);
		const unpatchable = await setAgentEnabled(engine, "judge", false);
		assert.deepEqual(unpatchable, [
			`✗ ${join(agentDir, "agents", "judge.md")} could not be changed: the file does not start with a frontmatter block, so there is no enabled key to patch.`,
		]);

		// The block ends in the eyes of the loader at any line that begins with `---`; the patch wants the line alone.
		await userDefinition(agentDir, "spirit.md", `---\nversion: 1\nname: spirit\ndescription: Asks.\n--- trailing\n\nWork.\n`);
		const unterminated = await setAgentEnabled(engine, "spirit", false);
		assert.deepEqual(unterminated, [
			`✗ ${join(agentDir, "agents", "spirit.md")} could not be changed: the frontmatter block of the file never ends, so there is no enabled key to patch.`,
		]);
	});
});

describe("a removal", () => {
	it("refuses an unsafe name, and answers when no dialog can be asked or the answer is no", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const path = await userDefinition(agentDir, "judge.md", "---\nversion: 1\nname: judge\ndescription: Judges.\n---\n\nWork.\n");
		assert.deepEqual(await removeAgentDefinition(engine, "a/b"), [
			'✗ /agent remove: "a/b" is not a safe file name: a name carries no path.',
		]);
		const withoutDialog = await removeAgentDefinition(engine, "judge");
		assert.deepEqual(withoutDialog, [
			"✗ Removing an agent needs your answer, and no dialog can be shown here.",
			`Nothing was removed. Move ${path} aside by hand, or run /agent remove judge where a dialog can be shown.`,
		]);
		assert.deepEqual(await removeAgentDefinition(engine, "judge", async () => false), [
			"Nothing was removed: agent judge stays where it is.",
		]);
		assert.equal((await readFile(path, "utf8")).includes("Judges."), true, "the file is still there");
	});

	it("answers a move the file system refuses", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		await userDefinition(agentDir, "judge.md", "---\nversion: 1\nname: judge\ndescription: Judges.\n---\n\nWork.\n");
		const trash = join(agentDir, "agents", ".trash");
		await mkdir(trash, { recursive: true });
		const now = 1700000000123;
		await mkdir(join(trash, `judge.${Math.floor(now / 1000)}.md`), { recursive: true });
		const lines = await removeAgentDefinition(
			engine,
			"judge",
			async () => true,
			() => now,
		);
		assert.match(lines[0] ?? "", /could not be moved: /);
	});

	it("sweeps what it can of a trash it cannot list, and keeps what it cannot judge", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		await userDefinition(agentDir, "judge.md", "---\nversion: 1\nname: judge\ndescription: Judges.\n---\n\nWork.\n");
		const trash = join(agentDir, "agents", ".trash");
		await mkdir(trash, { recursive: true });
		await symlink(join(agentDir, "nowhere"), join(trash, "dangling.md"));

		// A trash whose entries cannot be listed ends the sweep in silence, and the move fails on it.
		await chmod(trash, 0o000);
		try {
			const refused = await removeAgentDefinition(engine, "judge", async () => true);
			assert.match(refused[0] ?? "", /could not be moved: /);
		} finally {
			await chmod(trash, 0o755);
		}
		// The file is still in its place, and a second removal goes through: the sweep keeps
		// the dangling link it cannot judge, and the definition moves in beside it.
		const lines = await removeAgentDefinition(engine, "judge", async () => true);
		assert.match(lines[0] ?? "", /✓ Agent judge moved to /);
		const kept = await readdir(trash);
		assert.equal(kept.includes("dangling.md"), true, "the entry that cannot be judged keeps its place");
		assert.equal(
			kept.some((name) => name.startsWith("judge.")),
			true,
		);
	});
});

describe("the answers of a test run", () => {
	/** An engine whose delegation answers from a queue: one wait per test run, the last one again. */
	function scriptedEngine(
		cwd: string,
		waits: (SettledRun | EngineFailure)[],
		started: StartedRun | EngineFailure = { ok: true, data: { runId: "wf-scripted000001", status: "running" } },
	): AuthoringEngine {
		let asked = 0;
		return {
			cwd,
			trusted: false,
			createDelegation: async () => started,
			waitFor: async () => {
				const answer = waits[asked];
				asked += 1;
				if (answer !== undefined) return answer;
				return { ok: true, data: { run: { status: "completed" }, returnValue: "" } };
			},
		};
	}

	/** One proposal, then one test run: the answer the run came back with. */
	async function askOf(
		engine: AuthoringEngine,
		task: string,
		draft: AgentDraft = { name: "reviewer", description: "Reviews.", system: "You review." },
	): Promise<{ answer?: string; runId?: string }> {
		const pi = fakePi();
		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		await handleWorkflowAgentCall(pi, engine, { draft: { ...draft } }, printUi);
		const outcome = await handleWorkflowAgentCall(pi, engine, { action: "test_run", task }, printUi);
		assert.equal(outcome.ok, true, JSON.stringify(outcome));
		const answer = outcome as { answer?: string; runId?: string };
		return { answer: answer.answer, runId: answer.runId };
	}

	it("tells what went wrong with a test run: the start, the wait, and the run itself", async () => {
		await withAgentDir();
		const workspace = join(await temporary(), "workspace");

		// The delegation refuses to start: no run is named, and the answer says why.
		const refused = await askOf(
			scriptedEngine(workspace, [], { ok: false, code: "budget_exhausted", message: "no tokens left" }),
			"one",
		);
		assert.equal(refused.runId, undefined, "a run that never started has no id");
		assert.equal(refused.answer, "the delegation did not start: budget_exhausted: no tokens left");

		// The wait on the run fails.
		const waited = await askOf(
			scriptedEngine(workspace, [{ ok: false, code: "engine_gone", message: "the engine stopped" }]),
			"one",
		);
		assert.equal(waited.answer, "the wait on the run failed: engine_gone: the engine stopped");

		// A run that errored names its error; one that was stopped says so without one.
		const errored = await askOf(
			scriptedEngine(workspace, [
				{ ok: true, data: { run: { status: "errored", error: { name: "ToolError", message: "boom" } } } },
			]),
			"one",
		);
		assert.equal(errored.answer, "the run errored: ToolError: boom");
		const unnamed = await askOf(
			scriptedEngine(workspace, [{ ok: true, data: { run: { status: "errored", error: {} } } }]),
			"one",
		);
		assert.equal(unnamed.answer, "the run errored: error: ");
		const stopped = await askOf(scriptedEngine(workspace, [{ ok: true, data: { run: { status: "stopped" } } }]), "one");
		assert.equal(stopped.answer, "the run stopped");

		// What the run returned: nothing, an object, or more than the answer shows.
		const nothing = await askOf(scriptedEngine(workspace, [{ ok: true, data: { run: { status: "completed" } } }]), "one");
		assert.equal(nothing.answer, "(the run returned nothing)");
		const object = await askOf(
			scriptedEngine(workspace, [{ ok: true, data: { run: { status: "completed" }, returnValue: { found: 3 } } }]),
			"one",
		);
		assert.equal(object.answer, '{"found":3}');
		const long = await askOf(
			scriptedEngine(workspace, [{ ok: true, data: { run: { status: "completed" }, returnValue: "x".repeat(4500) } }]),
			"one",
		);
		assert.equal(long.answer?.length, 4001, "an answer longer than the review shows is cut with an ellipsis");
		assert.equal(long.answer?.endsWith("…"), true);
	});

	it("says which fields of the draft a delegation task cannot carry, one field or two", async () => {
		await withAgentDir();
		const workspace = join(await temporary(), "workspace");
		const one = await askOf(fakeEngine(workspace).engine, "one", {
			name: "reviewer",
			description: "Reviews.",
			system: "You review.",
			tools: "read",
		});
		assert.match(one.answer ?? "", /A delegation task has no field for tools, so this test run goes without it\./);
		const two = await askOf(fakeEngine(workspace).engine, "two", {
			name: "reviewer",
			description: "Reviews.",
			system: "You review.",
			tools: "read",
			maxToolCalls: 3,
		});
		assert.match(two.answer ?? "", /no field for tools and maxToolCalls, so this test run goes without them\./);
	});

	it("refuses a proposal without a draft, or with a draft that is not an object", async () => {
		await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		const missing = await handleWorkflowAgentCall(pi, engine, { summary: "no draft came with it" }, printUi);
		assert.equal(missing.ok, false);
		assert.equal((missing as { code: string }).code, "invalid_params");
		assert.match((missing as { message: string }).message, /propose needs "draft"/);
		const number = await handleWorkflowAgentCall(pi, engine, { draft: 42 as unknown as AgentDraft }, printUi);
		assert.equal((number as { code: string }).code, "invalid_params");
		assert.deepEqual(pi.activeTools(), ["workflow_agent"], "a refused call does not close the authoring");
	});

	it("refuses a test_run without a task, or before any proposal", async () => {
		await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		const noTask = await handleWorkflowAgentCall(pi, engine, { action: "test_run" }, printUi);
		assert.equal(noTask.ok, false);
		assert.match((noTask as { message: string }).message, /test_run needs "task"/);
		const blank = await handleWorkflowAgentCall(pi, engine, { action: "test_run", task: "   " }, printUi);
		assert.equal((blank as { code: string }).code, "invalid_params");
		const early = await handleWorkflowAgentCall(pi, engine, { action: "test_run", task: "one" }, printUi);
		assert.equal(early.ok, false);
		assert.match((early as { message: string }).message, /propose" first/);
	});
});

describe("the screens a proposal can take", () => {
	it("confirms with only the fields a draft has, and saves a disabled draft as disabled", async () => {
		const agentDir = await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		await openAuthoring(pi, engine, { action: "create", name: "judge" });
		const { ui, asked } = rpcUi([true]);
		const draft: AgentDraft = {
			name: "judge",
			description: "Judges a test.",
			system: "You judge.",
			enabled: false,
			mcp: false,
		};
		const answer = await handleWorkflowAgentCall(pi, engine, { draft }, ui);
		assert.equal((answer as { decision: string }).decision, "saved");
		assert.equal(asked.length, 1);
		const message = asked[0]?.message ?? "";
		for (const absent of ["whenToUse:", "model:", "thinking:", "tools:"]) {
			assert.equal(message.includes(absent), false, `${absent} is left out when the draft has none`);
		}
		assert.equal(message.includes("enabled: false"), true);
		assert.equal(message.endsWith("You judge."), true, "the system prompt closes the message");
		const path = join(agentDir, "agents", "judge.md");
		const text = await readFile(path, "utf8");
		assert.equal(text.includes("enabled: false"), true);
		assert.equal(text.includes("mcp: false"), true);
		const loaded = parseAgentDefinition(text, "judge", path, "user");
		assert.equal("reason" in loaded, false, JSON.stringify(loaded));
		assert.equal((loaded as { enabled?: boolean }).enabled, false);
	});

	it("reviews on a screen that has only a component, and discards where nothing can answer", async () => {
		await withAgentDir();
		const { engine } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		const { ui, fake } = tuiUi();
		const componentOnly: AuthoringUi = { mode: "tui", hasUI: true, custom: ui.custom };

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		fake.exits.push({ value: "saved" });
		const answer = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT } }, componentOnly);
		assert.equal((answer as { decision: string }).decision, "saved");
		assert.equal(fake.customs, 1, "the review opened without a confirm");
		assert.equal(fake.confirmations.length, 0);

		// A component slot on a screen that reads no answer: nothing answers the confirm, and it reads as no.
		await openAuthoring(pi, engine, { action: "create", name: "judge" });
		const silent: AuthoringUi = { mode: "rpc", hasUI: true, custom: ui.custom };
		const other = await handleWorkflowAgentCall(pi, engine, { draft: { ...DRAFT, name: "judge" } }, silent);
		assert.equal((other as { decision: string }).decision, "discarded");
		assert.deepEqual(pi.activeTools(), [], "the authoring is closed");
	});

	it("stops a review that keeps asking for test runs at three, and then saves", async () => {
		await withAgentDir();
		const { engine, calls } = fakeEngine(join(await temporary(), "workspace"));
		const pi = fakePi();
		const { ui, fake } = tuiUi();

		await openAuthoring(pi, engine, { action: "create", name: "reviewer" });
		for (let count = 0; count < 4; count += 1) fake.exits.push({ value: "test-run" });
		fake.exits.push({ value: "saved" });
		fake.choices.push("one", "two", "three");
		const answer = await handleWorkflowAgentCall(
			pi,
			engine,
			{ draft: { name: "reviewer", description: "Reviews.", system: "You review." } },
			ui,
		);
		assert.equal((answer as { decision: string }).decision, "saved");
		const delegations = calls.filter((call) => call.method === "createDelegation");
		assert.equal(delegations.length, 3, "the fourth ask for a test run spends nothing");
		const waits = calls.filter((call) => call.method === "waitFor");
		assert.equal(waits.length, 3);
		assert.deepEqual(pi.activeTools(), [], "the save closed the authoring");
	});
});
