import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { CodemodeError, CodemodeHostCall, CodemodeResult } from "@earendil-works/pi-codemode";

import type { Outcome } from "../runtime/journal.ts";
import { PRELUDE_LINES, preludeLinesOf } from "../runtime/prelude.ts";
import {
	isStallError,
	mapStack,
	type SandboxOptions,
	type SandboxOutcome,
	type SandboxSession,
	scriptFrames,
	startSandbox,
} from "../runtime/sandbox.ts";

/** The one time a host stamps on a result, and where the clock of the VM starts. */
const NOW = 1_700_000_000_000;

/** What a test may add to the options of a sandbox. */
type Extras = Omit<Partial<SandboxOptions>, "js" | "onCall" | "onIdle" | "onVmEvent">;

/** Every sandbox a test started, closed when the file is done, so that no worker outlives a failed assertion. */
const sessions: SandboxSession[] = [];

after(async () => {
	await Promise.all(sessions.map((session) => session.close()));
});

/** A host for one script. It answers every call with `null` unless the test answers it itself. */
class Host {
	readonly session: SandboxSession;
	readonly calls: CodemodeHostCall[] = [];
	readonly idles: Array<[number, number]> = [];
	vmEvents = 0;
	private seq = 0;

	constructor(js: string, extras: Extras = {}, answer?: (call: CodemodeHostCall, host: Host) => void) {
		this.session = startSandbox({
			js,
			startedAt: NOW,
			onCall: (call) => {
				this.calls.push(call);
				if (answer === undefined) this.reply(call.id, { ok: true, value: null });
				else answer(call, this);
			},
			onIdle: (seq, issued) => {
				this.idles.push([seq, issued]);
			},
			onVmEvent: () => {
				this.vmEvents += 1;
			},
			...extras,
		});
		sessions.push(this.session);
	}

	/** Answers a call as the next result. */
	reply(callId: number, outcome: SandboxOutcome): void {
		this.deliver(this.seq + 1, NOW, callId, outcome);
	}

	/** Answers a call as result `seq`, with the VM reading `now` while it applies it. */
	deliver(seq: number, now: number, callId: number, outcome: SandboxOutcome): void {
		this.seq = seq;
		this.session.deliver(seq, now, callId, outcome);
	}

	close(): Promise<void> {
		return this.session.close();
	}
}

/** Waits until `condition` holds, for a moment at a time. */
async function until(condition: () => boolean): Promise<void> {
	for (let turn = 0; turn < 400 && !condition(); turn++) await new Promise((resolve) => setTimeout(resolve, 5));
	assert.ok(condition(), "the VM never did what the test waits for");
}

/** A value the host answers with. */
const OK: Outcome = { ok: true, value: "answered" };

/** The value of a run that ended well. A run that did not fails the test with its error. */
function ended(result: CodemodeResult): unknown {
	if (!result.ok) assert.fail(result.error.stack ?? result.error.message);
	return result.value;
}

describe("preludeLinesOf", () => {
	it("counts the lines a facade takes before the script, with or without its last line break", () => {
		assert.equal(preludeLinesOf("const a = 1;\nconst b = 2;"), 2);
		assert.equal(preludeLinesOf("const a = 1;\nconst b = 2;\n"), 2);
		assert.equal(preludeLinesOf(""), 1);
	});
});

describe("mapStack", () => {
	/** A stack as the sandbox reports it for a script behind the facade, with a line inside the facade. */
	const stack = [
		"RangeError: deep",
		"    at work (codemode.js:2:26)",
		"    at <anonymous> (codemode.js:409:12)",
		"    at map (native)",
		"    at codemode.js:411:1",
		"    at <anonymous> (<input>:4:13)",
		"    at settle (codemode-prelude.js:419:33)",
	].join("\n");

	it("moves frames back by the lines of the facade and drops the frames inside it", () => {
		assert.equal(
			mapStack(stack, 406),
			[
				"RangeError: deep",
				"    at <anonymous> (codemode.js:3:12)",
				"    at map (native)",
				"    at codemode.js:5:1",
				"    at <anonymous> (<input>:4:13)",
				"    at settle (codemode-prelude.js:419:33)",
			].join("\n"),
		);
	});

	it("keeps every line that names no line of the sandbox, and a frame on the first line of the script", () => {
		const other = "Error: elsewhere\n    at <anonymous> (<input>:3:9)\n    at work (codemode.js:407:1)";
		assert.equal(mapStack(other, 406), "Error: elsewhere\n    at <anonymous> (<input>:3:9)\n    at work (codemode.js:1:1)");
		assert.equal(mapStack("", 406), "");
	});

	it("leaves the frames as they are for a facade of no lines", () => {
		assert.equal(mapStack(stack, 0), stack);
	});
});

describe("scriptFrames", () => {
	it("lists the frames of the script with the positions the sandbox reported, as mapLocation takes them", () => {
		const stack =
			"Error: x\n    at boom (codemode.js:409:12)\n    at __call (codemode.js:21:33)\n    at <anonymous> (codemode.js:411:1)\n    at codemode.js:413:5\n    at f (<input>:2:3)";
		assert.deepEqual(scriptFrames(stack, 406), [
			{ name: "boom", line: 409, column: 12 },
			{ name: "<anonymous>", line: 411, column: 1 },
			{ name: "<anonymous>", line: 413, column: 5 },
		]);
		assert.deepEqual(scriptFrames("Error: x", 406), []);
	});
});

describe("isStallError", () => {
	it("recognizes the stall the sandbox reports for a promise nothing can settle", async () => {
		const host = new Host('try {\n\tawait new Promise(() => {});\n} catch (error) {\n\treturn "caught";\n}\nreturn "ended";');
		try {
			const result = await host.session.result;
			assert.equal(result.ok, false);
			if (result.ok) return;
			assert.equal(result.error.kind, "script");
			assert.equal(result.error.stack, undefined);
			assert.equal(isStallError(result.error), true);
		} finally {
			await host.close();
		}
	});

	it("refuses an error the script threw that says the same, which has a stack", async () => {
		const message =
			"The script is waiting on a promise that can never settle: no tool call is pending, and timers do not exist here.";
		const host = new Host(`throw new Error(${JSON.stringify(message)});`);
		try {
			const result = await host.session.result;
			assert.equal(result.ok, false);
			if (result.ok) return;
			assert.equal(result.error.message, message);
			assert.ok(result.error.stack);
			assert.equal(isStallError(result.error), false);
		} finally {
			await host.close();
		}
	});

	it("refuses a failure of another kind", () => {
		const stalled: CodemodeError = {
			kind: "script",
			message: "The script is waiting on a promise that can never settle: no tool call is pending, and timers do not exist here.",
		};
		assert.equal(isStallError({ ...stalled, kind: "aborted" }), false);
		assert.equal(isStallError({ ...stalled, kind: "sandbox" }), false);
		assert.equal(isStallError({ ...stalled, kind: "timeout" }), false);
		assert.equal(isStallError({ kind: "script", message: "x is not a function" }), false);
	});
});

describe("startSandbox", () => {
	it("runs the script behind the facade and reports its value", async () => {
		const host = new Host("return 1 + 1;");
		try {
			const result = await host.session.result;
			assert.ok(result.ok);
			assert.equal(result.value, 2);
			assert.equal(host.session.preludeLines, PRELUDE_LINES);
			assert.equal(host.session.finished, true);
			assert.equal(host.session.result, host.session.result, "one promise for the whole run");
		} finally {
			await host.close();
		}
	});

	it("uses the facade it is given and counts its lines, whether or not it ends with a line break", async () => {
		for (const preludeSource of [
			'"use strict";\nconst double = (value) => value * 2;\n',
			'"use strict";\nconst double = (value) => value * 2;',
		]) {
			const host = new Host("return double(4);", { preludeSource });
			try {
				assert.equal(ended(await host.session.result), 8);
				assert.equal(host.session.preludeLines, 2);
			} finally {
				await host.close();
			}
		}
	});

	it("starts the script at the first column of the line after the facade", async () => {
		// The first line of the script is empty, so the call that throws is the first thing on its second line.
		const preludeSource = '"use strict";\nfunction boom() {\n\tthrow new Error("here");\n}\n';
		const host = new Host("\nboom();", { preludeSource });
		try {
			const result = await host.session.result;
			assert.equal(result.ok, false);
			if (result.ok) return;
			// Four lines of facade, then the empty line: the call is the sixth line of the file, at column 1.
			assert.equal(host.session.preludeLines, 4);
			assert.deepEqual(scriptFrames(result.error.stack ?? "", host.session.preludeLines), [
				{ name: "<anonymous>", line: 6, column: 1 },
			]);
		} finally {
			await host.close();
		}
	});

	it("maps a frame of a real run to the line of the script, at its column", async () => {
		const js = ["", "function boom() {", '\tthrow new RangeError("bad");', "}", "boom();"].join("\n");
		const host = new Host(js);
		try {
			const result = await host.session.result;
			assert.equal(result.ok, false);
			if (result.ok) return;
			assert.equal(
				result.error.stack,
				`RangeError: bad\n    at boom (codemode.js:${PRELUDE_LINES + 3}:12)\n    at <anonymous> (codemode.js:${PRELUDE_LINES + 5}:1)`,
			);
			assert.equal(
				mapStack(result.error.stack ?? "", PRELUDE_LINES),
				"RangeError: bad\n    at boom (codemode.js:3:12)\n    at <anonymous> (codemode.js:5:1)",
			);
			assert.equal(host.session.preludeLines, PRELUDE_LINES);
		} finally {
			await host.close();
		}
	});

	it("gives the script one global, __wf, and hands each call to the host", async () => {
		const host = new Host('return await __wf({ op: "ping", n: 1 });', {}, (call, h) =>
			h.reply(call.id, { ok: true, value: "pong" }),
		);
		try {
			const result = await host.session.result;
			assert.ok(result.ok);
			assert.equal(result.value, "pong");
			assert.equal(host.calls.length, 1);
			assert.equal(host.calls[0]?.name, "__wf");
			assert.equal(host.calls[0]?.target, "global");
			assert.equal(host.calls[0]?.id, 1);
			assert.deepEqual(host.calls[0]?.args, { op: "ping", n: 1 });
		} finally {
			await host.close();
		}
	});

	it("hands the code of an outcome to the script as a property of the error", async () => {
		const js = [
			"try {",
			'\tawait __wf({ op: "closed" });',
			'\treturn "nothing thrown";',
			"} catch (error) {",
			'\treturn { name: error.name, message: error.message, code: error.code, own: Object.hasOwn(error, "code") };',
			"}",
		].join("\n");
		const host = new Host(js, {}, (call, h) => h.reply(call.id, { ok: false, message: "It is closed.", code: "ChannelClosed" }));
		try {
			const result = await host.session.result;
			assert.deepEqual(ended(result), { name: "Error", message: "It is closed.", code: "ChannelClosed", own: true });
		} finally {
			await host.close();
		}
	});

	it("takes an outcome with properties, as the sandbox does", async () => {
		const js = 'try {\n\tawait __wf({ op: "x" });\n} catch (error) {\n\treturn [error.code, error.structured];\n}';
		const host = new Host(js, {}, (call, h) =>
			h.reply(call.id, { ok: false, message: "no", properties: { code: "Y", structured: 7 } }),
		);
		try {
			assert.deepEqual(ended(await host.session.result), ["Y", 7]);
		} finally {
			await host.close();
		}
	});

	it("applies results in the order of their numbers, whatever order they arrive in, and reads the clock of each", async () => {
		const js = [
			'const a = __wf({ op: "a" }).then((value) => value + Date.now());',
			'const b = __wf({ op: "b" }).then((value) => value + Date.now());',
			"return await Promise.all([a, b]);",
		].join("\n");
		const host = new Host(js, {}, (call, h) => {
			// The call made first is answered second, as result 2.
			if ((call.args as { op: string }).op === "b") h.deliver(1, NOW + 1000, call.id, { ok: true, value: "b" });
			else setTimeout(() => h.deliver(2, NOW + 2000, call.id, { ok: true, value: "a" }), 10);
		});
		try {
			assert.deepEqual(ended(await host.session.result), [`a${NOW + 2000}`, `b${NOW + 1000}`]);
			assert.deepEqual(host.idles, [
				[0, 2],
				[1, 2],
			]);
		} finally {
			await host.close();
		}
	});

	it("refuses an answer to a call that is not waiting, a number used before, and a clock that is not finite", async () => {
		const js = 'const a = __wf({ op: "a" });\nconst b = __wf({ op: "b" });\nreturn (await a) + (await b);';
		const host = new Host(js, {}, () => undefined);
		try {
			await until(() => host.calls.length === 2);
			const [a, b] = host.calls as [CodemodeHostCall, CodemodeHostCall];
			assert.throws(() => host.session.deliver(1, NOW, 99, OK), /not waiting/);
			assert.throws(() => host.session.deliver(1, Number.NaN, a.id, OK), /not a finite number/);
			assert.throws(() => host.session.deliver(0, NOW, a.id, OK), /not a positive integer/);
			host.deliver(1, NOW, a.id, OK);
			assert.throws(() => host.session.deliver(1, NOW, b.id, OK), /used once/);
			host.deliver(2, NOW, b.id, OK);
			assert.deepEqual(ended(await host.session.result), "answeredanswered");
		} finally {
			await host.close();
		}
	});

	it("ignores an answer that comes after the run is over", async () => {
		const host = new Host('void __wf({ op: "forgotten" });\nreturn "done";', {}, () => undefined);
		try {
			const result = await host.session.result;
			assert.deepEqual({ ok: result.ok, value: result.ok ? result.value : undefined }, { ok: true, value: "done" });
			assert.equal(host.session.finished, true);
			assert.doesNotThrow(() => host.session.deliver(1, NOW, 1, OK));
		} finally {
			await host.close();
		}
	});

	it("aborts a run with an outcome the script cannot catch", async () => {
		const js = 'try {\n\tawait __wf({ op: "never" });\n\treturn "answered";\n} catch (error) {\n\treturn "caught";\n}';
		const host = new Host(js, {}, () => undefined);
		try {
			await until(() => host.calls.length === 1);
			assert.equal(host.session.finished, false);
			host.session.abort(new Error("computed without awaiting"));
			const result = await host.session.result;
			assert.deepEqual(result, {
				ok: false,
				error: { kind: "aborted", message: "computed without awaiting" },
				output: [],
				calls: [],
			});
			assert.equal(host.session.finished, true);
		} finally {
			await host.close();
		}
	});

	it("ends the run when its signal aborts", async () => {
		const controller = new AbortController();
		const host = new Host('await __wf({ op: "never" });\nreturn 1;', { signal: controller.signal }, () => undefined);
		try {
			await until(() => host.calls.length === 1);
			controller.abort();
			const result = await host.session.result;
			assert.equal(result.ok, false);
			if (result.ok) return;
			assert.equal(result.error.kind, "aborted");
		} finally {
			await host.close();
		}
	});

	it("ends a run that starts aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const host = new Host('await __wf({ op: "never" });', { signal: controller.signal }, () => undefined);
		try {
			const result = await host.session.result;
			assert.equal(result.ok, false);
			if (result.ok) return;
			assert.equal(result.error.kind, "aborted");
		} finally {
			await host.close();
		}
	});

	it("closes the sandbox: a run still going is aborted, and closing again is harmless", async () => {
		const host = new Host('await __wf({ op: "never" });', {}, () => undefined);
		await until(() => host.calls.length === 1);
		const settled = host.session.result;
		await host.close();
		await host.close();
		const result = await settled;
		assert.equal(result.ok, false);
		if (result.ok) return;
		assert.equal(result.error.kind, "aborted");
	});

	it("tells the host whenever the VM reports something", async () => {
		const quiet = new Host("return 1;");
		try {
			await quiet.session.result;
			// A script that ends before it waits reports that the VM started and nothing else.
			assert.equal(quiet.vmEvents, 1, "the VM started");
			assert.deepEqual(quiet.idles, []);
		} finally {
			await quiet.close();
		}
		const busy = new Host('await __wf({ op: "a" });\nreturn 1;');
		try {
			await busy.session.result;
			// The VM started, made the call, and went idle until its result. A script that ends with a
			// result is reported as done before the idle that follows it, which is then not reported.
			assert.equal(busy.vmEvents, 3);
			assert.deepEqual(busy.idles, [[0, 1]]);
		} finally {
			await busy.close();
		}
	});

	it("keeps a script inside its memory limit", async () => {
		const limit = 16 * 1024 * 1024;
		const caught = new Host(
			'try {\n\tconst parts = [];\n\tfor (;;) parts.push("x".repeat(1 << 20));\n\treturn "allocated";\n} catch (error) {\n\treturn error.name + ": " + error.message;\n}',
			{
				memoryLimitBytes: limit,
			},
		);
		try {
			assert.equal(ended(await caught.session.result), "InternalError: out of memory");
		} finally {
			await caught.close();
		}
		const failed = new Host(
			'const parts = [];\nfor (let at = 0; at < 200; at++) parts.push("x".repeat(1 << 20));\nreturn parts.length;',
			{
				memoryLimitBytes: limit,
			},
		);
		try {
			const result = await failed.session.result;
			assert.equal(result.ok, false);
			if (result.ok) return;
			assert.equal(result.error.kind, "script");
			assert.equal(result.error.name, "InternalError");
			assert.equal(result.error.message, "out of memory");
		} finally {
			await failed.close();
		}
	});

	it("throws when the arguments of the run have no JSON", () => {
		assert.throws(() => new Host("return 1;", { args: { big: 1n } }), TypeError);
		const next = new Host("return args.big;");
		return next.session.result.then((result) => assert.deepEqual(ended(result), undefined));
	});
});
