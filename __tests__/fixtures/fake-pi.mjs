/**
 * A stand-in for the `pi` binary, for the tests of the subagent runner.
 *
 * It speaks the RPC protocol of pi on stdin and stdout: one JSON record per line, commands in,
 * responses and session events out. It starts no model. Instead the prompt it is given carries
 * markers in square brackets, `[fake:<kind>:<text>]`, and the fake answers `get_state`, accepts
 * the prompt, and emits canned records for each marker in turn, in the order they are written.
 *
 * Markers:
 *   [fake:text:<reply>]            an assistant message that is text and makes no tool call
 *   [fake:stream:<text>]           the same, streamed in deltas of ten characters
 *   [fake:thinking:<thought>:<reply>]  a turn that thinks first, then answers
 *   [fake:tool:<name>:<json>]      an assistant message with one tool call, which then runs
 *   [fake:result:<json>]           a call of workflow_result with those arguments, which writes the answer to result.json the way the child extension does, then an abort
 *   [fake:result-hang:<json>]      the call and the write of [fake:result:...], but no settle: the answer is in while the run hangs, until something ends it
 *   [fake:question:<text>]         a blocking workflow_ask: a question file, then a wait for the answer
 *   [fake:note:<text>]             a workflow_ask with blocking false, which writes a note file
 *   [fake:usage:<json>]            the usage every later assistant message reports
 *   [fake:aborted]                 a run that something else aborted: a cut-off message, then an abort
 *   [fake:error:<message>]         an assistant message that ends with stopReason "error"
 *   [fake:exit:<code>]             the process exits at once, before anything settles
 *   [fake:signal:<name>]           the process is killed by that signal, before anything settles
 *   [fake:hang[:ignore-abort][:ignore-signals]]
 *                                  one message, then nothing: it settles only on `abort`, if at all
 *   [fake:steer]                   the final reply repeats every steering message and every answer it was given
 *   [fake:wait:<ms>]               a pause before the next marker
 *   [fake:reject:<message>]        the prompt command fails before a run starts
 *   [fake:handled]                 the prompt is "handled": no run starts
 *   [fake:noise:<text>]            a line on stdout that is not JSON
 *   [fake:crlf:<json>]             a record that ends with a carriage return and a line feed
 *   [fake:split:<json>]            a record written in two pieces, with no line feed between them
 *   [fake:stderr:<text>]           a line on stderr
 *   [fake:malformed:<json>]        a record that is JSON, but not of the shape the protocol asks for
 *   [fake:hold[:<ms>]]             a grandchild that holds the pipes of the fake open for a while; the fake goes on
 *   [fake:leak[:<ms>]]             a grandchild that holds the pipes open, while the fake exits at once, before its run settles
 *
 * It writes into the directory of the configuration file named by `PI_SUBFLOW_CHILD_CONFIG`: the
 * arguments it was started with in `argv.json` and every command it received in `commands.jsonl`.
 * Three variables change how it fails or lingers, the way a broken or busy installation would:
 * `FAKE_PI_STARTUP_EXIT` makes it exit before it reads a command, `FAKE_PI_STATE_ERROR` makes
 * `get_state` fail, and `FAKE_PI_STDIN_END_DELAY` makes it stay alive for that many milliseconds
 * past the end of its stdin, writing `stdin-end.json` into its directory when the end came.
 *
 * This file is a program, not a module: importing it would run it.
 */

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** The marker every instruction to the fake starts with. */
const MARKER = "[fake:";

/** How many characters one delta of `[fake:stream:...]` carries. */
const STREAM_DELTA_CHARS = 10;

/** How often the fake looks for the answer to a question it asked. */
const ANSWER_POLL_MS = 10;

/** How long the fake waits for the answer to a question before it gives up. */
const ANSWER_TIMEOUT_MS = 10_000;

/** What one assistant message reports, unless a marker replaced it. */
const DEFAULT_USAGE = {
	input: 120,
	output: 30,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 150,
	cost: { input: 0.0012, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.0042 },
};

const argv = process.argv.slice(2);
const configPath = process.env.PI_SUBFLOW_CHILD_CONFIG;
const askDir = dirname(configPath ?? process.argv[1]);

writeFileSync(join(askDir, "argv.json"), `${JSON.stringify(argv, null, "\t")}\n`);

if (process.env.FAKE_PI_STARTUP_EXIT !== undefined) {
	process.stderr.write("fake pi: exiting at startup, as FAKE_PI_STARTUP_EXIT asks.\n");
	process.exit(Number(process.env.FAKE_PI_STARTUP_EXIT));
}

const sessionId = optionOf("--session-id") ?? "no-session";
let sessionFile;
const sessionDir = optionOf("--session-dir");
if (sessionDir !== undefined) {
	mkdirSync(sessionDir, { recursive: true });
	sessionFile = join(sessionDir, `${Date.now()}_${sessionId}.jsonl`);
	const header = { type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() };
	writeFileSync(sessionFile, `${JSON.stringify(header)}\n`);
}

/** The configuration of the ask, for the directories a question or a note is written to. */
const config = configPath === undefined ? {} : (readJson(configPath) ?? {});

/** What a run reports, until a marker replaces it. */
let usage = DEFAULT_USAGE;

/** Counts the tool calls, so each has an id of its own. */
let callCount = 0;

/** The steering and follow-up messages the fake was sent. */
const steering = [];

/** The answers the fake read to the questions it asked. */
const answers = [];

/** Whether the final reply repeats the steering messages. */
let echoSteering = false;

/** Whether a run is going and has not settled. */
let running = false;

/** The hang in progress, when a marker said to ignore the abort command or the signals. */
let hanging;

/**
 * Exits once everything written to stdout has left the process: a pipe takes its time on some
 * systems, and an exit drops what is still waiting.
 */
function exitWhenWritten(code) {
	process.stdout.write("", () => {
		process.exit(code);
	});
}

/** Writes one record of the protocol. */
function emit(record) {
	process.stdout.write(`${JSON.stringify(record)}\n`);
}

/** Answers a command. */
function respond(id, command, data) {
	emit({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) });
}

/** Answers a command with a failure. */
function refuse(id, command, error) {
	emit({ id, type: "response", command, success: false, error });
}

function optionOf(name) {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

/** Writes JSON the way the child extension does, through a temporary file. */
function writeJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value, null, "\t")}\n`);
	renameSync(temporary, path);
}

/** Whether a value is a JSON object, which is all the shape check of the schema asks. */
function isJsonObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The answer out of the arguments `workflow_result` was called with: behind `value` when the
 * schema of the ask made the tool wrap it, and the arguments themselves when the schema is an
 * object. What the child extension writes to `result.json`, no reader unwraps again.
 */
function submittedAnswer(args) {
	const schema = isJsonObject(config.result) && config.result.kind === "json" ? config.result.schema : undefined;
	if (isJsonObject(schema) && schema.type === "object") {
		return args;
	}
	return isJsonObject(args) && "value" in args ? args.value : undefined;
}

/** An id in the shape the child extension gives a question or a note. */
function newQuestionId() {
	return `q-${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
}

/** Reads the markers of a prompt, each with its kind and its text after the first two colons. */
function markersOf(message) {
	const markers = [];
	let from = 0;
	while (true) {
		const start = message.indexOf(MARKER, from);
		if (start === -1) {
			return markers;
		}
		// A marker ends at the bracket that closes the one it opened, not at a bracket inside its JSON.
		let depth = 1;
		let quoted = false;
		let index = start + MARKER.length;
		for (; index < message.length && depth > 0; index += 1) {
			const character = message[index];
			if (quoted) {
				if (character === "\\") {
					index += 1;
				} else if (character === '"') {
					quoted = false;
				}
			} else if (character === '"') {
				quoted = true;
			} else if (character === "[") {
				depth += 1;
			} else if (character === "]") {
				depth -= 1;
			}
		}
		if (depth !== 0) {
			process.stderr.write(`fake pi: the marker at ${start} is never closed.\n`);
			exitWhenWritten(70);
			return markers;
		}
		const [kind, ...rest] = message.slice(start + MARKER.length, index - 1).split(":");
		markers.push({ kind, text: rest.join(":") });
		from = index;
	}
}

/** Ends the run the way pi does: one low-level run closes, then the session settles. */
function settle(aborted) {
	running = false;
	emit({ type: "agent_end", messages: [], willRetry: false });
	emit({ type: "agent_settled", aborted });
}

/** One command, read from a line of stdin. */
function handle(command) {
	appendFileSync(join(askDir, "commands.jsonl"), `${JSON.stringify(command)}\n`);
	const { id, type } = command ?? {};
	switch (type) {
		case "get_state": {
			if (process.env.FAKE_PI_STATE_ERROR !== undefined) {
				refuse(id, type, process.env.FAKE_PI_STATE_ERROR);
				return;
			}
			respond(id, type, {
				model: { id: "fake-model", name: "Fake model", api: "fake", provider: "fake", baseUrl: "http://invalid" },
				thinkingLevel: "medium",
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "one-at-a-time",
				...(sessionFile === undefined ? {} : { sessionFile }),
				sessionId,
				autoCompactionEnabled: true,
				messageCount: 0,
				pendingMessageCount: 0,
			});
			return;
		}
		case "prompt": {
			const markers = markersOf(command.message ?? "");
			const rejected = markers.find((marker) => marker.kind === "reject");
			if (rejected !== undefined) {
				refuse(id, type, rejected.text);
				return;
			}
			if (markers.some((marker) => marker.kind === "handled")) {
				respond(id, type, { disposition: "handled" });
				return;
			}
			respond(id, type, { disposition: "started" });
			emit({ type: "agent_start" });
			running = true;
			run(markers).catch((error) => {
				process.stderr.write(`fake pi: ${error instanceof Error ? error.stack : String(error)}\n`);
				exitWhenWritten(70);
			});
			return;
		}
		case "steer":
		case "follow_up": {
			steering.push(command.message);
			respond(id, type, { disposition: "queued" });
			return;
		}
		case "abort": {
			if (hanging?.ignoreAbort) {
				return;
			}
			respond(id, type);
			// An abort ends whatever is going, the way it does in pi; a hang then also ends the process.
			if (running) {
				settle(true);
			}
			if (hanging !== undefined) {
				exitWhenWritten(0);
			}
			return;
		}
		default: {
			respond(id, type);
		}
	}
}

/** An assistant message as pi reports it in `message_end`. */
function assistantMessage(content, extra = {}) {
	return {
		role: "assistant",
		content,
		api: "fake",
		provider: "fake",
		model: "fake-model",
		usage: { ...usage, cost: { ...usage.cost } },
		stopReason: "stop",
		timestamp: Date.now(),
		...extra,
	};
}

/** Emits what leads up to a finished assistant message: the turn opens, the message starts, and its content arrives. */
function beginTurn(message, events) {
	emit({ type: "turn_start" });
	emit({ type: "message_start", message: { ...message, content: [], stopReason: "pending" } });
	for (const assistantMessageEvent of events) {
		emit({ type: "message_update", usage: message.usage, assistantMessageEvent });
	}
}

/** Emits the end of a turn: the finished message, which is the authoritative one, and the turn. */
function endTurn(message) {
	emit({ type: "message_end", message });
	emit({ type: "turn_end", message, toolResults: [] });
}

/** Emits one turn whose assistant message thinks first, then answers. */
function thinkingTurn(thought, text) {
	const message = assistantMessage([{ type: "thinking", thinking: thought }, { type: "text", text }]);
	const cut = Math.floor(thought.length / 2);
	beginTurn(message, [
		{ type: "thinking_start", contentIndex: 0 },
		{ type: "thinking_delta", contentIndex: 0, delta: thought.slice(0, cut) },
		{ type: "thinking_delta", contentIndex: 0, delta: thought.slice(cut) },
		{ type: "thinking_end", contentIndex: 0, content: thought },
		{ type: "text_start", contentIndex: 1 },
		{ type: "text_delta", contentIndex: 1, delta: text },
		{ type: "text_end", contentIndex: 1, content: text },
	]);
	endTurn(message);
}

/** Emits one turn whose assistant message is text and makes no tool call. */
function textTurn(text) {
	const message = assistantMessage([{ type: "text", text }]);
	// Two deltas, so a runner that reads the deltas and one that reads only message_end both have something to read.
	const cut = Math.floor(text.length / 2);
	beginTurn(message, [
		{ type: "text_start", contentIndex: 0 },
		{ type: "text_delta", contentIndex: 0, delta: text.slice(0, cut) },
		...(cut < text.length ? [{ type: "text_delta", contentIndex: 0, delta: text.slice(cut) }] : []),
		{ type: "text_end", contentIndex: 0, content: text },
	]);
	endTurn(message);
}

/**
 * Emits one turn whose assistant message is text, streamed in deltas of `STREAM_DELTA_CHARS`: the
 * runner sees many small updates, as it does from a provider that streams a long answer.
 */
function streamTurn(text) {
	const message = assistantMessage([{ type: "text", text }]);
	const events = [{ type: "text_start", contentIndex: 0 }];
	for (let at = 0; at < text.length; at += STREAM_DELTA_CHARS) {
		events.push({ type: "text_delta", contentIndex: 0, delta: text.slice(at, at + STREAM_DELTA_CHARS) });
	}
	events.push({ type: "text_end", contentIndex: 0, content: text });
	beginTurn(message, events);
	endTurn(message);
}

/** Emits one turn whose assistant message failed with a provider error. */
function errorTurn(errorMessage) {
	const message = assistantMessage([], { stopReason: "error", errorMessage });
	beginTurn(message, []);
	endTurn(message);
}

/** Emits one turn whose assistant message holds one tool call, and runs what the call does. */
async function toolTurn(name, args, runTool) {
	callCount += 1;
	const toolCallId = `call-${callCount}`;
	const toolCall = { type: "toolCall", id: toolCallId, name, arguments: args };
	const message = assistantMessage([toolCall], { stopReason: "toolUse" });
	beginTurn(message, [
		{ type: "toolcall_start", contentIndex: 0, id: toolCallId, toolName: name },
		{ type: "toolcall_end", contentIndex: 0, toolCall },
	]);
	emit({ type: "message_end", message });
	emit({ type: "tool_execution_start", toolCallId, toolName: name, args });
	const result = await runTool();
	emit({ type: "tool_execution_end", toolCallId, toolName: name, result, isError: result.isError === true, durationMs: 1 });
	emit({ type: "turn_end", message, toolResults: [] });
}

/** The text of a result the model reads. */
function textResult(text) {
	return { content: [{ type: "text", text }], details: {} };
}

/** A blocking question: the file the parent polls for, then a wait for the file it answers with. */
async function askQuestion(question) {
	const id = newQuestionId();
	writeJson(join(config.questionsDir ?? askDir, `${id}.json`), {
		id,
		askId: config.askId,
		agent: config.agentKey,
		question,
		evidence: "",
		askedAt: Date.now(),
	});
	const answerPath = join(config.answersDir ?? askDir, `${id}.json`);
	const deadline = Date.now() + ANSWER_TIMEOUT_MS;
	while (!existsSync(answerPath)) {
		if (Date.now() > deadline) {
			return { ...textResult(`fake pi: no answer came to ${id} within ${ANSWER_TIMEOUT_MS} ms.`), isError: true };
		}
		await delay(ANSWER_POLL_MS);
	}
	const answer = readJson(answerPath)?.answer ?? "";
	answers.push(answer);
	return textResult(answer);
}

/** Spawns a grandchild that keeps the pipes of the fake open for a while after the fake itself is gone. */
function holdPipes(hold) {
	return spawn(process.execPath, ["-e", `setTimeout(() => process.exit(0), ${JSON.stringify(hold)})`], {
		stdio: ["ignore", "inherit", "inherit"],
	});
}

/** Writes a note the way the child extension does. */
function leaveNote(note) {
	const id = newQuestionId();
	writeJson(join(config.notesDir ?? askDir, `${id}.json`), {
		id,
		askId: config.askId,
		agent: config.agentKey,
		question: note,
		evidence: "",
		askedAt: Date.now(),
	});
	return textResult("The note was left for the main agent.");
}

/** Runs the markers of a prompt in order. Nothing runs after an abort ended the run. */
async function run(markers) {
	for (const marker of markers) {
		if (!running) {
			return;
		}
		const options = marker.text.split(":");
		switch (marker.kind) {
			case "thinking": {
				const colon = marker.text.indexOf(":");
				thinkingTurn(marker.text.slice(0, colon), marker.text.slice(colon + 1));
				break;
			}
			case "text": {
				const lines = echoSteering
					? [...steering.map((sent) => `Steered: ${sent}`), ...answers.map((given) => `Answered: ${given}`)]
					: [];
				textTurn([marker.text, ...lines].join("\n"));
				break;
			}
			case "stream": {
				streamTurn(marker.text);
				break;
			}
			case "tool": {
				const colon = marker.text.indexOf(":");
				const name = marker.text.slice(0, colon);
				await toolTurn(name, JSON.parse(marker.text.slice(colon + 1)), async () => textResult(`ran ${name}`));
				break;
			}
			case "result": {
				const submitted = JSON.parse(marker.text);
				await toolTurn("workflow_result", submitted, async () => {
					// What the child extension writes: the answer taken out from behind `value` when the
					// schema of the ask made the tool wrap it, so the file holds the answer itself, as
					// `unwrapResult` of invocation.ts reads and `readSubmitted` of runner.ts expects.
					writeJson(join(askDir, "result.json"), submittedAnswer(submitted));
					return textResult("The result was submitted and the task is complete.");
				});
				// The child extension aborts the run once the result is in, which pi reports as an abort.
				settle(true);
				return;
			}
			case "result-hang": {
				const submitted = JSON.parse(marker.text);
				await toolTurn("workflow_result", submitted, async () => {
					// The same write the child extension does once the answer is submitted.
					writeJson(join(askDir, "result.json"), submittedAnswer(submitted));
					return textResult("The result was submitted and the task is complete.");
				});
				// The answer is in, but the run never settles by itself: only a command from the parent
				// ends it, the way a time limit does.
				hanging = {};
				return;
			}
			case "question": {
				await toolTurn("workflow_ask", { question: marker.text, blocking: true }, () => askQuestion(marker.text));
				break;
			}
			case "note": {
				await toolTurn("workflow_ask", { question: marker.text, blocking: false }, async () => leaveNote(marker.text));
				break;
			}
			case "usage": {
				usage = { ...DEFAULT_USAGE, ...JSON.parse(marker.text) };
				break;
			}
			case "aborted": {
				// A run that something else aborted: its message is cut off, and the session settles as aborted.
				const cutOff = assistantMessage([{ type: "text", text: "I was in the middle of" }], { stopReason: "aborted" });
				beginTurn(cutOff, [{ type: "text_delta", contentIndex: 0, delta: "I was in the middle of" }]);
				endTurn(cutOff);
				settle(true);
				return;
			}
			case "error": {
				errorTurn(marker.text);
				settle(false);
				return;
			}
			case "exit": {
				process.exit(Number(marker.text));
				break;
			}
			case "signal": {
				// Killed by a signal, the way a child that ran out of memory is.
				process.kill(process.pid, marker.text === "" ? "SIGKILL" : marker.text);
				break;
			}
			case "hang": {
				hanging = { ignoreAbort: options.includes("ignore-abort"), ignoreSignals: options.includes("ignore-signals") };
				if (hanging.ignoreSignals) {
					// The signal is noted and ignored, so a test can tell the runner had to go past it to end the child.
					process.on("SIGTERM", () => {
						appendFileSync(join(askDir, "signals.jsonl"), `${JSON.stringify({ signal: "SIGTERM", at: Date.now() })}\n`);
					});
				}
				textTurn("working");
				return;
			}
			case "steer": {
				echoSteering = true;
				break;
			}
			case "wait": {
				await delay(Number(marker.text));
				break;
			}
			case "noise": {
				process.stdout.write(`${marker.text}\n`);
				break;
			}
			case "crlf": {
				process.stdout.write(`${marker.text}\r\n`);
				break;
			}
			case "split": {
				const cut = Math.floor(marker.text.length / 2);
				process.stdout.write(marker.text.slice(0, cut));
				await delay(10);
				process.stdout.write(`${marker.text.slice(cut)}\n`);
				break;
			}
			case "stderr": {
				process.stderr.write(`${marker.text}\n`);
				break;
			}
			case "malformed": {
				// A record that is JSON, but not of the shape the protocol asks for.
				process.stdout.write(`${marker.text}\n`);
				break;
			}
			case "hold": {
				holdPipes(Number(marker.text) || 2_000);
				break;
			}
			case "leak": {
				// The fake itself is gone the moment the grandchild is up, before its run settled.
				holdPipes(Number(marker.text) || 2_000).on("spawn", () => process.exit(0));
				return;
			}
			default: {
				process.stderr.write(`fake pi: [fake:${marker.kind}:…] is not a marker it knows.\n`);
			}
		}
	}
	if (running) {
		settle(false);
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
		const line = buffer.slice(0, end);
		buffer = buffer.slice(end + 1);
		consume(line);
	}
});

// Like pi, the fake exits when its stdin is closed: that is how the runner ends a child that settled.
process.stdin.on("end", () => {
	if (buffer.trim() !== "") {
		consume(buffer);
	}
	const linger = process.env.FAKE_PI_STDIN_END_DELAY;
	if (linger === undefined) {
		exitWhenWritten(0);
		return;
	}
	// A child that is slow to leave after its stdin was closed: the pipe is dead while the process lingers on.
	writeFileSync(join(askDir, "stdin-end.json"), `${JSON.stringify({ at: Date.now() })}\n`);
	setTimeout(() => exitWhenWritten(0), Number(linger));
});

/** Reads one line of stdin as a command. */
function consume(line) {
	const text = line.replace(/\r$/, "");
	if (text.trim() === "") {
		return;
	}
	let command;
	try {
		command = JSON.parse(text);
	} catch (error) {
		const reason = error instanceof SyntaxError ? error.message : String(error);
		emit({ type: "response", command: "parse", success: false, error: `Failed to parse command: ${reason}` });
		return;
	}
	handle(command);
}
