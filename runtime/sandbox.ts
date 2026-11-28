/**
 * The sandbox a run's script executes in.
 *
 * A script runs in a QuickJS VM of its own, in a worker thread, with no Node and no web APIs. It
 * reaches the host through one global, `__wf`, and the host answers every call itself, numbered in
 * the order the results are to be applied. `startSandbox` puts the facade (`runtime/prelude.ts`)
 * ahead of the compiled script, starts the run, and hands back the session the driver answers
 * through.
 *
 * The text the VM runs is one file, `codemode.js`: the facade, then the script. A stack frame names
 * a line of that file, so `mapStack` moves the frames back by the lines the facade takes and drops
 * the frames inside the facade.
 */

import {
	type CodemodeError,
	type CodemodeHostCall,
	type CodemodeOutcome,
	type CodemodeResult,
	type CodemodeRun,
	CodemodeSandbox,
} from "@earendil-works/pi-codemode";

import type { Outcome } from "./journal.ts";
import { PRELUDE_SOURCE, preludeLinesOf } from "./prelude.ts";

/** The one global the script is given: the facade sends every request through it. */
const HOST_GLOBAL = "__wf";

/** What the sandbox reads the arguments of the run and the run itself under, with `load()`. */
const ARGS_KEY = "__wfArgs";
const RUN_KEY = "__wfRun";

/** What the sandbox says when a script waits on a promise that nothing can settle. */
const STALLED = /waiting on a promise that can never settle/;

/** A frame in a function: `at name (codemode.js:line:column)`. */
const NAMED_FRAME = /^\s*at\s+(.*?)\s*\(codemode\.js:(\d+):(\d+)\)\s*$/;

/** A frame of code outside any function: `at codemode.js:line:column`. */
const BARE_FRAME = /^\s*at\s+codemode\.js:(\d+):(\d+)\s*$/;

/** A position in `codemode.js`, wherever it is written on a line. */
const POSITION = /codemode\.js:(\d+):(\d+)/g;

/**
 * What the host answers a call with: what the sandbox takes, or the outcome of a journal entry. The
 * `code` of an outcome becomes a property of the error the script gets.
 */
export type SandboxOutcome = CodemodeOutcome | Outcome;

/** What `startSandbox` needs. */
export interface SandboxOptions {
	/** The compiled script: the body of an async function. */
	js: string;
	/** The facade to put ahead of the script; the facade of this package when omitted. */
	preludeSource?: string;
	/** The most the VM may allocate; the sandbox has no limit of its own. */
	memoryLimitBytes?: number;
	/** The script made a call. The host answers it through `deliver` of the session, now or later. */
	onCall(call: CodemodeHostCall): void;
	/** The VM processed result `seq` (`0`: before any result) and has nothing to run, having issued `issued` calls. */
	onIdle(seq: number, issued: number): void;
	/** The VM reported something: that it started, made a call, or went idle. */
	onVmEvent(): void;
	/** Ends the run with an abort the script cannot catch. */
	signal?: AbortSignal;
	/** What the script reads as `args`; `{}` when omitted. */
	args?: Readonly<Record<string, unknown>>;
	/** What the script reads as `run`: its id, and the runs a resume or an amend continues. */
	run?: { id: string; resumedFrom?: string; amendedFrom?: string };
	/** Where the VM's clock starts, in ms; now by default. */
	startedAt?: number;
	/** What seeds the VM's randomness; 0 by default, as a script may not draw any. */
	seed?: number;
}

/** A run of one script in its VM: what `startSandbox` returns. */
export interface SandboxSession {
	/**
	 * Answers call `callId` as result number `seq`. Results are numbered `1, 2, ...` without gaps
	 * and the VM applies them in that order. The rejection of an `Outcome` reaches the script as an
	 * `Error` whose own property `code` is the outcome's `code`.
	 */
	deliver(seq: number, now: number, callId: number, outcome: SandboxOutcome): void;
	/** How the run ended; it never rejects. */
	result: Promise<CodemodeResult>;
	/** Whether the run has its outcome; calls can no longer be answered. */
	finished: boolean;
	/** Ends the run with an abort the script cannot catch. The result says `kind: "aborted"`. */
	abort(reason?: Error): void;
	/** Ends the run if it is still going and releases the sandbox. */
	close(): Promise<void>;
	/** How many lines the facade added before the script, for `mapStack`. */
	preludeLines: number;
}

/** A frame of a stack that is in the script, as the sandbox reported it. */
export interface ScriptFrame {
	/** The function the frame is in as QuickJS names it; `"<anonymous>"` for a function without a name. */
	name: string;
	/** The line in `codemode.js`: the first line of the script's JavaScript is `preludeLines + 1`. */
	line: number;
	/** The column in `codemode.js`, which the facade does not move. */
	column: number;
}

/** The `Outcome` of a journal entry as the sandbox takes a failure: the code goes into the properties of the error. */
function toCodemodeOutcome(outcome: SandboxOutcome): CodemodeOutcome {
	if (outcome.ok) return { ok: true, value: outcome.value };
	if ("code" in outcome && outcome.code !== undefined) {
		return { ok: false, message: outcome.message, properties: { code: outcome.code } };
	}
	return outcome;
}

/** Does nothing: closing a sandbox that never started must not turn into a rejection nobody handles. */
function nothing(): void {}

/**
 * Starts `js` behind the facade in a sandbox of its own.
 *
 * The facade ends with a line break and the script follows on the next line, at column 1. A facade
 * that does not end with one gets a line break added, so there is always exactly one between the two.
 *
 * @throws What the sandbox reports when the run cannot start, for example when the script's
 *   arguments have no JSON.
 */
export function startSandbox(options: SandboxOptions): SandboxSession {
	const preludeSource = options.preludeSource ?? PRELUDE_SOURCE;
	const preludeLines = preludeLinesOf(preludeSource);
	const code = preludeSource.endsWith("\n") ? preludeSource + options.js : `${preludeSource}\n${options.js}`;
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: options.memoryLimitBytes });
	const controller = new AbortController();
	// The caller's signal ends the run like `abort` does; the listener leaves with the run.
	const onAbort = (): void => controller.abort(options.signal?.reason);
	const detach = (): void => options.signal?.removeEventListener("abort", onAbort);
	options.signal?.addEventListener("abort", onAbort, { once: true });
	if (options.signal?.aborted) onAbort();

	let run: CodemodeRun;
	try {
		run = sandbox.start(code, {
			startedAt: options.startedAt ?? Date.now(),
			seed: options.seed ?? 0,
			globals: [{ name: HOST_GLOBAL }],
			store: {
				[ARGS_KEY]: { ...options.args },
				[RUN_KEY]: { id: options.run?.id ?? "", resumedFrom: options.run?.resumedFrom, amendedFrom: options.run?.amendedFrom },
			},
			signal: controller.signal,
			onStarted: () => options.onVmEvent(),
			onCall: (call) => {
				options.onVmEvent();
				options.onCall(call);
			},
			onIdle: (seq, issued) => {
				options.onVmEvent();
				options.onIdle(seq, issued);
			},
		});
	} catch (error) {
		detach();
		void sandbox.close().catch(nothing);
		throw error;
	}
	void run.result.then(detach, detach);

	let closing: Promise<void> | undefined;
	return {
		deliver: (seq, now, callId, outcome) => run.deliver(seq, now, callId, toCodemodeOutcome(outcome)),
		result: run.result,
		get finished() {
			return run.finished;
		},
		abort: (reason) => controller.abort(reason),
		close: () => {
			closing ??= sandbox.close().then(detach, detach);
			return closing;
		},
		preludeLines,
	};
}

/**
 * Moves a stack from the file the sandbox runs back to the script, for display. A frame
 * `codemode.js:L:C` becomes `codemode.js:(L - preludeLines):C`, a frame on a line inside the facade
 * is dropped, and every other line is kept as it was.
 *
 * The lines of the result count the script's JavaScript, not its TypeScript. `mapLocation` of the
 * compiler maps a position on from the source map and subtracts `preludeLines` from the line itself,
 * so it takes the lines of the sandbox as they are: give it what `scriptFrames` returns, never a
 * stack that was passed through here.
 */
export function mapStack(stack: string, preludeLines: number): string {
	return stack
		.split("\n")
		.filter((line) => !inFacade(line, preludeLines))
		.map((line) =>
			line.replace(POSITION, (_match, at: string, column: string) => `codemode.js:${Number(at) - preludeLines}:${column}`),
		)
		.join("\n");
}

/** Whether the first position of the line is on a line of the facade. */
function inFacade(line: string, preludeLines: number): boolean {
	const position = /codemode\.js:(\d+):(\d+)/.exec(line);
	return position !== null && Number(position[1]) <= preludeLines;
}

/**
 * The frames of a stack that are in the script, outermost last, as the sandbox reported them: the
 * positions to give `mapLocation` of the compiler. The frames inside the facade are left out.
 */
export function scriptFrames(stack: string, preludeLines: number): ScriptFrame[] {
	const frames: ScriptFrame[] = [];
	for (const line of stack.split("\n")) {
		const named = NAMED_FRAME.exec(line);
		if (named !== null) {
			frames.push({ name: named[1], line: Number(named[2]), column: Number(named[3]) });
			continue;
		}
		const bare = BARE_FRAME.exec(line);
		if (bare !== null) {
			frames.push({ name: "<anonymous>", line: Number(bare[1]), column: Number(bare[2]) });
		}
	}
	return frames.filter((frame) => frame.line > preludeLines);
}

/**
 * Whether a failed run ended because the script waits on a promise that nothing can settle: a
 * receiver on a channel that nothing in flight can send to, or a promise the script made and nothing
 * resolves. The sandbox reports it without a stack, which an error the script throws always has.
 */
export function isStallError(error: CodemodeError): boolean {
	return error.kind === "script" && error.stack === undefined && STALLED.test(error.message);
}
