/**
 * The facade a workflow script runs against, as the text of JavaScript for the sandbox.
 *
 * The compiler turns a script into the body of an async function. The sandbox runs that body behind
 * this facade, which `runtime/sandbox.ts` puts in the same function scope: the script calls `agent`,
 * `phase`, `files`, and the rest as plain functions, and cannot declare any of their names itself.
 *
 * The facade is the only way out of the sandbox. It turns every call into one request to a single
 * host global, `__wf(request)`, which resolves with the value of the outcome and rejects with an
 * `Error` whose own property `code` names a failure the script can catch. A call whose answer the
 * script never sees is sent and its failure dropped. The host numbers, journals, and answers each
 * request (`runtime/driver.ts`).
 *
 * The source is text that QuickJS runs as is: ECMAScript 2020, strict, nothing from Node. It ends
 * with a line break and has a whole number of lines, because a stack frame of the sandbox names the
 * line of the text it runs: the script's JavaScript follows on the next line, at column 1, and
 * `PRELUDE_LINES` is what the runtime subtracts from a line.
 *
 * The last declarations list the facade by name: the body of a hole, which the host answers while
 * the run goes on, is compiled where its hole stands and is given the facade and the bindings around
 * the hole as the parameters of a wrapper, since an evaluated text sees neither by itself.
 */

export const PRELUDE_SOURCE: string = `"use strict"; // The facade of a workflow script. runtime/prelude.ts ships this text ahead of the script.
//
// The script is the rest of the body of the same async function, so it shares this scope: it calls
// what is declared here and cannot declare any of it again. The host is reached through one global,
// __wf(request), which resolves with the value of an outcome and rejects with an Error whose own
// property "code" names a failure the script can catch.

// ---------- The host ----------

// Sends a request and waits for its value. An error the host coded is named after its code, so that
// one the script does not catch reaches the host as "<code>: <message>".
function __call(request) {
	let answer;
	try {
		answer = __wf(request);
	} catch (error) {
		return Promise.reject(error);
	}
	return Promise.resolve(answer).then(undefined, __coded);
}

function __coded(error) {
	if (error instanceof Error && error.name === "Error" && error.code !== undefined) {
		error.name = String(error.code);
	}
	throw error;
}

// Sends a request whose answer the script never sees, and drops a failure: the host numbers and
// journals the request like any other, and nothing the script could do would handle the failure.
function __fire(request) {
	try {
		const answer = __wf(request);
		if (answer !== null && answer !== undefined && typeof answer.then === "function") {
			answer.then(undefined, __ignore);
		}
	} catch (error) {
		// A notification that did not leave the sandbox is lost. The script goes on.
	}
}

function __ignore() {}

// ---------- Phases, messages, findings ----------

// The compiler writes the phase the plan gives a call site into every call the script makes, after
// the arguments the script wrote and before the site: "" before the first marker. A request so
// carries the phase of the place it was made from, whatever another branch marked meanwhile.

function phase(name, site) {
	__fire({ op: "phase", name, site, phase: name });
}

function log(message, phase, site) {
	__fire({ op: "log", message: String(message), site, phase });
}

function report(item, tag, phase, site) {
	// An item that has no JSON never reaches the host. It is refused here, where the script sees
	// it, instead of being dropped on the way.
	let json;
	try {
		json = JSON.stringify(item);
	} catch (error) {
		throw new TypeError("report() needs a JSON value, and this one cannot be written as JSON: " + error.message);
	}
	if (json === undefined) {
		throw new TypeError("report() needs a JSON value: an object, an array, a string, a number, a boolean, or null.");
	}
	__fire({ op: "report", item, tag, site, phase });
}

// ---------- The run ----------

// What the host passed under a name: an object it defined as a global, or a value it put in the
// sandbox store, which load() reads. Neither is there: the fallback.
function __injected(name, fallback) {
	const global = globalThis[name];
	if (global !== null && typeof global === "object") return global;
	if (typeof load === "function") {
		const stored = load(name);
		if (stored !== null && typeof stored === "object") return stored;
	}
	return fallback;
}

// The arguments of the run as the host checked them. The script never writes to them.
const args = Object.freeze(__injected("__wfArgs", {}));

// Which run this is.
const __run = __injected("__wfRun", {});
const run = Object.freeze({
	id: typeof __run.id === "string" ? __run.id : "",
	resumedFrom: typeof __run.resumedFrom === "string" ? __run.resumedFrom : undefined,
	amendedFrom: typeof __run.amendedFrom === "string" ? __run.amendedFrom : undefined,
});

// ---------- Subagents ----------

// A model the script chose, which a persona names in its "model" field.
function model(id) {
	return { __model: id };
}

// What a persona says besides which model to use and whether to work in a worktree.
const __PERSONA_FIELDS = ["system", "mcp", "maxToolCalls", "timeoutMs", "cwd", "outputPath", "context", "label"];

// The id of the model a persona names: an id, or what model() made.
function __modelId(reference) {
	if (typeof reference === "string") return reference;
	if (reference !== null && typeof reference === "object" && typeof reference.__model === "string") {
		return reference.__model;
	}
	return undefined;
}

// A persona as the host reads it: only what the script gave, a string being { system }, and the
// model as its id. No persona: undefined.
function __persona(given) {
	if (given === undefined || given === null) return undefined;
	const source = typeof given === "string" ? { system: given } : given;
	const persona = {};
	for (const field of __PERSONA_FIELDS) {
		if (source[field] !== undefined) persona[field] = source[field];
	}
	const id = __modelId(source.model);
	if (id !== undefined) persona.model = id;
	if (source.worktree === true) persona.worktree = true;
	return Object.keys(persona).length > 0 ? persona : undefined;
}

// How many subagents without a name were created at each call site.
const __unnamed = new Map();

function __unnamedCount(site) {
	const count = (__unnamed.get(site) ?? 0) + 1;
	__unnamed.set(site, count);
	return count;
}

function agent(name, persona, site) {
	const settings = __persona(persona);
	const identity = name ? { name } : { anon: { site, count: __unnamedCount(site) } };
	// The asks waiting for the subagent, first in first out, and whether one is going on.
	const waiting = [];
	let busy = false;
	let ordinal = 0;
	// Where the subagent's own worktree is, once an answer of the host says it has one.
	let worktree;

	// The host answers an ask with { value, worktree? }. The script gets the
	// value, and the record of the worktree, when the answer carries one, is what the agent reports
	// from then on. An answer that is not an object is taken to be the value itself.
	function unwrap(answer) {
		if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return answer;
		if (answer.worktree !== undefined && answer.worktree !== null) worktree = answer.worktree;
		return answer.value;
	}

	function send(request) {
		const answer = __call(request).then(unwrap);
		answer.then(next, next);
		return answer;
	}

	// The ask settled or threw: the next one starts, or the subagent is free.
	function next() {
		const ask = waiting.shift();
		if (ask === undefined) busy = false;
		else send(ask.request).then(ask.resolve, ask.reject);
	}

	function ask(instructions, schemaRef, phase, askSite) {
		const request = {
			op: "ask",
			agent: identity,
			ordinal,
			instructions,
			schemaRef: schemaRef ?? "",
			site: askSite,
			phase,
		};
		if (settings !== undefined) {
			request.persona = settings;
			if (settings.model !== undefined) request.model = settings.model;
			if (settings.worktree === true) request.worktree = true;
			if (settings.cwd !== undefined) request.cwd = settings.cwd;
			if (settings.timeoutMs !== undefined) request.timeoutMs = settings.timeoutMs;
			if (settings.outputPath !== undefined) request.outputPath = settings.outputPath;
		}
		ordinal++;
		if (busy) return new Promise((resolve, reject) => waiting.push({ request, resolve, reject }));
		busy = true;
		return send(request);
	}

	function steer(message, mode, phase) {
		return __call({ op: "steer", agent: identity, message, mode: mode ?? "steer", phase });
	}

	return Object.freeze({
		// Read-only to the script, and live: it changes when an answer brings the record.
		get worktree() {
			return worktree;
		},
		ask,
		steer,
	});
}

// ---------- Artifacts ----------

function __object(value) {
	return value === undefined || value === null ? {} : value;
}

function __declare(kind, id, spec, phase, site) {
	__fire({ op: "declare", kind, id, spec, site, phase });
}

const artifact = Object.freeze({
	file(id, path, opts, phase, site) {
		return __call({ op: "artifact", kind: "file", id, path, opts: __object(opts), site, phase });
	},
	markdown(id, content, opts, phase, site) {
		return __call({ op: "artifact", kind: "markdown", id, content, opts: __object(opts), site, phase });
	},
	chart: (id, spec, phase, site) => __declare("chart", id, spec, phase, site),
	table: (id, spec, phase, site) => __declare("table", id, spec, phase, site),
	metrics: (id, spec, phase, site) => __declare("metrics", id, spec, phase, site),
	board: (id, spec, phase, site) => __declare("board", id, spec, phase, site),
});

// ---------- The workspace ----------

// The arguments of a read as the host takes them. The compiler writes the phase of the call and then
// the call site last, and "undefined" for each optional argument the script left out, which are
// dropped again here.
function __arguments(args) {
	const site = args.pop();
	const phase = args.pop();
	while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
	return { args, site, phase };
}

function __read(op, args) {
	const call = __arguments(args);
	return __call({ op, args: call.args, site: call.site, phase: call.phase });
}

function __git(fn, args) {
	const call = __arguments(args);
	return __call({ op: "git", fn, args: call.args, site: call.site, phase: call.phase });
}

const files = Object.freeze({
	glob: (...args) => __read("glob", args),
	read: (...args) => __read("read", args),
	grep: (...args) => __read("grep", args),
});

const git = Object.freeze({
	changedFiles: (...args) => __git("changedFiles", args),
	diff: (...args) => __git("diff", args),
	status: (...args) => __git("status", args),
	log: (...args) => __git("log", args),
});

const world = Object.freeze({
	run(cmd, args, opts, phase, site) {
		return __call({
			op: "run",
			cmd,
			args: Array.isArray(args) ? args : [],
			opts: __object(opts),
			site,
			phase,
		});
	},
});

// ---------- What goes on at the same time ----------

// A block that starts now and is awaited later.
//
// A rejection that nothing handles is not dropped: the moment it is seen with no handler attached it is
// reported to the host, which ends the run with the name and the message of the error. Without the report
// a block that fails unseen ends the run as a deadlock of the channel it was to feed, or as a success
// with what it was to make missing.
//
// The report is not held back for the rest of the microtask queue, which a script has no way to see:
// the host alone is told when the queue has drained, and that the script is done comes to it in the
// same breath, so a report held back by more than a turn arrives after the run is over. The one turn
// is given when the script is in the act of attaching a handler: awaiting this promise reads "then"
// off it first and calls it a turn later. What the script attached before the rejection was seen is
// honoured, and so is the loop over a channel that a finally closed just before the block rejected,
// whose last step awaits the block: it wakes before the rejection is seen. A handler attached after
// all that is too late, which makes the rule for a script to handle a block when it is made or right
// where its result is consumed, not further on.
//
// The script gets the promise behind a Proxy that notes both: that "then" was read off it, and that a
// handler was attached, which await, then, catch, and finally all do through "then". The rejection is
// watched on the promise itself, which the proxy does not see.
function future(body) {
	let promise;
	try {
		promise = Promise.resolve(body());
	} catch (error) {
		promise = Promise.reject(error);
	}
	const watched = { taken: false, handled: false };
	Promise.prototype.then.call(promise, undefined, (error) => {
		(function report(waited) {
			if (watched.handled) return;
			if (watched.taken && !waited) {
				// A handler is being attached: the turn it takes is given, and no more.
				Promise.resolve().then(() => report(true));
				return;
			}
			// The host ends the run on the report; the answer is nothing to the script.
			__call({ op: "unhandled", ...__rejection(error) }).then(undefined, __ignore);
		})(false);
	});
	return new Proxy(promise, {
		get(target, name) {
			if (name !== "then" && name !== "catch" && name !== "finally") return target[name];
			watched.taken = true;
			return function () {
				watched.handled = true;
				return target[name].apply(target, arguments);
			};
		},
	});
}

// What a rejected future reports of what it threw: the name, the message, and the stack of an error,
// and of anything else its text under the name of an error.
function __rejection(error) {
	const isObject = error !== null && typeof error === "object";
	const name = isObject && typeof error.name === "string" ? error.name : "Error";
	const message = isObject && typeof error.message === "string" ? error.message : String(error);
	return isObject && typeof error.stack === "string" ? { name, message, stack: error.stack } : { name, message };
}

let __channels = 0;

// The error of a send after the close, which the script can catch.
function __channelClosed(name) {
	const error = new Error("The channel" + (name === undefined ? "" : " " + name) + " is closed: nothing can be sent after close().");
	error.code = "ChannelClosed";
	error.name = "ChannelClosed";
	return error;
}

// A stream between two parts of the script. Items never wait for room and keep their order, and each
// goes to exactly one receiver. Every event is mirrored to the host, which names the channel when a
// receiver waits for a send that nothing in flight can make. A receiver that waits and then goes
// away without a value is mirrored as "leave", the opposite of its "wait": without it the host would
// still count it and read a later stall as a deadlock of the channel.
//
// Every event carries the phase of the call that made it, which the compiler writes into the call:
// the channel() call, a send, a close, or the loop that receives. A receiver made with no phase of
// its own, as a helper of the script makes one for a channel it was handed, keeps the phase of the
// channel() call.
function channel(name, phase, site) {
	const channelId = ++__channels;
	const items = [];
	const parked = [];
	let closed = false;

	const mirror = (event, where) => __fire({ op: "chan", channelId, name, event, site, phase: where });
	const phaseOf = (where) => (typeof where === "string" ? where : phase);

	mirror("create", phase);

	return Object.freeze({
		send(item, where) {
			if (closed) throw __channelClosed(name);
			const from = phaseOf(where);
			mirror("send", from);
			const receiver = parked.shift();
			if (receiver === undefined) items.push(item);
			else {
				mirror("receive", from);
				receiver.resolve({ value: item, done: false });
			}
		},
		close(where) {
			if (closed) return;
			closed = true;
			mirror("close", phaseOf(where));
			for (const receiver of parked.splice(0)) receiver.resolve({ value: undefined, done: true });
		},
		[Symbol.asyncIterator](where) {
			const inPhase = phaseOf(where);
			const iterator = {
				next() {
					if (items.length > 0) {
						mirror("receive", inPhase);
						return Promise.resolve({ value: items.shift(), done: false });
					}
					if (closed) return Promise.resolve({ value: undefined, done: true });
					return new Promise((resolve) => {
						parked.push({ iterator, resolve });
						mirror("wait", inPhase);
					});
				},
				return(value) {
					// A loop that stops early takes its receiver out of the queue, so that no item is handed to it.
					iterator.leave();
					return Promise.resolve({ value, done: true });
				},
				leave() {
					const at = parked.findIndex((receiver) => receiver.iterator === iterator);
					// A receiver that never waited, or already got its value, is not one the host counts.
					if (at === -1) return;
					const [receiver] = parked.splice(at, 1);
					mirror("leave", inPhase);
					// The wait the receiver is still in ends without a value, so that nothing stays parked.
					receiver.resolve({ value: undefined, done: true });
				},
				// A for await loop asks what it was handed for its iterator, and the compiler hands it this receiver.
				[Symbol.asyncIterator]() {
					return iterator;
				},
			};
			return iterator;
		},
	});
}

// ---------- Holes ----------

// The fill of a site as the host last answered it: its text, the bindings it saw, what runs it.
const __fills = new Map();

// A binding of a snapshot becomes a parameter of its fill, so its name has to be a name.
const __NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function hole(name, prompt, body, snapshot, phase, site) {
	// The compiler sends (name, prompt, undefined, snapshot, phase, site) for a hole without a body
	// and (name, prompt, body, undefined, phase, site) for a filled one, whose body runs where it stands.
	if (typeof prompt === "function" && body === undefined) return prompt();
	if (typeof body === "function") return body();
	const bindings = Object.keys(snapshot ?? {});
	return __call({ op: "hole", site, name, prompt, snapshotKeys: bindings, phase }).then((answer) =>
		__fill(site, bindings, answer)(snapshot),
	);
}

// The function that runs the fill the host answered for a site. Every reach of the site asks the
// host, which journals it, and the same fill is compiled once, however many reaches there are.
function __fill(site, bindings, answer) {
	const source = answer !== null && typeof answer === "object" && typeof answer.body === "string" ? answer.body : undefined;
	if (source === undefined) {
		throw new TypeError("The host answered the hole at " + site + " without the JavaScript of a body.");
	}
	const names = bindings.filter((binding) => __NAME.test(binding) && !__taken.has(binding));
	const signature = JSON.stringify([source, names]);
	let fill = __fills.get(site);
	if (fill === undefined || fill.signature !== signature) {
		fill = { signature, run: __compileFill(source, names) };
		__fills.set(site, fill);
	}
	return fill.run;
}

// A fill is compiled where its hole stands: it reads the bindings around the hole by name and calls
// the facade directly, neither of which an indirectly evaluated text can see. So the wrapper that
// evaluates the body takes the facade and the bindings as parameters, calls the body, and hands it
// the snapshot as its argument. The body starts on the second line of the evaluated text, so a
// frame "<input>:L:C" is line L - 1 of the body.
function __compileFill(source, names) {
	const parameters = ["__snapshot", ...__facadeNames, ...names];
	const wrapper = '(function (' + parameters.join(", ") + ') { "use strict"; return (\\n' + source + "\\n)(__snapshot); })";
	const run = (0, eval)("(" + wrapper + ")");
	return (snapshot) => {
		const values = names.map((binding) => (snapshot ?? {})[binding]);
		return run(snapshot, ...__facadeValues, ...values);
	};
}

// ---------- What a fill sees ----------

// The facade by name, for the wrapper of a fill, and the names a binding of a snapshot cannot have.
const __facade = { agent, model, args, run, phase, log, report, artifact, files, git, world, channel, future, hole };
const __facadeNames = Object.freeze(Object.keys(__facade));
const __facadeValues = Object.freeze(__facadeNames.map((name) => __facade[name]));
const __taken = new Set(["__snapshot", "arguments", "eval", ...__facadeNames]);
`;

/**
 * How many lines a facade adds before the script. The script follows the facade after exactly one
 * line break, so line `L` of the text the sandbox runs is line `L - PRELUDE_LINES` of the script's
 * JavaScript, the script starts at line `PRELUDE_LINES + 1` and at column 1, and a frame on a line
 * up to `PRELUDE_LINES` is inside the facade. A facade that ends with its own line break takes one
 * line fewer than one that does not.
 */
export function preludeLinesOf(preludeSource: string): number {
	const lines = preludeSource.split("\n").length;
	return preludeSource.endsWith("\n") ? lines - 1 : lines;
}

/** `preludeLinesOf` for the facade of this package: what a run subtracts from a line of the sandbox. */
export const PRELUDE_LINES: number = preludeLinesOf(PRELUDE_SOURCE);
