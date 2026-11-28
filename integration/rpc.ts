/**
 * The in-process RPC surface: `SubflowCore`, the one interface the engine implements for it, and
 * the server that answers requests on `pi.events`.
 *
 * A consumer emits a request on `pi-subflow:rpc:v1:request` and gets one reply on
 * `pi-subflow:rpc:v1:reply:<requestId>`. A request is answered once: a request that arrives again
 * under the same `requestId` while it runs, or after it succeeded or was declined, gets the same
 * reply and nothing runs twice, so a new run is never started twice and a user is never asked
 * twice for one request. After any other failure the request runs again when it comes again.
 *
 * The rules of the surface live here and nowhere else: `ping`, `status`, and `cost` are
 * read-only and never ask; `spawn` and `update` ask the user through `core.confirm` unless
 * `autoApprove` applies; `steer`, `stop`, `pause`, `resume`, and `discard` never ask; a request
 * that names a run must name a run of this session. The codes the server answers with itself are
 * `UNSUPPORTED_VERSION`, `UNKNOWN_METHOD`, `INVALID_PARAMS`, `UNKNOWN_RUN`, `NOT_OWNED`,
 * `DECLINED`, `UNSUPPORTED` (this core serves no transcript, or cannot discard a run), and
 * `INTERNAL` (the core threw; the message is the error's own and never a stack). A refusal of the
 * core keeps the code the core gave it, such as `script_unchanged`.
 *
 * The server asks the core for records and computes what a record holds: a detailed run is read
 * off its `RunRecord`, never asked for. Nothing a consumer is given shares an object with the
 * engine. A handler never throws into the bus, and nothing is emitted after `dispose`.
 */

import type { EventBus } from "@earendil-works/pi-coding-agent";
import type {
	AgentRecord,
	ArtifactRecord,
	HoleRecord,
	PhaseNode,
	PhaseState,
	QuestionRecord,
	RunRecord,
	RunStatus,
	StepRecord,
	StopReason,
	UsageTotals,
} from "../types.ts";
import type { Capabilities, ChildActivity, CostReport, SessionLimits, StatusSnapshot, UsageUpdate } from "./events.ts";
import { runSummaryOf } from "./events.ts";

/** The version of the surface; the `v1` of every channel. */
const VERSION = 1;

/** How many replies of control requests are remembered, the oldest giving way first. */
const REMEMBERED_REPLIES = 1_000;

/** The lines a transcript has when the request names no number. */
const DEFAULT_TRANSCRIPT_LINES = 20;

/** The variable that approves a new run where no user can be asked. Exported so the doctor can name its source. */
export const AUTO_APPROVE_ENV = "PI_SUBFLOW_AUTO_APPROVE";

/** The code of a request the user did not approve. */
const DECLINED = "DECLINED";

/** The channels of the RPC surface. */
export const RPC_CHANNELS = {
	ready: "pi-subflow:rpc:v1:ready",
	request: "pi-subflow:rpc:v1:request",
	/** The channel the reply to a request goes out on, one per `requestId`. */
	replyFor: (requestId: string): string => `pi-subflow:rpc:v1:reply:${requestId}`,
} as const;

/** What a control method of the core answers: its data, or a refusal with a code. A refusal is returned, never thrown. */
export type CoreResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string };

/** The params of `spawn`: what kind of run to start, and what the tools of the model take for it. Unknown fields are the core's to read. */
export interface SpawnParams {
	kind: "script" | "delegate";
	[name: string]: unknown;
}

/** The params of `update`, the amend path of a run: a new script as text or as a path, and the settings to change. */
export interface UpdateParams {
	runId: string;
	script?: string;
	path?: string;
	settings?: Record<string, unknown>;
}

/** The params of `steer`: a message to a running ask, to one agent, or to the agent of a run. */
export interface SteerParams {
	runId: string;
	askId?: string;
	agent?: string;
	message: string;
	mode?: "steer" | "follow_up";
}

/** The params of `stop`: the whole run or one ask. */
export interface StopParams {
	runId: string;
	askId?: string;
}

/** The params of `pause`: the whole run, one ask, or the asks of one agent. */
export interface PauseParams {
	runId: string;
	askId?: string;
	agent?: string;
}

/** The params of `resume`: a paused run continues and a stopped one replays, with a message for an agent when one is given. */
export interface ResumeParams {
	runId: string;
	agent?: string;
	message?: string;
}

/** The params of `status`: nothing for the snapshot, a run for its details, or a run and the transcript view. */
export interface StatusParams {
	runId?: string;
	view?: "transcript";
	agent?: string;
	lines?: number;
}

/** What `status` returns for one run. Every field is computed from the run's record. */
export interface RunDetails {
	version: 1;
	runId: string;
	details: {
		status: RunStatus;
		stopReason?: StopReason;
		phases: PhaseNode[];
		/** The state of each phase, by the index of the phase. */
		phaseStates: PhaseState[];
		/** Each step as its record holds it, and `tokens` beside: a consumer counts only the steps that run. */
		steps: (StepRecord & { tokens: { input: number; output: number; total: number } })[];
		agents: AgentRecord[];
		usage: UsageTotals;
		spawns: number;
		/** The questions not answered and the holes not filled. */
		waiting: { questions: QuestionRecord[]; holes: HoleRecord[] };
		error?: { name: string; message: string; location?: string };
		artifacts: ArtifactRecord[];
	};
}

/** What `status` returns for the transcript view: the last lines of one subagent's session, one line per message. */
export interface TranscriptView {
	version: 1;
	runId: string;
	/** The agent that was named; left out when the run has one agent only. */
	agent?: string;
	lines: { role: string; text: string }[];
}

/** A request. */
export interface RpcRequest {
	version: 1;
	/** Names the reply channel and is answered once. */
	requestId: string;
	method: "ping" | "status" | "cost" | "spawn" | "update" | "steer" | "stop" | "pause" | "resume" | "discard";
	params?: unknown;
}

/** A reply: the data of a request that succeeded, or an error with a code and no stack. */
export type RpcReply =
	| { version: 1; requestId: string; success: true; data?: unknown }
	| { version: 1; requestId: string; success: false; error: { code: string; message: string } };

/**
 * What the engine offers the RPC surface and nothing else. The wiring implements it once; every
 * method that returns a record returns the record itself, and whatever a record holds is computed
 * from it rather than asked for.
 */
export interface SubflowCore {
	/** The pi session this core belongs to. Every run it controls carries this id. */
	readonly sessionId: string;
	/** What this core can do; `CAPABILITIES` unless the engine leaves something out. */
	readonly capabilities: Capabilities;
	/** The snapshot of the session: its runs, the limits in force (halved by a provider back-off), the fleet, and the async snapshot. */
	status(): StatusSnapshot;
	/** The accounting of the session from the run records and the usage ledger. */
	cost(): CostReport;
	/** The record of a run by id, or `undefined` when no such run is known. */
	run(runId: string): RunRecord | undefined;
	/** The records of the runs of this session. */
	runs(): RunRecord[];
	/** The asks in flight of every run; the same as the `fleet` of `status()`. */
	fleet(): StatusSnapshot["fleet"];
	/** The limits in force; the same as the `limits` of `status()`. */
	limits(): SessionLimits;
	/** Starts a run in the background: a script or a delegation. */
	spawn(params: SpawnParams): Promise<CoreResult<{ runId: string; status: "running" }>>;
	/** Amends a run: a new script, new settings, or both. */
	update(params: UpdateParams): Promise<CoreResult<{ runId: string; status: RunStatus }>>;
	/** Sends a message to a running ask, or queues it for the agent's next ask. */
	steer(params: SteerParams): Promise<CoreResult<{ state: "delivered" | "queued" | "missed" }>>;
	/** Stops the whole run or one ask. */
	stop(params: StopParams): Promise<CoreResult<{ runId: string; status: RunStatus }>>;
	/** Pauses the whole run, one ask, or one agent. */
	pause(params: PauseParams): Promise<CoreResult<{ runId: string; status: RunStatus }>>;
	/** Continues a paused run or replays a stopped one. */
	resume(params: ResumeParams): Promise<CoreResult<{ runId: string; status: RunStatus }>>;
	/**
	 * Marks a run that nothing drives `stopped` with the stop reason `discard`, whatever its record
	 * says of the process that made it; as `workflow_run` does with its action `discard`. A core
	 * that has no `discard` is answered `UNSUPPORTED`.
	 */
	discard?(params: { runId: string }): Promise<CoreResult<{ runId: string; status: RunStatus; stopReason?: StopReason }>>;
	/**
	 * The approval rule. The server asks before `spawn` and `update`, once per
	 * `requestId`, unless `autoApprove` applies. How the user is asked is the core's own: the
	 * dialog of the terminal UI, `ctx.ui.confirm` in RPC mode, and `false` where there is no UI.
	 * `false` says the user declined; an object says the call cannot be made at all, and is the
	 * refusal the request is answered with instead of a decline.
	 */
	confirm(request: {
		method: "spawn" | "update";
		params: SpawnParams | UpdateParams;
	}): Promise<boolean | { code: string; message: string }>;
	/** Reports a change of a run, coalesced by the driver. Returns what stops the reports. */
	onChange(listener: (run: RunRecord) => void): () => void;
	/** Reports the state or the activity of an ask. Returns what stops the reports. */
	onChild(listener: (child: ChildActivity) => void): () => void;
	/** Reports the usage of an ask after each child turn and once at finish. Returns what stops the reports. */
	onUsage(listener: (usage: UsageUpdate) => void): () => void;
	/**
	 * The last `lines` lines of one subagent's session, oldest first; of the agent that is named,
	 * by key or by name, or of the only agent of the run. Left out by a core that serves no
	 * transcript, which makes the transcript view of `status` answer `UNSUPPORTED`.
	 */
	transcript?(runId: string, agent: string | undefined, lines: number): TranscriptView["lines"];
}

/** What the server reads besides the core and the bus. */
export interface RpcServerOptions {
	/** Whether the setting `autoApprove` is on. Read when a `spawn` or `update` arrives; off by default. `PI_SUBFLOW_AUTO_APPROVE=1` counts on its own. */
	autoApprove?: () => boolean;
	/**
	 * Whether the server announces on the ready channel as soon as it is made; on by default. Off
	 * for a server that is made before its core knows the session it belongs to: it listens all
	 * the same, and announces with `announce` once the core does.
	 */
	announce?: boolean;
}

/** The RPC surface of one session on a bus. */
export interface RpcServer {
	/**
	 * Stops the server: it listens to no request and emits nothing from now on. A request still
	 * running gets no reply, and one that waits for the user's approval goes no further once the
	 * approval comes: nothing is started or amended for a runtime that is gone.
	 */
	dispose(): void;
	/**
	 * Announces on `pi-subflow:rpc:v1:ready` that the server listens, with the session as the core
	 * knows it at that moment. What a server made with `announce` off does once the core knows its
	 * session. Nothing is announced once the server is disposed.
	 */
	announce(): void;
}

/** A refusal of a request: what the validation and the surface rules throw, and the server turns into a reply. */
class Refusal extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

type RpcMethod = RpcRequest["method"];

/** The methods that change something: everything but the three that only read. */
type ControlMethod = Exclude<RpcMethod, "ping" | "status" | "cost">;

const METHODS: ReadonlySet<string> = new Set<RpcMethod>([
	"ping",
	"status",
	"cost",
	"spawn",
	"update",
	"steer",
	"stop",
	"pause",
	"resume",
	"discard",
]);

const READ_ONLY: ReadonlySet<string> = new Set<RpcMethod>(["ping", "status", "cost"]);

/** Whether `value` is an object and not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` names a method of the surface. */
function isMethod(value: unknown): value is RpcMethod {
	return typeof value === "string" && METHODS.has(value);
}

/** Whether `value` reads as what a control method of the core answers. */
function isCoreResult(value: unknown): value is CoreResult<unknown> {
	if (!isRecord(value)) return false;
	if (value.ok === true) return "data" in value;
	return value.ok === false && typeof value.code === "string" && typeof value.message === "string";
}

/** The message of an error, or its text. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The params as the type a method of the core takes: they were checked field by field before this. */
function passed<T>(params: Record<string, unknown>): T {
	return params as T;
}

/** A reply that failed, with a code and no stack. */
function failure(requestId: string, code: string, message: string): RpcReply {
	return { version: VERSION, requestId, success: false, error: { code, message } };
}

/** The usage of a step as three numbers: what went in, what came out, and both together. A step that reported no usage has three zeros. */
function tokensOf(usage: UsageTotals | undefined): { input: number; output: number; total: number } {
	const input = usage?.input ?? 0;
	const output = usage?.output ?? 0;
	return { input, output, total: input + output };
}

/** Does nothing: keeps a rejection that cannot happen from being one nobody handles. */
function nothing(): void {}

/**
 * Makes the RPC server of one session. It listens for requests on `bus` at once and announces on
 * `pi-subflow:rpc:v1:ready` that it does, so a consumer that loaded earlier hears it and one that
 * loads later finds it listening; a server made with `announce` off listens all the same and
 * announces when `announce` is called, once its core knows the session to announce.
 */
export function createRpcServer(core: SubflowCore, bus: EventBus, options: RpcServerOptions = {}): RpcServer {
	const settingAutoApprove = options.autoApprove ?? (() => false);
	let disposed = false;
	/** The control requests being answered, by `requestId`. */
	const running = new Map<string, Promise<RpcReply>>();
	/** The replies of control requests that succeeded or were declined, by `requestId`. */
	const answered = new Map<string, RpcReply>();

	const hello = (): unknown => ({
		version: VERSION,
		sessionId: core.sessionId,
		capabilities: structuredClone(core.capabilities),
	});

	/** Announces on the ready channel, with the session as the core knows it now; nothing once disposed. */
	const announce = (): void => {
		if (!disposed) bus.emit(RPC_CHANNELS.ready, hello());
	};

	/** The params of a request as an object of their own, which the consumer cannot change under the core. None is an empty object. */
	function copiedParams(params: unknown): Record<string, unknown> {
		if (params === undefined) return {};
		if (!isRecord(params)) throw new Refusal("INVALID_PARAMS", "params must be an object.");
		try {
			return structuredClone(params);
		} catch (error) {
			throw new Refusal("INVALID_PARAMS", `The params cannot be copied: ${messageOf(error)}`);
		}
	}

	/** The value of a field that must be a non-empty text. */
	function textOf(params: Record<string, unknown>, field: string): string {
		const value = params[field];
		if (typeof value !== "string" || value === "") {
			throw new Refusal("INVALID_PARAMS", `params.${field} must be a non-empty text.`);
		}
		return value;
	}

	/** The value of a field that is a text or is left out. */
	function optionalTextOf(params: Record<string, unknown>, field: string): string | undefined {
		const value = params[field];
		if (value !== undefined && typeof value !== "string") {
			throw new Refusal("INVALID_PARAMS", `params.${field} must be a text.`);
		}
		return value;
	}

	/** What the params of every control method must hold, field by field. */
	const check: Record<ControlMethod, (params: Record<string, unknown>) => void> = {
		spawn(params) {
			if (params.kind !== "script" && params.kind !== "delegate") {
				throw new Refusal("INVALID_PARAMS", 'params.kind must be "script" or "delegate".');
			}
		},
		update(params) {
			textOf(params, "runId");
			optionalTextOf(params, "script");
			optionalTextOf(params, "path");
			if (params.settings !== undefined && !isRecord(params.settings)) {
				throw new Refusal("INVALID_PARAMS", "params.settings must be an object.");
			}
		},
		steer(params) {
			textOf(params, "runId");
			optionalTextOf(params, "askId");
			optionalTextOf(params, "agent");
			textOf(params, "message");
			if (params.mode !== undefined && params.mode !== "steer" && params.mode !== "follow_up") {
				throw new Refusal("INVALID_PARAMS", 'params.mode must be "steer" or "follow_up".');
			}
		},
		stop(params) {
			textOf(params, "runId");
			optionalTextOf(params, "askId");
		},
		pause(params) {
			textOf(params, "runId");
			optionalTextOf(params, "askId");
			optionalTextOf(params, "agent");
		},
		resume(params) {
			textOf(params, "runId");
			optionalTextOf(params, "agent");
			optionalTextOf(params, "message");
		},
		discard(params) {
			textOf(params, "runId");
		},
	};

	/** The control methods of the core. */
	const call: Record<ControlMethod, (params: Record<string, unknown>) => Promise<CoreResult<unknown>>> = {
		spawn: (params) => core.spawn(passed(params)),
		update: (params) => core.update(passed(params)),
		steer: (params) => core.steer(passed(params)),
		stop: (params) => core.stop(passed(params)),
		pause: (params) => core.pause(passed(params)),
		resume: (params) => core.resume(passed(params)),
		discard: (params) => {
			if (core.discard === undefined) return Promise.reject(new Refusal("UNSUPPORTED", "This core cannot discard a run."));
			// Called on the core, as every method is: a core may read itself in it.
			return core.discard(passed(params));
		},
	};

	/** The record of the run a request names, when it is a run of this session; a refusal otherwise. */
	function owned(params: Record<string, unknown>): RunRecord {
		const runId = textOf(params, "runId");
		const run = core.run(runId);
		if (run === undefined) throw new Refusal("UNKNOWN_RUN", `This session knows no run ${runId}.`);
		if (run.sessionId !== core.sessionId) {
			throw new Refusal("NOT_OWNED", `The run ${runId} belongs to another session.`);
		}
		return run;
	}

	/** Asks the user through the core before a new run or an amend, unless `autoApprove` applies. */
	async function approve(method: "spawn" | "update", params: Record<string, unknown>): Promise<void> {
		const automatic = settingAutoApprove() || process.env[AUTO_APPROVE_ENV] === "1";
		if (automatic) return;
		const granted = await core.confirm({ method, params: passed(params) });
		if (granted === true) return;
		throw typeof granted === "object"
			? new Refusal(granted.code, granted.message)
			: new Refusal(DECLINED, `The user did not approve the ${method}.`);
	}

	/** The detailed run of `status`, read off the record and sharing nothing with it. */
	function detailsOf(run: RunRecord): RunDetails {
		return structuredClone({
			version: VERSION,
			runId: run.id,
			details: {
				status: run.status,
				...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
				phases: run.phases,
				phaseStates: run.phaseStates,
				steps: run.steps.map((step) => ({ ...step, tokens: tokensOf(step.usage) })),
				agents: run.agents,
				usage: run.usage,
				spawns: run.spawns,
				waiting: runSummaryOf(run).waiting,
				...(run.error === undefined ? {} : { error: run.error }),
				artifacts: run.artifacts,
			},
		});
	}

	/** `status`: the snapshot, a detailed run, or a transcript. */
	function statusOf(params: unknown): unknown {
		if (params === undefined || params === null) return structuredClone(core.status());
		const record = copiedParams(params);
		if (record.runId === undefined && record.view === undefined) return structuredClone(core.status());
		if (record.view !== undefined && record.view !== "transcript") {
			throw new Refusal("INVALID_PARAMS", 'params.view must be "transcript".');
		}
		const run = owned(record);
		if (record.view === undefined) return detailsOf(run);
		const agent = optionalTextOf(record, "agent");
		const lines = record.lines === undefined ? DEFAULT_TRANSCRIPT_LINES : wholeNumber(record, "lines");
		if (core.transcript === undefined) throw new Refusal("UNSUPPORTED", "This core serves no transcript.");
		return {
			version: VERSION,
			runId: run.id,
			...(agent === undefined ? {} : { agent }),
			lines: structuredClone(core.transcript(run.id, agent, lines)),
		};
	}

	/** The value of a field that must be a whole number from 1. */
	function wholeNumber(params: Record<string, unknown>, field: string): number {
		const value = params[field];
		if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
			throw new Refusal("INVALID_PARAMS", `params.${field} must be a whole number from 1.`);
		}
		return value;
	}

	/** A control method: the params are checked, the run is this session's, and what the core answers is passed on. */
	async function control(method: ControlMethod, params: unknown): Promise<unknown> {
		const record = copiedParams(params);
		check[method](record);
		if (method !== "spawn") owned(record);
		if (method === "spawn" || method === "update") {
			await approve(method, record);
			// The user may take a minute. A server disposed meanwhile belongs to a runtime that is
			// gone: the approval arrives too late to start or amend anything.
			if (disposed) return undefined;
		}
		const result = await call[method](record);
		if (!isCoreResult(result)) throw new Error(`The core answered ${method} with something that is not a result.`);
		if (!result.ok) throw new Refusal(result.code, result.message);
		return structuredClone(result.data);
	}

	/** What a method answers, or the refusal or the fault that stands for it. */
	function dispatch(method: RpcMethod, params: unknown): unknown | Promise<unknown> {
		switch (method) {
			case "ping":
				return hello();
			case "status":
				return statusOf(params);
			case "cost":
				return structuredClone(core.cost());
			default:
				return control(method, params);
		}
	}

	/** Answers a request once: a fault or a refusal becomes a reply with a code, and nothing is thrown. */
	async function run(method: RpcMethod, requestId: string, params: unknown): Promise<RpcReply> {
		try {
			return { version: VERSION, requestId, success: true, data: await dispatch(method, params) };
		} catch (error) {
			return failure(requestId, error instanceof Refusal ? error.code : "INTERNAL", messageOf(error));
		}
	}

	/** Keeps a reply for a `requestId`, the oldest giving way once there are too many. */
	function remember(requestId: string, reply: RpcReply): void {
		answered.delete(requestId);
		answered.set(requestId, reply);
		if (answered.size > REMEMBERED_REPLIES) {
			const oldest = answered.keys().next().value;
			if (oldest !== undefined) answered.delete(oldest);
		}
	}

	/** The reply to a request: the one an earlier request of the same id got, or a new one. */
	function respond(requestId: string, version: unknown, method: unknown, params: unknown): Promise<RpcReply> {
		if (version !== VERSION) {
			const asked = typeof version === "string" ? JSON.stringify(version) : String(version);
			return Promise.resolve(
				failure(requestId, "UNSUPPORTED_VERSION", `This surface speaks version ${VERSION}; the request asks for ${asked}.`),
			);
		}
		if (!isMethod(method)) {
			return Promise.resolve(
				failure(requestId, "UNKNOWN_METHOD", `There is no method ${JSON.stringify(method) ?? String(method)}.`),
			);
		}
		if (READ_ONLY.has(method)) return run(method, requestId, params);
		const done = answered.get(requestId);
		if (done !== undefined) return Promise.resolve(structuredClone(done));
		const inFlight = running.get(requestId);
		if (inFlight !== undefined) return inFlight;
		// A control request is answered once per requestId: what it ended in is kept when the
		// consumer may retry it, and forgotten when a retry has to run again.
		const reply = run(method, requestId, params).then(
			(settled) => {
				running.delete(requestId);
				if (settled.success || settled.error.code === DECLINED) {
					if (!disposed) remember(requestId, settled);
				}
				return settled;
			},
			(error: unknown) => {
				running.delete(requestId);
				return failure(requestId, "INTERNAL", messageOf(error));
			},
		);
		running.set(requestId, reply);
		return reply;
	}

	/** Answers whatever can be answered; a request with no `requestId` has no channel to answer on. */
	async function answer(data: unknown): Promise<void> {
		if (disposed || !isRecord(data) || typeof data.requestId !== "string") return;
		const requestId = data.requestId;
		let reply: RpcReply;
		try {
			reply = await respond(requestId, data.version, data.method, data.params);
		} catch (error) {
			reply = failure(requestId, "INTERNAL", messageOf(error));
		}
		// Every consumer is handed a reply of its own. A request that comes again under the same
		// requestId while it runs joins the one running and is answered on its own channel: were the
		// same object emitted twice, what one consumer changed in its reply would reach the other,
		// and a retry would be answered from an object a consumer already holds.
		if (!disposed) bus.emit(RPC_CHANNELS.replyFor(requestId), structuredClone(reply));
	}

	const unsubscribe = bus.on(RPC_CHANNELS.request, (data) => {
		// The handler returns at once and nothing it starts can reject or throw into the bus.
		void answer(data).catch(nothing);
	});
	if (options.announce !== false) announce();

	return {
		dispose() {
			if (disposed) return;
			disposed = true;
			unsubscribe();
			running.clear();
			answered.clear();
		},
		announce,
	};
}
