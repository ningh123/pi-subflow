/**
 * The evaluator of the regular expressions a script hands to `files.grep`, held off the event loop
 * of the host: a hostile pattern can search one line for minutes, and a
 * synchronous test would hold the whole process for all of it — past any watchdog, since a
 * watchdog is itself a timer of that process.
 *
 * The worker compiles each pattern once and answers each request with the indexes of the matching
 * lines. The client arms a deadline for every request on the main thread, where the deadline can
 * always fire; when one runs out, the worker is ended outright with the search it belonged to, and
 * the searches that were still waiting are asked again of a fresh worker, each with its own
 * deadline unchanged. A search that finds no other request waiting leaves the fresh worker to the
 * next search, which starts one lazily. Nothing starts a worker before the first request, so a run
 * that never searches never pays for one.
 */

import { Worker } from "node:worker_threads";

/** The most compiled expressions the worker keeps: a script that alternates patterns cannot grow its memory without end. */
const CACHE_LIMIT = 32;

/** Why the worker could not test the lines it was given. */
export type EvaluationFailure =
	| { readonly reason: "invalid"; readonly stage: "compile" | "search"; readonly message: string }
	| { readonly reason: "timeout"; readonly timeoutMs: number }
	| { readonly reason: "ended" };

/** Testing the lines failed, for a reason the caller is meant to name for the script. */
export class EvaluationError extends Error {
	readonly failure: EvaluationFailure;

	constructor(failure: EvaluationFailure, options?: ErrorOptions) {
		super(`the regular expression could not be tested: ${failure.reason}`, options);
		this.name = "EvaluationError";
		this.failure = failure;
	}
}

interface WorkerRequest {
	readonly id: number;
	readonly pattern: string;
	readonly flags: string;
	readonly lines: string[];
}

interface WorkerResponse {
	readonly id: number;
	readonly matched?: number[];
	readonly failure?: { readonly stage: "compile" | "search"; readonly message: string };
}

/**
 * The program the worker runs. It compiles a pattern at its first sight of it and keeps it, so a
 * search that asks for its lines batch by batch compiles once. Eval workers run as CommonJS, which
 * `require` stands for here.
 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
const expressions = new Map();
parentPort.on("message", (request) => {
	const { id, pattern, flags, lines } = request;
	let expression = expressions.get(pattern);
	let failure;
	const matched = [];
	if (expression === undefined) {
		try {
			expression = new RegExp(pattern, flags);
		} catch (error) {
			failure = { stage: "compile", message: error && error.message ? error.message : String(error) };
		}
	}
	if (failure === undefined) {
		try {
			for (let index = 0; index < lines.length; index += 1) {
				if (expression.test(lines[index])) matched.push(index);
			}
		} catch (error) {
			failure = { stage: "search", message: error && error.message ? error.message : String(error) };
		}
	}
	if (failure !== undefined) {
		parentPort.postMessage({ id, failure });
		return;
	}
	if (!expressions.has(pattern) && expressions.size >= ${CACHE_LIMIT}) {
		expressions.clear();
	}
	expressions.set(pattern, expression);
	parentPort.postMessage({ id, matched });
});
`;

/** One request the worker owes an answer to, with the words it was asked in, so it can be asked again of another worker. */
interface Pending {
	readonly request: WorkerRequest;
	/** The worker the request waits on now; another one takes over when the deadline of a sibling ends this one. */
	worker: Worker;
	/** The generation of that worker: a late answer from the one it was taken off is not this answer. */
	generation: number;
	settle(response: WorkerResponse): void;
	fail(error: EvaluationError): void;
}

/** One worker and the requests it owes, the same the shared worker of this process is. Exported so a test can run one apart from it. */
export class LineWorker {
	private worker: Worker | undefined;
	/** Counts the workers this client has started, so a response carries the generation its request waits on. */
	private generation = 0;
	private readonly pending = new Map<number, Pending>();
	private nextId = 0;

	/** The indexes of the lines the pattern matches, or an `EvaluationError` naming why not. */
	match(pattern: string, lines: string[], timeoutMs: number): Promise<number[]> {
		// The worker starts here and nowhere earlier: a process that never searches never starts one.
		const worker = this.worker ?? this.start();
		this.nextId += 1;
		const id = this.nextId;
		const request: WorkerRequest = { id, pattern, flags: "", lines };
		return new Promise<number[]>((resolve, reject) => {
			const entry: Pending = {
				request,
				worker,
				generation: this.generation,
				settle: (response) => {
					clearTimeout(timer);
					if (response.failure !== undefined) {
						reject(
							new EvaluationError({
								reason: "invalid",
								stage: response.failure.stage,
								message: response.failure.message,
							}),
						);
					} else {
						resolve(response.matched ?? []);
					}
				},
				fail: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			};
			// The deadline lives on the main thread, where it always fires: a worker stuck on the pattern cannot end it.
			const timer = setTimeout(() => {
				const timedOut = this.pending.get(id);
				if (timedOut === undefined) return;
				this.pending.delete(id);
				// The request whose deadline ran out learns of the timeout, and it alone: the rest go on
				// where a fresh worker takes them, each with its own deadline still armed.
				this.replace(timedOut.worker);
				timedOut.fail(new EvaluationError({ reason: "timeout", timeoutMs }));
			}, timeoutMs);
			this.pending.set(id, entry);
			worker.postMessage(request);
			this.quiet(worker);
		});
	}

	/**
	 * Start the worker and leave it unlinked from the event loop: a request in flight holds its
	 * deadline timer instead, so a process whose searches are over can end whatever the state of
	 * the worker.
	 */
	private start(): Worker {
		const worker = new Worker(WORKER_SOURCE, { eval: true });
		worker.unref();
		const generation = ++this.generation;
		worker.on("message", (response: WorkerResponse) => {
			const request = this.pending.get(response.id);
			// A replaced worker can answer after its requests have moved to a new one under the same
			// id. Only the generation the request now waits on may settle it.
			if (request !== undefined && request.generation === generation) {
				this.pending.delete(response.id);
				request.settle(response);
			}
			this.quiet(worker);
		});
		worker.on("error", (error) => {
			this.stop(worker, error);
		});
		worker.on("exit", () => {
			this.stop(worker);
		});
		this.worker = worker;
		return worker;
	}

	/**
	 * End the worker a deadline ran out on, and ask every request it still owes again of a fresh
	 * worker: the same requests, under the same ids, in the order they were made, so the answers
	 * come back to the callers that wait for them. A request that is asked again keeps the deadline
	 * it was given first; nothing here arms it anew. When nothing is owed, no fresh worker starts:
	 * the next search takes one up lazily, as it would after any other end.
	 */
	private replace(worker: Worker): void {
		if (this.worker !== worker) {
			// A newer worker already serves the requests, and this one owed nothing: what is owed is on its way to it already.
			return;
		}
		const owed = [...this.pending];
		this.pending.clear();
		this.worker = undefined;
		void worker.terminate();
		if (owed.length === 0) return;
		const fresh = this.start();
		const generation = this.generation;
		for (const [id, entry] of owed) {
			entry.worker = fresh;
			entry.generation = generation;
			this.pending.set(id, entry);
			fresh.postMessage(entry.request);
			this.quiet(fresh);
		}
	}

	/**
	 * Leave the worker no claim on the event loop again: answering a message or taking one links it
	 * back, and an idle worker must keep nothing here that a process at its end would wait for.
	 */
	private quiet(worker: Worker): void {
		worker.unref();
	}

	/** End a worker that cannot serve its requests, and send every answer it owes back as a failure. */
	private stop(worker: Worker, cause?: unknown): void {
		if (this.worker !== worker) {
			// A newer worker already serves the requests, and this one owed nothing: the answers it had left were given up when it was replaced.
			return;
		}
		this.worker = undefined;
		this.failPending(new EvaluationError({ reason: "ended" }, cause === undefined ? undefined : { cause }));
		void worker.terminate();
	}

	private failPending(error: EvaluationError): void {
		for (const [id, request] of [...this.pending]) {
			this.pending.delete(id);
			request.fail(error);
		}
	}
}

/** The one worker of this process, shared by every workspace and every search. */
const shared = new LineWorker();

/**
 * Test lines of text against one pattern in the worker and resolve with the indexes of the
 * matching lines. Rejects with an `EvaluationError` when the pattern is invalid, when testing the
 * lines ran past `timeoutMs`, or when the worker ended before it could answer.
 */
export function matchLines(pattern: string, lines: string[], timeoutMs: number): Promise<number[]> {
	return shared.match(pattern, lines, timeoutMs);
}
