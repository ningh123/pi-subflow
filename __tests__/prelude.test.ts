import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { CodemodeHostCall, CodemodeResult } from "@earendil-works/pi-codemode";

import type { Outcome } from "../runtime/journal.ts";
import { PRELUDE_LINES, PRELUDE_SOURCE } from "../runtime/prelude.ts";
import { isStallError, mapStack, type SandboxOptions, type SandboxSession, startSandbox } from "../runtime/sandbox.ts";

/** A request the facade sent, as the host reads it. */
type Request = Record<string, unknown> & { op: string };

/** What a handler answers a request with: an outcome, or a promise of one that holds the call until it resolves. */
type Answer = Outcome | Promise<Outcome>;

type Handlers = Partial<Record<string, (request: Request, call: CodemodeHostCall) => Answer>>;

/** The one time the fake host stamps on every result. */
const NOW = 1_700_000_000_000;

/** No test of a script should wait longer than this. */
const TIMEOUT = 20_000;

/** Every sandbox a test started, closed when the file is done, so that no worker outlives a failed assertion. */
const sessions: SandboxSession[] = [];

after(async () => {
	await Promise.all(sessions.map((session) => session.close()));
});

/** A host for one script: it answers every request through handlers, by operation, and remembers what it was asked. */
class FakeHost {
	readonly requests: Request[] = [];
	readonly idles: Array<[number, number]> = [];
	/** The calls the host has not answered yet. */
	readonly unanswered = new Set<number>();
	vmEvents = 0;
	result = Promise.resolve<CodemodeResult>({
		ok: false,
		error: { kind: "sandbox", message: "not started" },
		output: [],
		calls: [],
	});
	private readonly handlers: Handlers;
	private seq = 0;
	private session: SandboxSession | undefined;

	constructor(handlers: Handlers = {}) {
		this.handlers = handlers;
	}

	readonly onCall = (call: CodemodeHostCall): void => {
		const request = call.args as Request;
		this.requests.push(request);
		this.unanswered.add(call.id);
		const handler = this.handlers[request.op] ?? ((): Outcome => ({ ok: true, value: null }));
		// A handler runs a microtask later, so that one that answers later can hold its call.
		void Promise.resolve()
			.then(() => handler(request, call))
			.then(
				(outcome) => this.answer(call.id, outcome),
				() => this.answer(call.id, { ok: false, message: "A handler of the test threw." }),
			);
	};

	readonly onIdle = (seq: number, issued: number): void => {
		this.idles.push([seq, issued]);
	};

	readonly onVmEvent = (): void => {
		this.vmEvents += 1;
	};

	/** Starts `js` behind the facade. */
	start(js: string, options: Partial<SandboxOptions> = {}): void {
		this.session = startSandbox({
			js,
			onCall: this.onCall,
			onIdle: this.onIdle,
			onVmEvent: this.onVmEvent,
			startedAt: NOW,
			...options,
		});
		sessions.push(this.session);
		this.result = this.session.result;
	}

	/** Answers a call. Result numbers run 1, 2, ... in the order the answers are ready. */
	answer(callId: number, outcome: Outcome): void {
		this.unanswered.delete(callId);
		this.seq += 1;
		this.session?.deliver(this.seq, NOW, callId, outcome);
	}

	close(): Promise<void> {
		return this.session?.close() ?? Promise.resolve();
	}

	/** The operations of the requests so far, in the order the script made them. */
	ops(): string[] {
		return this.requests.map((request) => request.op);
	}

	/** The requests of one operation so far. */
	of(op: string): Request[] {
		return this.requests.filter((request) => request.op === op);
	}
}

/** Runs `js` to its end and closes its sandbox. */
async function run(js: string, handlers: Handlers = {}, options: Partial<SandboxOptions> = {}): Promise<FakeHost> {
	const host = new FakeHost(handlers);
	host.start(js, options);
	await host.result;
	await host.close();
	return host;
}

/** Waits until `condition` holds, for a moment at a time. */
async function until(condition: () => boolean): Promise<void> {
	for (let turn = 0; turn < 400 && !condition(); turn++) await new Promise((resolve) => setTimeout(resolve, 5));
	assert.ok(condition(), "the host was never asked what the test waits for");
}

/** A handler that answers with `outcome` once `ms` have passed. */
const delayed = (outcome: Outcome, ms: number) => (): Promise<Outcome> =>
	new Promise((resolve) => setTimeout(() => resolve(outcome), ms));

/** What the host answers an ask with: the value for the script, and the record of the agent's worktree once it has one. */
const asked = (value: unknown, worktree?: unknown): Outcome =>
	worktree === undefined ? { ok: true, value: { value } } : { ok: true, value: { value, worktree } };

/** The operation and phase of each request so far. */
const phases = (host: FakeHost): Array<[string, unknown]> => host.requests.map((request) => [request.op, request.phase]);

describe("PRELUDE_SOURCE", () => {
	it("ends with a line break and counts the lines the script starts after", () => {
		assert.ok(PRELUDE_SOURCE.endsWith("\n"));
		assert.equal(PRELUDE_LINES, PRELUDE_SOURCE.split("\n").length - 1);
		assert.ok(PRELUDE_LINES > 100);
		assert.ok(PRELUDE_SOURCE.startsWith('"use strict";'), "the facade is strict, and so is the script behind it");
	});

	it("declares exactly the names of the facade at the top level, and keeps its own to a double underscore", () => {
		const declared = [...PRELUDE_SOURCE.matchAll(/^(?:const|let|var|function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm)].map(
			(match) => match[1],
		);
		const facade = [
			"args",
			"run",
			"model",
			"agent",
			"phase",
			"log",
			"report",
			"artifact",
			"files",
			"git",
			"world",
			"future",
			"channel",
			"hole",
		];
		assert.deepEqual(
			[...declared.filter((name) => !name.startsWith("__"))].sort(),
			[...facade].sort(),
			"a script may not declare any of these, so nothing else may take a name it could want",
		);
		assert.ok(declared.filter((name) => name.startsWith("__")).length > 0);
	});
});

describe("the facade", () => {
	it("runs a script end to end: a phase, three asks on two agents, a command, a log, a report, a channel, a future, and two artifacts", async () => {
		const js = [
			'phase("plan", "L2C1");',
			'const scout = agent("scout", "You scout.", "L3C14");',
			'const reviewer = agent("reviewer", "You review.", "L4C18");',
			'const first = scout.ask("first", "", "plan", "L5C15");',
			'const second = scout.ask("second", "", "plan", "L6C16");',
			'const review = reviewer.ask("review", "", "plan", "L7C18");',
			"const answers = await Promise.all([first, second, review]);",
			'const cmd = await world.run("echo", ["done"], undefined, "plan", "L9C15");',
			'log("the command ended", "plan", "L10C1");',
			'report({ exitCode: cmd.exitCode }, undefined, "plan", "L11C1");',
			'const stream = channel("results", "plan", "L12C16");',
			"const produced = future(async () => {",
			'\tstream.send(answers[0], "plan");',
			'\tstream.send(answers[1], "plan");',
			'\tstream.close("plan");',
			"});",
			"const received = [];",
			'for await (const item of stream[Symbol.asyncIterator]("plan")) received.push(item);',
			"await produced;",
			'const published = await artifact.markdown("summary", "# Summary", { title: "Summary" }, "plan", "L22C18");',
			'artifact.chart("chart", { x: { field: "exitCode" } }, "plan", "L23C1");',
			"return { answers, exitCode: cmd.exitCode, received, published };",
		].join("\n");
		const host = await run(js, {
			ask: (request) => {
				const agent = request.agent as { name: string };
				return delayed(asked(`answer ${agent.name} ${request.ordinal}`), agent.name === "scout" ? 30 : 5)();
			},
			run: () => ({ ok: true, value: { exitCode: 0, stdout: "", stderr: "" } }),
			artifact: (request) => ({ ok: true, value: { id: request.id, version: 1 } }),
		});
		const result = await host.result;
		assert.ok(result.ok, result.ok ? "" : result.error.stack);
		assert.deepEqual(result.value, {
			answers: ["answer scout 0", "answer scout 1", "answer reviewer 0"],
			exitCode: 0,
			received: ["answer scout 0", "answer scout 1"],
			published: { id: "summary", version: 1 },
		});
		assert.deepEqual(host.ops(), [
			"phase",
			"ask",
			"ask",
			"ask",
			"run",
			"log",
			"report",
			"chan",
			"chan",
			"chan",
			"chan",
			"chan",
			"chan",
			"artifact",
			"declare",
		]);
		assert.deepEqual(
			host.of("ask").map((request) => [(request.agent as { name: string }).name, request.ordinal]),
			[
				["scout", 0],
				["reviewer", 0],
				["scout", 1],
			],
			"the second ask of the scout is sent once its first is answered, beside the reviewer's",
		);
		assert.deepEqual(
			host.requests.map((request) => request.site),
			[
				"L2C1",
				"L5C15",
				"L7C18",
				"L6C16",
				"L9C15",
				"L10C1",
				"L11C1",
				"L12C16",
				"L12C16",
				"L12C16",
				"L12C16",
				"L12C16",
				"L12C16",
				"L22C18",
				"L23C1",
			],
		);
		assert.deepEqual(host.requests[7], {
			op: "chan",
			channelId: 1,
			name: "results",
			event: "create",
			site: "L12C16",
			phase: "plan",
		});
		assert.deepEqual(
			host.of("chan").map((request) => request.event),
			["create", "send", "send", "close", "receive", "receive"],
		);
		assert.deepEqual(host.of("declare")[0], {
			op: "declare",
			kind: "chart",
			id: "chart",
			spec: { x: { field: "exitCode" } },
			site: "L23C1",
			phase: "plan",
		});
		assert.deepEqual(host.of("artifact")[0], {
			op: "artifact",
			kind: "markdown",
			id: "summary",
			content: "# Summary",
			opts: { title: "Summary" },
			site: "L22C18",
			phase: "plan",
		});
		assert.deepEqual(host.of("run")[0], { op: "run", cmd: "echo", args: ["done"], opts: {}, site: "L9C15", phase: "plan" });
		assert.deepEqual(host.of("report")[0], { op: "report", item: { exitCode: 0 }, site: "L11C1", phase: "plan" });
		assert.deepEqual(host.of("log")[0], { op: "log", message: "the command ended", site: "L10C1", phase: "plan" });
	});

	it("keeps the asks of one agent first in, first out while another agent's ask runs beside them", {
		timeout: TIMEOUT,
	}, async () => {
		const js = [
			'const scout = agent("scout", undefined, "L1C14");',
			'const reviewer = agent("reviewer", undefined, "L2C18");',
			'const first = scout.ask("first", "", "", "L3C15");',
			'const second = scout.ask("second", "", "", "L4C16");',
			'const review = reviewer.ask("review", "", "", "L5C18");',
			"const answers = await Promise.all([first, second, review]);",
			"return answers.join();",
		].join("\n");
		let release: (outcome: Outcome) => void = () => undefined;
		const held = new Promise<Outcome>((resolve) => (release = resolve));
		const arrivals: Array<[string, number, number]> = [];
		const host = new FakeHost({
			ask: (request) => {
				const agent = request.agent as { name: string };
				arrivals.push([agent.name, request.ordinal as number, host.unanswered.size]);
				return agent.name === "scout" && request.ordinal === 0 ? held : asked(`done ${agent.name}`);
			},
		});
		try {
			host.start(js);
			await until(() => arrivals.length === 2);
			// Both scout asks were made before either ran: the second has its ordinal already, and waits.
			assert.deepEqual(arrivals, [
				["scout", 0, 1],
				["reviewer", 0, 2],
			]);
			assert.equal(host.of("ask").length, 2, "the second ask of the scout is not sent yet");
			release(asked("done scout"));
			await until(() => arrivals.length === 3);
			assert.deepEqual(arrivals[2], ["scout", 1, 1], "it is sent once the first settled, with nothing of the scout in flight");
			const result = await host.result;
			assert.ok(result.ok);
			assert.equal(result.value, "done scout,done scout,done reviewer");
		} finally {
			await host.close();
		}
	});

	it("starts the next ask of an agent when the one before it threw", async () => {
		const js = [
			'const scout = agent("scout", undefined, "L1C14");',
			"let caught;",
			"try {",
			'\tawait scout.ask("first", "", "", "L4C9");',
			"} catch (error) {",
			"\tcaught = error.code;",
			"}",
			'const next = await scout.ask("second", "", "", "L8C16");',
			"return [caught, next];",
		].join("\n");
		const host = await run(js, {
			ask: (request) =>
				request.ordinal === 0 ? { ok: false, message: "The subagent gave up.", code: "AgentFailed" } : asked("second ran"),
		});
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, ["AgentFailed", "second ran"]);
		assert.deepEqual(
			host.of("ask").map((request) => request.ordinal),
			[0, 1],
		);
	});

	it("passes the schema reference of a typed ask through untouched", async () => {
		const js = [
			'const scout = agent("scout", undefined, "L1C14");',
			'const typed = scout.ask("go", "hole#ab12cd34#3", "", "L2C14");',
			'const plain = scout.ask("go on", "", "", "L3C15");',
			"await Promise.all([typed, plain]);",
			"return 1;",
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(
			host.of("ask").map((request) => [request.schemaRef, request.site]),
			[
				["hole#ab12cd34#3", "L2C14"],
				["", "L3C15"],
			],
		);
	});

	it("hands the script the value of an ask, and makes the worktree of the agent live once an answer carries its record", async () => {
		const js = [
			'const worker = agent("worker", { worktree: true }, "L1C15");',
			"const hadNone = worker.worktree === undefined;",
			'const first = await worker.ask("dig", "", "", "L3C22");',
			"const afterFirst = worker.worktree;",
			'const second = await worker.ask("report", "", "", "L5C23");',
			'const plain = agent("plain", undefined, "L6C15");',
			'await plain.ask("nothing to dig", "", "", "L7C21");',
			'let assigned = "assigned";',
			"try {",
			"\tworker.worktree = {};",
			"} catch (error) {",
			"\tassigned = error.name;",
			"}",
			"return { hadNone, first, afterFirst, second, worktree: worker.worktree, plainHasNone: plain.worktree === undefined, assigned };",
		].join("\n");
		const record = {
			path: "/runs/wf-1/worktrees/n-worker-1a2b3c4d",
			branch: "wf/wf-1/n-worker-1a2b3c4d",
			patchPath: "/runs/wf-1/worktrees/n-worker-1a2b3c4d.patch",
		};
		const host = await run(js, {
			ask: (request) => {
				if ((request.agent as { name: string }).name !== "worker") return asked("nothing to report");
				return request.ordinal === 0 ? asked({ depth: 3 }, record) : asked("done");
			},
		});
		const result = await host.result;
		assert.ok(result.ok, result.ok ? "" : result.error.stack);
		assert.deepEqual(result.value, {
			hadNone: true,
			first: { depth: 3 },
			afterFirst: record,
			second: "done",
			worktree: record,
			plainHasNone: true,
			assigned: "TypeError",
		});
	});

	it("unwraps the value of an answer once, and takes an answer that is not an object as the value itself", async () => {
		const js = [
			'const scout = agent("scout", undefined, "L1C14");',
			'const shaped = await scout.ask("shaped", "", "", "L2C17");',
			'const bare = await scout.ask("bare", "", "", "L3C16");',
			'const none = await scout.ask("none", "", "", "L4C16");',
			"return { shaped, bare, none: none === undefined, worktree: scout.worktree === undefined };",
		].join("\n");
		const inner = { value: 1, worktree: "a value of the answer, not its record" };
		const answers: Record<string, Outcome> = {
			shaped: asked(inner),
			bare: { ok: true, value: "bare text" },
			none: { ok: true, value: undefined },
		};
		const host = await run(js, { ask: (request) => answers[request.instructions as string] });
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, { shaped: inner, bare: "bare text", none: true, worktree: true });
	});

	it("takes the output path from the persona alone, and reads nothing past the four arguments the compiler sends", async () => {
		const js = [
			'const plain = agent("plain", undefined, "L1C14");',
			'const written = agent("written", { outputPath: "report.md" }, "L2C16");',
			'await Promise.all([plain.ask("a", { outputPath: "smuggled.md" }, "", "", "L4C25"), written.ask("b", "", "", "L4C56")]);',
			"return 1;",
		].join("\n");
		const host = await run(js, { ask: () => asked(null) });
		const result = await host.result;
		assert.ok(result.ok);
		// What stands where the schema reference goes is passed on as such, and a fifth argument is not looked at.
		assert.deepEqual(
			host.of("ask").map((request) => [request.schemaRef, request.site, request.outputPath]),
			[
				[{ outputPath: "smuggled.md" }, "", undefined],
				["", "L4C56", "report.md"],
			],
		);
	});

	it("names an agent by its name, and one without a name by its call site and a count that starts at 1", async () => {
		const js = [
			'const named = agent("scout", undefined, "L1C14");',
			'const one = agent(undefined, undefined, "L2C13");',
			'const two = agent(undefined, undefined, "L2C13");',
			'const other = agent(undefined, undefined, "L3C15");',
			'await Promise.all([named.ask("a", "", "", "L4C22"), one.ask("b", "", "", "L5C20"), two.ask("c", "", "", "L6C21"), other.ask("d", "", "", "L7C23")]);',
			"return 1;",
		].join("\n");
		const host = await run(js);
		assert.ok((await host.result).ok);
		assert.deepEqual(
			host.of("ask").map((request) => request.agent),
			[
				{ name: "scout" },
				{ anon: { site: "L2C13", count: 1 } },
				{ anon: { site: "L2C13", count: 2 } },
				{ anon: { site: "L3C15", count: 1 } },
			],
		);
	});

	it("sends the persona with only the fields the script gave, the model as its id, and the per-agent fields on top", async () => {
		const js = [
			'const text = agent("text", "You read.", "L1C13");',
			'const full = agent("full", { system: "You do it all.", model: model("provider/model"), mcp: true, maxToolCalls: 0, worktree: true, cwd: "packages/core", timeoutMs: 5000, outputPath: "report.md" }, "L2C14");',
			'const none = agent("none", undefined, "L3C13");',
			'const some = agent("some", { model: "provider/other", mcp: false }, "L4C14");',
			'await Promise.all([text.ask("a", "", "", "L5C24"), full.ask("b", "", "", "L6C25"), none.ask("c", "", "", "L7C24"), some.ask("d", "", "", "L8C25")]);',
			"return 1;",
		].join("\n");
		const host = await run(js);
		assert.ok((await host.result).ok);
		const asks = host.of("ask");
		const of = (name: string): Request => asks.find((request) => (request.agent as { name: string }).name === name) as Request;
		assert.deepEqual(of("text").persona, { system: "You read." });
		assert.equal(Object.hasOwn(of("text"), "model"), false);
		assert.equal(Object.hasOwn(of("text"), "worktree"), false);
		assert.equal(Object.hasOwn(of("text"), "cwd"), false);
		assert.equal(Object.hasOwn(of("text"), "timeoutMs"), false);
		assert.equal(Object.hasOwn(of("text"), "outputPath"), false);
		assert.deepEqual(of("full").persona, {
			system: "You do it all.",
			model: "provider/model",
			mcp: true,
			maxToolCalls: 0,
			cwd: "packages/core",
			timeoutMs: 5000,
			outputPath: "report.md",
			worktree: true,
		});
		assert.equal(of("full").model, "provider/model");
		assert.equal(of("full").worktree, true);
		assert.equal(of("full").cwd, "packages/core");
		assert.equal(of("full").timeoutMs, 5000);
		assert.equal(of("full").outputPath, "report.md");
		assert.equal(Object.hasOwn(of("none"), "persona"), false);
		assert.deepEqual(of("some").persona, { model: "provider/other", mcp: false });
		assert.equal(of("some").model, "provider/other");
	});

	it("carries the phase each call was given, and an empty name before the first marker", async () => {
		const js = [
			'await world.run("true", undefined, undefined, "", "L1C7");',
			'phase("first", "L2C1");',
			'const stream = channel("c", "first", "L3C16");',
			'stream.send(1, "first");',
			'stream.close("first");',
			"let release;",
			"const held = new Promise((resolve) => { release = resolve; });",
			'const task = future(async () => { await held; log("in the future", "first", "L8C62"); });',
			'phase("second", "L9C1");',
			"release();",
			"await task;",
			'report(1, undefined, "second", "L12C1");',
			"return 1;",
		].join("\n");
		const host = await run(js);
		assert.ok((await host.result).ok);
		assert.deepEqual(phases(host), [
			["run", ""],
			["phase", "first"],
			["chan", "first"],
			["chan", "first"],
			["chan", "first"],
			["phase", "second"],
			// The block was made in first, and it carries first once it goes on: second being current changes nothing it asks.
			["log", "first"],
			["report", "second"],
		]);
	});

	it("steers with the mode steer by default and passes another mode through", async () => {
		const js = [
			'const scout = agent("scout", undefined, "L1C14");',
			'const now = await scout.steer("look at the tests", undefined, "");',
			'const later = await scout.steer("then report", "follow_up", "");',
			"return [now, later];",
		].join("\n");
		const host = await run(js, { steer: (request) => ({ ok: true, value: request.mode === "steer" ? "delivered" : "queued" }) });
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, ["delivered", "queued"]);
		assert.deepEqual(host.of("steer"), [
			{ op: "steer", agent: { name: "scout" }, message: "look at the tests", mode: "steer", phase: "" },
			{ op: "steer", agent: { name: "scout" }, message: "then report", mode: "follow_up", phase: "" },
		]);
	});

	it("sends the arguments of the reads without the optional ones the script left out, and empty ones for a command", async () => {
		const js = [
			"const out = [];",
			'out.push(await files.glob("src/**/*.ts", "", "L2C15"));',
			'out.push(await files.read("README.md", "", "L3C15"));',
			'out.push(await files.grep("TODO", undefined, "", "L4C16"));',
			'out.push(await files.grep("FIXME", "*.ts", "", "L5C16"));',
			'out.push(await git.changedFiles(undefined, "", "L6C14"));',
			'out.push(await git.diff("main", undefined, "", "L7C12"));',
			'out.push(await git.status(undefined, "", "L8C13"));',
			'out.push(await git.log(5, "", "L9C12"));',
			'out.push(await world.run("echo", ["hi"], { output: "discard" }, "", "L10C16"));',
			'out.push(await world.run("true", undefined, undefined, "", "L11C16"));',
			"return out.length;",
		].join("\n");
		const echo = (request: Request): Outcome => ({ ok: true, value: request });
		const ops = ["glob", "read", "grep", "git", "run"];
		const host = await run(js, Object.fromEntries(ops.map((op) => [op, echo])));
		const result = await host.result;
		assert.ok(result.ok);
		assert.equal(result.value, 10);
		assert.deepEqual(
			host.requests.map((request) => ({
				op: request.op,
				fn: request.fn,
				args: request.args,
				site: request.site,
				phase: request.phase,
			})),
			[
				{ op: "glob", fn: undefined, args: ["src/**/*.ts"], site: "L2C15", phase: "" },
				{ op: "read", fn: undefined, args: ["README.md"], site: "L3C15", phase: "" },
				{ op: "grep", fn: undefined, args: ["TODO"], site: "L4C16", phase: "" },
				{ op: "grep", fn: undefined, args: ["FIXME", "*.ts"], site: "L5C16", phase: "" },
				{ op: "git", fn: "changedFiles", args: [], site: "L6C14", phase: "" },
				{ op: "git", fn: "diff", args: ["main"], site: "L7C12", phase: "" },
				{ op: "git", fn: "status", args: [], site: "L8C13", phase: "" },
				{ op: "git", fn: "log", args: [5], site: "L9C12", phase: "" },
				{ op: "run", fn: undefined, args: ["hi"], site: "L10C16", phase: "" },
				{ op: "run", fn: undefined, args: [], site: "L11C16", phase: "" },
			],
		);
		assert.deepEqual(
			host.of("run").map((request) => [request.cmd, request.opts]),
			[
				["echo", { output: "discard" }],
				["true", {}],
			],
		);
	});

	it("passes the run's arguments and id to the script, and the arguments can be written to neither", async () => {
		const js = [
			"let frozen;",
			'try { args.target = "other"; frozen = "writable"; } catch (error) { frozen = error.name; }',
			'return { args, run, frozen, own: Object.hasOwn(run, "amendedFrom") };',
		].join("\n");
		const given = await run(
			js,
			{},
			{ args: { target: "main", count: 2 }, run: { id: "wf-abc123def456", resumedFrom: "wf-previous000" } },
		);
		const result = await given.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, {
			args: { target: "main", count: 2 },
			run: { id: "wf-abc123def456", resumedFrom: "wf-previous000" },
			frozen: "TypeError",
			own: true,
		});
		const empty = await run("return { args, run };");
		const emptyResult = await empty.result;
		assert.ok(emptyResult.ok);
		assert.deepEqual(emptyResult.value, { args: {}, run: { id: "" } });
	});

	it("throws ChannelClosed from send after close, and a script that does not catch it ends with that name", async () => {
		const caught = await run(
			[
				'const stream = channel("c", "", "L1C12");',
				"stream.close();",
				"try {",
				"\tstream.send(1);",
				'\treturn "nothing thrown";',
				"} catch (error) {",
				"\treturn [error.code, error.name, error.message];",
				"}",
			].join("\n"),
		);
		const caughtResult = await caught.result;
		assert.ok(caughtResult.ok);
		assert.deepEqual(caughtResult.value, [
			"ChannelClosed",
			"ChannelClosed",
			"The channel c is closed: nothing can be sent after close().",
		]);
		assert.deepEqual(
			caught.of("chan").map((request) => request.event),
			["create", "close"],
		);

		const uncaught = await run(
			['const stream = channel("c", "", "L1C12");', 'stream.close("")', 'stream.send(1, "");'].join("\n"),
		);
		const failed = await uncaught.result;
		assert.equal(failed.ok, false);
		if (failed.ok) return;
		assert.equal(failed.error.kind, "script");
		assert.equal(failed.error.name, "ChannelClosed");
		assert.match(
			mapStack(failed.error.stack ?? "", PRELUDE_LINES),
			/^ChannelClosed: .*\n {4}at <anonymous> \(codemode\.js:3:8\)$/,
		);
	});

	it("closes a channel once, ends the loops of its receivers, and mirrors every event to the host with the phase of the call that made it", async () => {
		const js = [
			'const stream = channel("mailbox", "made", "L1C14");',
			"const seen = [];",
			'const consumer = future(async () => { for await (const item of stream[Symbol.asyncIterator]("loop")) seen.push(item); return "ended"; });',
			'stream.send(1, "sent");',
			'stream.close("closed");',
			'stream.close("closed");',
			"const ended = await consumer;",
			"return { seen, ended };",
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, { seen: [1], ended: "ended" });
		// Every event carries the phase of the call that made it: the channel() call, the loop that receives, the send, or the close.
		assert.deepEqual(
			host.of("chan").map((request) => [request.event, request.channelId, request.name, request.site, request.phase]),
			[
				["create", 1, "mailbox", "L1C14", "made"],
				["wait", 1, "mailbox", "L1C14", "loop"],
				["send", 1, "mailbox", "L1C14", "sent"],
				["receive", 1, "mailbox", "L1C14", "sent"],
				["close", 1, "mailbox", "L1C14", "closed"],
			],
		);
	});

	it("hands each item to exactly one of two consumers", async () => {
		const js = [
			'const stream = channel("work", "", "L1C14");',
			"const taken = [[], []];",
			'const consumers = taken.map((list) => future(async () => { for await (const item of stream[Symbol.asyncIterator]("")) list.push(item); }));',
			"for (let at = 0; at < 6; at++) stream.send(at);",
			"stream.close();",
			"await Promise.all(consumers);",
			"return taken;",
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, [
			[0, 2, 4],
			[1, 3, 5],
		]);
		assert.equal(host.of("chan").filter((request) => request.event === "receive").length, 6);
	});

	it("ends the run with a stall when a consumer waits on an open channel and nothing is in flight", {
		timeout: TIMEOUT,
	}, async () => {
		const js = [
			'const stream = channel("mailbox", "", "L1C14");',
			'for await (const item of stream[Symbol.asyncIterator]("")) {',
			'\tlog("got one", "", "L3C6");',
			"}",
			'return "never";',
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.equal(result.ok, false);
		if (result.ok) return;
		assert.ok(isStallError(result.error), result.error.message);
		assert.deepEqual(
			host.of("chan").map((request) => request.event),
			["create", "wait"],
		);
	});

	it("mirrors leave when a receiver that waits goes away without a value, and ends the wait it is in", async () => {
		const js = [
			'const stream = channel("mailbox", "", "L1C14");',
			'const iterator = stream[Symbol.asyncIterator]("taken");',
			"const pending = iterator.next();",
			"const ended = await iterator.return();",
			"const settled = await pending;",
			"return { ended: ended.done, settled: settled.done, noValue: settled.value === undefined };",
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, { ended: true, settled: true, noValue: true });
		assert.deepEqual(
			host.of("chan").map((request) => [request.event, request.channelId, request.name, request.site, request.phase]),
			[
				["create", 1, "mailbox", "L1C14", ""],
				["wait", 1, "mailbox", "L1C14", "taken"],
				["leave", 1, "mailbox", "L1C14", "taken"],
			],
			"the receiver waits and leaves in the phase it was handed",
		);
	});

	it("leaves the next receiver waiting when one goes away, and a send reaches that one", async () => {
		const js = [
			'const stream = channel("mailbox", "", "L1C14");',
			'const gone = stream[Symbol.asyncIterator]("abandoned");',
			"const abandoned = gone.next();",
			'const consumer = future(async () => { for await (const item of stream[Symbol.asyncIterator]("")) return "got " + item; });',
			"await gone.return();",
			"const abandonedDone = (await abandoned).done;",
			'stream.send(7, "");',
			"const got = await consumer;",
			'stream.close("");',
			"return { abandonedDone, got };",
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, { abandonedDone: true, got: "got 7" });
		assert.deepEqual(
			host.of("chan").map((request) => request.event),
			["create", "wait", "wait", "leave", "send", "receive", "close"],
		);
	});

	it("sends no leave for a loop that stops once it has its value, because its wait was answered", async () => {
		const loops = [
			'for await (const item of stream[Symbol.asyncIterator]("")) { break; } return "left";',
			'for await (const item of stream[Symbol.asyncIterator]("")) { return "item " + item; }',
			'try { for await (const item of stream[Symbol.asyncIterator]("")) { throw new Error("enough"); } } catch (error) { return error.message; }',
		];
		const expected = ["left", "item 1", "enough"];
		for (const [at, loop] of loops.entries()) {
			const js = [
				'const stream = channel("mailbox", "", "L1C14");',
				`const consumer = future(async () => { ${loop} });`,
				'stream.send(1, "");',
				"const outcome = await consumer;",
				'stream.close("");',
				"return outcome;",
			].join("\n");
			const host = await run(js);
			const result = await host.result;
			assert.ok(result.ok, result.ok ? "" : result.error.stack);
			assert.equal(result.value, expected[at]);
			assert.deepEqual(
				host.of("chan").map((request) => request.event),
				["create", "wait", "send", "receive", "close"],
			);
		}
	});

	it("lets a stall after a waiting receiver left reach the host with no receiver left waiting", async () => {
		const js = [
			'const stream = channel("mailbox", "", "L1C14");',
			'const iterator = stream[Symbol.asyncIterator]("");',
			"const pending = iterator.next();",
			"await iterator.return();",
			"await pending;",
			"await new Promise(() => {});",
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.equal(result.ok, false);
		if (result.ok) return;
		assert.ok(isStallError(result.error));
		// Every wait of the channel was answered by a leave: the host has no waiting receiver to name.
		assert.deepEqual(
			host.of("chan").map((request) => request.event),
			["create", "wait", "leave"],
		);
	});

	it("drops the failure of a request whose answer the script never sees", async () => {
		const js = [
			'phase("a", "L1C1");',
			'log("hello", "", "L2C1");',
			'report({ fine: true }, undefined, "", "L3C1");',
			'artifact.chart("chart", {}, "", "L4C1");',
			'const stream = channel("c", "", "L5C11");',
			'stream.close("");',
			'return "still here";',
		].join("\n");
		const refused = (): Outcome => ({ ok: false, message: "The host refused it.", code: "Refused" });
		const host = await run(js, { phase: refused, log: refused, report: refused, declare: refused, chan: refused });
		const result = await host.result;
		assert.ok(result.ok);
		assert.equal(result.value, "still here");
		assert.equal(host.requests.length, 6, "every request was still sent, so the host numbers and journals it");
	});

	it("refuses a report item that has no JSON, where the script can see it", async () => {
		const js = [
			"const names = [];",
			"for (const item of [() => 1, undefined, 1n]) {",
			'\ttry { report(item, undefined, "", "L3C19"); names.push("reported"); } catch (error) { names.push(error.name); }',
			"}",
			'report({ fine: true }, undefined, "", "L6C13");',
			"return names;",
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, ["TypeError", "TypeError", "TypeError"]);
		assert.deepEqual(
			host.of("report").map((request) => request.item),
			[{ fine: true }],
		);
	});

	it("names a failure the host coded after its code, so that one the script does not catch reports it", async () => {
		const gave = { ok: false, message: "The subagent gave up.", code: "AgentFailed" } satisfies Outcome;
		const caught = await run(
			[
				"try {",
				'\tawait agent("a", undefined, "L2C10").ask("x", "", "", "L2C29");',
				'\treturn "nothing thrown";',
				"} catch (error) {",
				'\treturn { code: error.code, own: Object.hasOwn(error, "code"), name: error.name, message: error.message };',
				"}",
			].join("\n"),
			{ ask: () => gave },
		);
		const caughtResult = await caught.result;
		assert.ok(caughtResult.ok);
		assert.deepEqual(caughtResult.value, {
			code: "AgentFailed",
			own: true,
			name: "AgentFailed",
			message: "The subagent gave up.",
		});
		const uncaught = await run('await agent("a", undefined, "L1C8").ask("x", "", "L1C29");', { ask: () => gave });
		const failed = await uncaught.result;
		assert.equal(failed.ok, false);
		if (failed.ok) return;
		assert.equal(failed.error.name, "AgentFailed");
	});

	it("calls the body of a future at once and returns its promise", async () => {
		const js = [
			"const order = [];",
			'const task = future(async () => { order.push("started"); const answer = await agent("a", undefined, "L2C66").ask("x", "", "", "L2C79"); order.push("answered"); return answer; });',
			'order.push("after future");',
			"const answer = await task;",
			'let caught = "nothing thrown";',
			'try { await future(() => { throw new Error("at once"); }); } catch (error) { caught = error.message; }',
			"return { order, answer, caught };",
		].join("\n");
		const host = await run(js, { ask: () => asked("the answer") });
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, { order: ["started", "after future", "answered"], answer: "the answer", caught: "at once" });
	});

	/** A host that answers a worker whose second ask fails, as an agent does. */
	const secondAskFails = (): ((request: Request) => Outcome) => (request) =>
		(request.instructions as string).endsWith("2")
			? { ok: false, code: "AgentFailed", message: "the subagent could not read src/missing.ts" }
			: asked(`answer ${request.instructions as string}`);

	it("reports a future that rejected and that nothing handles, with the name, the message, and the stack of the error", async () => {
		const js = [
			'const scout = agent("scout", undefined, "L1C14");',
			"const scouting = future(async () => {",
			'\tawait scout.ask("look around", "", "", "L3C8");',
			'\tthrow new TypeError("the answer could not be read");',
			"});",
			'const other = await agent("other", undefined, "L6C15").ask("unrelated", "", "", "L6C29");',
			'return "done with " + other;',
		].join("\n");
		const host = await run(js, { ask: () => asked("an answer") });
		const result = await host.result;
		// The host of a test answers the report like any request; the driver ends the run on it.
		assert.ok(result.ok);
		assert.equal(result.value, "done with an answer");
		const [report, ...more] = host.of("unhandled");
		assert.deepEqual(more, [], "one rejection makes one report");
		assert.equal(report?.name, "TypeError");
		assert.equal(report?.message, "the answer could not be read");
		// The stack is the error's own as the sandbox gives it: its frames, and the throw among them.
		assert.match(String(report?.stack), new RegExp(`^\\s+at <anonymous> \\(codemode\\.js:${PRELUDE_LINES + 4}:\\d+\\)\\n$`));
		assert.deepEqual(Object.keys(report ?? {}).sort(), ["message", "name", "op", "stack"]);
	});

	it("reports a block that throws at once and that nobody awaits, and one that throws what is no error", async () => {
		const js = [
			'future(() => { throw new RangeError("at once, unseen"); });',
			'future(async () => { await agent("a", undefined, "L2C22").ask("x", "", "", "L2C33"); throw "just a string"; });',
			'await agent("b", undefined, "L3C7").ask("y", "", "", "L3C20");',
			"return 1;",
		].join("\n");
		const host = await run(js, { ask: () => asked("an answer") });
		assert.ok((await host.result).ok);
		const reports = host.of("unhandled").map(({ name, message }) => [name, message]);
		assert.deepEqual(reports, [
			["RangeError", "at once, unseen"],
			["Error", "just a string"],
		]);
		assert.equal("stack" in (host.of("unhandled")[1] ?? {}), false, "a value that is no error has no stack to send");
	});

	it("reports nothing for a future whose rejection the script handles", async () => {
		const js = [
			'const failing = () => future(() => { throw new RangeError("handled"); });',
			"const caught = [];",
			"\ttry { await failing(); } catch (error) { caught.push(error.name); }",
			"\tconst direct = failing();",
			"\tawait direct.catch((error) => caught.push(error.message));",
			'\tcaught.push(await failing().then(() => "fulfilled", (error) => error.name + " then"));',
			'\ttry { await failing().finally(() => caught.push("finally")); } catch { caught.push("after finally"); }',
			'\tconst raced = Promise.race([failing().catch(() => "lost"), agent("a", undefined, "L8C44").ask("x", "", "", "L8C52")]);',
			"\tcaught.push(await raced);",
			"\treturn caught;",
		].join("\n");
		const host = await run(js, { ask: () => asked("won") });
		const result = await host.result;
		assert.ok(result.ok, result.ok ? "" : result.error.stack);
		assert.deepEqual(result.value, ["RangeError", "handled", "RangeError then", "finally", "after finally", "lost"]);
		assert.deepEqual(host.of("unhandled"), []);
	});

	it("hands the script a promise still, which is awaited, chained, and taken by Promise.all as any other", async () => {
		const js = [
			"const task = future(() => 41);",
			"const chained = task.then((value) => value + 1);",
			"const [first, second, third] = await Promise.all([task, chained, future(() => 43)]);",
			"return { isPromise: task instanceof Promise, first, second, third, same: chained instanceof Promise };",
		].join("\n");
		const host = await run(js);
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, { isPromise: true, first: 41, second: 42, third: 43, same: true });
		assert.deepEqual(host.of("unhandled"), []);
	});

	it("reports nothing for the pipeline of the skill written as it should be, with a finally that closes the channel and the block awaited after the loop", async () => {
		const js = [
			'const ch = channel("results", "", "L1C12");',
			"const produced = future(async () => {",
			"\ttry {",
			'\t\tfor (const n of [1, 2, 3]) ch.send(await agent("worker", undefined, "L5C37").ask(String(n), "", "", "L5C53"));',
			"\t} finally {",
			'\t\tch.close("");',
			"\t}",
			"});",
			"const got = [];",
			'for await (const item of ch[Symbol.asyncIterator]("")) got.push(item);',
			'\tlet failure = "nothing thrown";',
			'\ttry { await produced; } catch (error) { failure = error.name + ": " + error.message; }',
			"\treturn { got, failure };",
		].join("\n");
		const host = await run(js, { ask: secondAskFails() });
		const result = await host.result;
		// The handler comes a few turns after the rejection, within the same drain: the script sees the error itself.
		assert.ok(result.ok, result.ok ? "" : result.error.stack);
		assert.deepEqual(result.value, { got: ["answer 1"], failure: "AgentFailed: the subagent could not read src/missing.ts" });
		assert.deepEqual(host.of("unhandled"), []);
	});

	it("reports a producer that fails without closing its channel, where the run used to end as a deadlock of the channel", async () => {
		const js = [
			'const ch = channel("results", "", "L1C12");',
			"future(async () => {",
			'\tfor (const n of [1, 2, 3]) ch.send(await agent("worker", undefined, "L3C38").ask(String(n), "", "", "L3C54"));',
			'\tch.close("");',
			"});",
			"const got = [];",
			'for await (const item of ch[Symbol.asyncIterator]("")) got.push(item);',
			"return got;",
		].join("\n");
		const host = await run(js, { ask: secondAskFails() });
		const result = await host.result;
		// A host that answers the report instead of ending the run on it leaves the consumer waiting, as before.
		assert.equal(result.ok, false);
		if (!result.ok) assert.ok(isStallError(result.error), result.error.message);
		assert.deepEqual(
			host.of("unhandled").map(({ name, message }) => [name, message]),
			[["AgentFailed", "the subagent could not read src/missing.ts"]],
		);
	});

	it("reports a producer that fails after closing its channel and that nobody awaits, where the run used to succeed with items missing", async () => {
		const js = [
			'const ch = channel("results", "", "L1C12");',
			"future(async () => {",
			"\ttry {",
			'\t\tfor (const n of [1, 2, 3]) ch.send(await agent("worker", undefined, "L4C40").ask(String(n), "", "", "L4C56"));',
			"\t} finally {",
			'\t\tch.close("");',
			"\t}",
			"});",
			"const got = [];",
			'for await (const item of ch[Symbol.asyncIterator]("")) got.push(item);',
			"return got;",
		].join("\n");
		const host = await run(js, { ask: secondAskFails() });
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, ["answer 1"]);
		assert.deepEqual(
			host.of("unhandled").map(({ name, message }) => [name, message]),
			[["AgentFailed", "the subagent could not read src/missing.ts"]],
		);
	});

	it("reports a block whose handler comes a turn after the rejection was seen, as when the loop over the channel runs in a helper", async () => {
		const js = [
			"async function collect(stream) {",
			"\tconst got = [];",
			'\tfor await (const item of stream[Symbol.asyncIterator]("")) got.push(item);',
			"\treturn got;",
			"}",
			'const ch = channel("results", "", "L6C12");',
			"const produced = future(async () => {",
			"\ttry {",
			'\t\tfor (const n of [1, 2]) ch.send(await agent("worker", undefined, "L9C37").ask(String(n), "", "", "L9C53"));',
			"\t} finally {",
			"\t\tch.close();",
			"\t}",
			"});",
			"\tconst got = await collect(ch);",
			'\tlet failure = "nothing thrown";',
			"\ttry { await produced; } catch (error) { failure = error.name; }",
			"\treturn { got, failure };",
		].join("\n");
		const host = await run(js, { ask: secondAskFails() });
		const result = await host.result;
		// The report cannot wait for a handler further on than the turn it is seen in: the host is told
		// that the script is done in the same breath as that the queue has drained, and a block nobody
		// awaits would end the run as a success with what it was to make missing. So this is reported,
		// and the rule for a script is to handle a block where it is made or where its result is consumed.
		assert.ok(result.ok, result.ok ? "" : result.error.stack);
		assert.deepEqual(result.value, { got: ["answer 1"], failure: "AgentFailed" });
		assert.deepEqual(
			host.of("unhandled").map(({ name, message }) => [name, message]),
			[["AgentFailed", "the subagent could not read src/missing.ts"]],
		);
	});

	it("reports a rejection whose handler comes only after the script waited for something else, as nothing handles it by the time the microtask queue has drained", async () => {
		const js = [
			'const late = future(() => { throw new Error("too late"); });',
			'\tconst answer = await agent("a", undefined, "L2C18").ask("x", "", "", "L2C32");',
			'\ttry { await late; } catch (error) { return "caught " + error.message + " after " + answer; }',
		].join("\n");
		const host = await run(js, { ask: () => asked("an answer") });
		const result = await host.result;
		assert.ok(result.ok);
		assert.equal(result.value, "caught too late after an answer");
		assert.deepEqual(
			host.of("unhandled").map(({ name, message }) => [name, message]),
			[["Error", "too late"]],
		);
	});
});

describe("holes", () => {
	/** A fill as the compiler prints it: an async arrow function over the bindings around its hole. */
	const FILL = [
		"async () => {",
		'  const answer = await agent("fixer", undefined, "L1C20").ask("Fix " + found.path, "", "", "L1C14");',
		"  return { problem: found.problem, answer };",
		"}",
	].join("\n");

	it("runs the filled form of a hole at once, without asking the host", async () => {
		const js = [
			'const value = await hole("plan", "decide", async () => { const answer = await agent("a", undefined, "L1C62").ask("inside", "", "", "L1C73"); return "filled " + answer; }, undefined, "", "L1C16");',
			"return value;",
		].join("\n");
		const host = await run(js, { ask: () => asked("ok") });
		const result = await host.result;
		assert.ok(result.ok);
		assert.equal(result.value, "filled ok");
		assert.deepEqual(host.ops(), ["ask"]);
	});

	it("parks at a hole without a body until the host answers, while the rest goes on, and then runs the body with the snapshot", {
		timeout: TIMEOUT,
	}, async () => {
		const js = [
			'let reached = "before";',
			'const later = future(async () => { await agent("other", undefined, "L2C25").ask("meanwhile", "", "", "L2C43"); reached = "after"; });',
			'const found = { problem: "slow start-up", path: "src/main.ts" };',
			'const value = await hole("plan", "What about " + found.problem, undefined, { found }, "", "L4C16");',
			"await later;",
			"return { value, reached };",
		].join("\n");
		let answerHole: () => void = () => undefined;
		const decided = new Promise<void>((resolve) => (answerHole = resolve));
		let fills = 0;
		const host = new FakeHost({
			ask: (request) => asked(request.instructions === "meanwhile" ? "carried on" : "fixed"),
			hole: () => {
				fills += 1;
				return decided.then(() => ({ ok: true, value: { body: FILL, schemas: { "hole#0": { type: "object" } } } }));
			},
		});
		try {
			host.start(js);
			await until(() => host.of("ask").length === 1 && host.of("hole").length === 1 && host.unanswered.size === 1);
			assert.equal(fills, 1, "the hole was asked for once");
			assert.equal(host.unanswered.size, 1, "the other ask was answered: only the hole is left waiting");
			answerHole();
			const result = await host.result;
			assert.ok(result.ok);
			assert.deepEqual(result.value, { value: { problem: "slow start-up", answer: "fixed" }, reached: "after" });
			assert.deepEqual(host.of("hole"), [
				{ op: "hole", site: "L4C16", name: "plan", prompt: "What about slow start-up", snapshotKeys: ["found"], phase: "" },
			]);
			assert.deepEqual(
				host.of("ask").map((request) => request.instructions),
				["meanwhile", "Fix src/main.ts"],
			);
		} finally {
			await host.close();
		}
	});

	it("asks the host again at every reach of a site in a loop, and gets the body again", async () => {
		const js = [
			"let total = 0;",
			"for (const item of [1, 2, 3]) {",
			'\tconst value = await hole("plan", "Item " + item, undefined, { item }, "", "L3C19");',
			"\ttotal += value.size;",
			"}",
			"return total;",
		].join("\n");
		let answers = 0;
		const host = await run(js, {
			hole: () => {
				answers += 1;
				return { ok: true, value: { body: "async () => {\n  return { size: item };\n}", schemas: {} } };
			},
		});
		const result = await host.result;
		assert.ok(result.ok);
		assert.equal(result.value, 6);
		assert.equal(answers, 3);
		assert.deepEqual(
			host.of("hole").map((request) => [request.prompt, request.snapshotKeys]),
			[
				["Item 1", ["item"]],
				["Item 2", ["item"]],
				["Item 3", ["item"]],
			],
		);
	});

	it("lets a fill call the facade and leave a hole of its own", async () => {
		const fill = [
			"async () => {",
			'  phase("inside", "L1C3");',
			'  const text = await files.read("README.md", "", "L2C35");',
			'  const nested = await hole("inner", "Why " + found.problem, undefined, { found }, "", "L3C48");',
			'  return text + "/" + nested;',
			"}",
		].join("\n");
		const js = [
			'const found = { problem: "slow start-up" };',
			'return await hole("outer", "decide", undefined, { found }, "", "L2C16");',
		].join("\n");
		const host = await run(js, {
			hole: (request) => ({
				ok: true,
				value: { body: request.name === "outer" ? fill : 'async () => {\n  return "decided";\n}', schemas: {} },
			}),
			read: () => ({ ok: true, value: "text" }),
		});
		const result = await host.result;
		assert.ok(result.ok, result.ok ? "" : result.error.stack);
		assert.equal(result.value, "text/decided");
		assert.deepEqual(
			host.requests.map((request) => request.op + (request.name === undefined ? "" : `:${request.name}`)),
			["hole:outer", "phase:inside", "read", "hole:inner"],
		);
	});

	it("gives the body the snapshot as its argument", async () => {
		const js = 'const found = { problem: "slow start-up" };\nreturn await hole("outer", "decide", undefined, { found }, "L2C8");';
		const host = await run(js, {
			hole: () => ({ ok: true, value: { body: "async (snapshot) => {\n  return snapshot.found.problem;\n}", schemas: {} } }),
		});
		const result = await host.result;
		assert.ok(result.ok);
		assert.equal(result.value, "slow start-up");
	});

	it("fails the hole where the host's answer cannot run, or where the host refused it", async () => {
		const js = [
			"const outcomes = [];",
			'const names = ["nobody", "number", "refused"];',
			"for (const name of names) {",
			"\ttry {",
			'\t\tawait hole(name, "decide", undefined, {}, "", "L6C9");',
			"\t} catch (error) {",
			'\t\toutcomes.push(error.code ?? error.name + ": " + error.message);',
			"\t}",
			"}",
			"return outcomes;",
		].join("\n");
		const host = await run(js, {
			hole: (request) => {
				if (request.name === "nobody") return { ok: true, value: { schemas: {} } };
				if (request.name === "number") return { ok: true, value: { body: "42", schemas: {} } };
				return { ok: false, message: "The run was stopped.", code: "Cancelled" };
			},
		});
		const result = await host.result;
		assert.ok(result.ok);
		assert.deepEqual(result.value, [
			"TypeError: The host answered the hole at L6C9 without the JavaScript of a body.",
			"TypeError: not a function",
			"Cancelled",
		]);
	});

	it("reports a frame of a fill by the lines of the evaluated text, which are the lines of its body", async () => {
		const body = 'async () => {\n  const here = 1;\n  throw new Error("from the fill");\n}';
		const js = 'const found = {};\nawait hole("boom", "decide", undefined, { found }, "L2C7");';
		const host = await run(js, { hole: () => ({ ok: true, value: { body, schemas: {} } }) });
		const result = await host.result;
		assert.equal(result.ok, false);
		if (result.ok) return;
		assert.equal(result.error.name, "Error");
		// The body starts on the second line of the evaluated text: its third line is line 4 there.
		assert.match(result.error.stack ?? "", /\(<input>:4:13\)\n/);
		const mapped = mapStack(result.error.stack ?? "", PRELUDE_LINES);
		assert.deepEqual(
			mapped.split("\n").slice(1),
			["    at <anonymous> (<input>:4:13)", "    at <anonymous> (<input>:6:3)"],
			"the frames of the facade are gone and the ones of the body stay as they are",
		);
	});
});
