/**
 * Settings of the extension: the schema, the defaults, and the loader.
 *
 * The settings are the `subflow` object of pi's settings, which the user edits by hand.
 * `parseSettings` never throws: it names every key it cannot use in one line and keeps the
 * default for that key, so a typo costs one setting and never the extension. Parsing and
 * serialization are pure so they can be tested; nothing here reads or writes a file.
 */

/** The object the settings live in, in pi's settings. */
const SECTION = "subflow";

/** The platform a subagent gets its shell tool on. */
const WINDOWS_PLATFORM = "win32";

/** The tool a subagent gets on Windows on top of the configured ones. */
const WINDOWS_TOOL = "powershell";

/** The longest text of a value in a problem message. */
const DESCRIBED_LENGTH = 80;

/** The longest a timer can wait, in milliseconds. A longer delay is not a longer wait: Node's timer
 * fires after a single millisecond instead. A limit of the run, and a setting that becomes a timer,
 * are refused beyond it.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The most minutes a subagent may be silent before it is flagged: as long as a timer can wait. */
const MAX_STALL_MINUTES = Math.floor(MAX_TIMER_MS / 60_000);

/** The most rounds of checks a goal run goes through: enough to fix what a first pass missed, few enough to stay bounded. The one copy of the cap, which `goalMaxRounds` is clamped at and the goal command is written from. */
export const MAX_GOAL_ROUNDS = 8;

export interface WorkflowSettings {
	/** Register the tools and the command. */
	enabled: boolean;
	/** Concurrent subagent tasks of one run, unless the run sets its own. The session setting caps it. */
	maxConcurrentSubagentsPerRun: number;
	/** Concurrent subagent tasks of every run in the session: the hard cap on concurrency. */
	maxConcurrentSubagentsPerSession: number;
	/** Tools of a subagent, plus `powershell` on Windows: plain tool names, never `+name` or `-name`. */
	childTools: string[];
	/** Tool names a subagent never gets: plain tool names, never `+name` or `-name`. */
	childExcludeTools: string[];
	/** Connect the configured MCP servers for subagents unless a run or agent says otherwise. */
	childMcp: boolean;
	/** `"user"` also loads discovered extensions in subagents. */
	childExtensions: "none" | "user";
	/** The conversation a subagent starts from when neither its task nor its definition names one. */
	defaultContext: "fresh" | "fork";
	/** The most a fork of the host conversation copies, in bytes; the oldest entries go first. */
	maxForkBytes: number;
	/** Default subagent model, `provider/model`; empty is the session model. */
	subagentModel: string;
	/** Show the live panel above the editor; `false` removes it entirely and leaves `/workflow`. */
	widget: boolean;
	/** Approve new runs where no user can be asked. */
	autoApprove: boolean;
	/** Abort a run whose script computes this long without awaiting. At most `MAX_TIMER_MS`. */
	syncWatchdogMs: number;
	/** Memory each run's script VM may allocate. */
	sandboxMemoryMiB: number;
	/** Runs one session keeps running at the same time. */
	maxActiveRuns: number;
	/** Child asks one run may start; cached and replayed asks excluded. `0` is unlimited. */
	maxSpawnsPerRun: number;
	/** Child asks one session may start. `0` is unlimited. */
	maxSpawnsPerSession: number;
	/**
	 * Attempts an ask gets when the provider fails it in a way that passes, the first one included.
	 * Then the ask fails with the error.
	 */
	transientMaxAttempts: number;
	/** Delete finished runs after this many days. */
	retentionDays: number;
	/** What happens to the runs a restart interrupted when a session starts. */
	resumePolicy: "ask" | "auto" | "discard";
	/** Only runs interrupted this many hours ago or less are offered or resumed. */
	resumeWindowHours: number;
	/** What happens to the runs a reload interrupted. */
	resumeOnReload: "auto" | "ask" | "discard";
	/** Show the confirmation before a delegation starts. */
	confirmDelegate: boolean;
	/** Flag a subagent silent for this long. At most as many minutes as `MAX_TIMER_MS` holds. */
	stallMinutes: number;
	/**
	 * The most rounds of checks a goal run goes through, the first one included. A run whose criteria
	 * still fail after the last one ends with the error that names them. Never above 8.
	 */
	goalMaxRounds: number;
	/** Root for run data; empty is `<agentDir>/subflow`. */
	storageDir: string;
}

export const DEFAULT_SETTINGS: WorkflowSettings = {
	enabled: true,
	maxConcurrentSubagentsPerRun: 5,
	maxConcurrentSubagentsPerSession: 5,
	childTools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
	childExcludeTools: [],
	childMcp: false,
	childExtensions: "none",
	defaultContext: "fresh",
	maxForkBytes: 262144,
	subagentModel: "",
	widget: true,
	autoApprove: false,
	syncWatchdogMs: 30000,
	sandboxMemoryMiB: 256,
	maxActiveRuns: 8,
	maxSpawnsPerRun: 128,
	maxSpawnsPerSession: 512,
	transientMaxAttempts: 8,
	retentionDays: 14,
	resumePolicy: "ask",
	resumeWindowHours: 24,
	resumeOnReload: "auto",
	confirmDelegate: false,
	stallMinutes: 10,
	goalMaxRounds: 3,
	storageDir: "",
};

/** What a valid value of a setting looks like. */
type Check = (value: unknown) => boolean;

/** How to recognize a valid value of one setting, how to say so to the user, and where a number is cut off. */
interface SettingRule {
	requirement: string;
	accepts: Check;
	/**
	 * The part of a value the rule refuses that cannot be used, when the value alone does not say
	 * which: the entry of a list. `undefined` when the whole value is what is refused.
	 */
	faulty?: (value: unknown) => unknown;
	/** A whole number above this is too high to use as given: this limit is used instead and the key is named. */
	limit?: number;
}

const isBoolean: Check = (value) => typeof value === "boolean";

const isString: Check = (value) => typeof value === "string";

/** A whole number from `min` upwards, up to `max` when one is given. */
function isWholeNumber(min: number, max = Number.POSITIVE_INFINITY): Check {
	return (value) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** How pi reads an entry that changes its default tools instead of naming one. */
const TOOL_CHANGE = /^[+-]/;

/** Whether an entry of a tool list is a tool name: a string, with nothing in front that pi would read as `+name` or `-name`. */
function isToolName(entry: unknown, nonEmpty: boolean): boolean {
	return typeof entry === "string" && (!nonEmpty || entry !== "") && !TOOL_CHANGE.test(entry);
}

/** The first entry of a list that is no tool name; `undefined` when there is none or the value is no list. */
function toolThatIsNoName(value: unknown): unknown {
	return Array.isArray(value) ? value.find((entry) => !isToolName(entry, false)) : undefined;
}

/**
 * The rule of a list of tool names. pi refuses to start a child whose tools mix plain names with
 * entries such as `+name` or `-name`, which change its defaults, so no such entry is accepted.
 */
function isToolList(atLeastOne: boolean, nonEmpty: boolean, requirement: string): SettingRule {
	return {
		requirement,
		accepts: (value) =>
			Array.isArray(value) && (!atLeastOne || value.length > 0) && value.every((entry) => isToolName(entry, nonEmpty)),
		faulty: toolThatIsNoName,
	};
}

/** One of a fixed set of words. */
function isOneOf(...words: string[]): Check {
	return (value) => typeof value === "string" && words.includes(value);
}

/** The rule of a concurrency setting: a whole number of at least 1. The session setting is the hard cap; a run setting may lower it. */
function isConcurrency(): SettingRule {
	return { requirement: "a whole number of at least 1", accepts: isWholeNumber(1) };
}

/**
 * The rule of every setting, in the order they are declared here. The type makes the compiler
 * refuse a setting without a rule and a rule without a setting.
 */
const RULES: Record<keyof WorkflowSettings, SettingRule> = {
	enabled: { requirement: "true or false", accepts: isBoolean },
	maxConcurrentSubagentsPerRun: isConcurrency(),
	maxConcurrentSubagentsPerSession: isConcurrency(),
	childTools: isToolList(true, true, "a list with at least one tool name, each a non-empty string without a leading + or -"),
	childExcludeTools: isToolList(false, false, "a list of tool names, each a string without a leading + or -"),
	childMcp: { requirement: "true or false", accepts: isBoolean },
	childExtensions: { requirement: '"none" or "user"', accepts: isOneOf("none", "user") },
	defaultContext: { requirement: '"fresh" or "fork"', accepts: isOneOf("fresh", "fork") },
	maxForkBytes: { requirement: "a whole number of bytes, at least 1", accepts: isWholeNumber(1) },
	subagentModel: { requirement: "a string", accepts: isString },
	widget: { requirement: "true or false", accepts: isBoolean },
	autoApprove: { requirement: "true or false", accepts: isBoolean },
	syncWatchdogMs: {
		requirement: `a whole number of milliseconds from 1000 to ${MAX_TIMER_MS}`,
		accepts: isWholeNumber(1000, MAX_TIMER_MS),
	},
	sandboxMemoryMiB: { requirement: "a whole number from 16 to 4096", accepts: isWholeNumber(16, 4096) },
	maxActiveRuns: { requirement: "a whole number from 1 to 16", accepts: isWholeNumber(1, 16) },
	maxSpawnsPerRun: { requirement: "a whole number, at least 0, where 0 means unlimited", accepts: isWholeNumber(0) },
	maxSpawnsPerSession: { requirement: "a whole number, at least 0, where 0 means unlimited", accepts: isWholeNumber(0) },
	transientMaxAttempts: { requirement: "a whole number from 1 to 100", accepts: isWholeNumber(1, 100) },
	retentionDays: { requirement: "a whole number of days, at least 1", accepts: isWholeNumber(1) },
	resumePolicy: { requirement: '"ask", "auto", or "discard"', accepts: isOneOf("ask", "auto", "discard") },
	resumeWindowHours: { requirement: "a whole number of hours, at least 1", accepts: isWholeNumber(1) },
	resumeOnReload: { requirement: '"auto", "ask", or "discard"', accepts: isOneOf("auto", "ask", "discard") },
	confirmDelegate: { requirement: "true or false", accepts: isBoolean },
	stallMinutes: {
		requirement: `a whole number of minutes from 1 to ${MAX_STALL_MINUTES}`,
		accepts: isWholeNumber(1, MAX_STALL_MINUTES),
	},
	// A round above the limit is used as the limit rather than refused: a higher bound asks for more delivery work, not less.
	goalMaxRounds: {
		requirement: `a whole number from 1 to ${MAX_GOAL_ROUNDS}`,
		accepts: isWholeNumber(1),
		limit: MAX_GOAL_ROUNDS,
	},
	storageDir: { requirement: "a string", accepts: isString },
};

/** The settings in the order of the schema. Object keys keep the order they were written in. */
const SETTING_KEYS = Object.keys(RULES) as (keyof WorkflowSettings)[];

/** The rule of a setting by its key. A map, so a key that only exists on the prototype chain is not a setting. */
const RULES_BY_KEY = new Map<string, SettingRule>(Object.entries(RULES));

/**
 * The settings of the `subflow` object merged over the defaults. Never throws.
 *
 * A key that is unknown, has the wrong type, or is out of range is named in one line of
 * `problems` and keeps its default; every other key is used as given. The result shares nothing
 * with `raw`, so a caller can change it freely.
 */
export function parseSettings(raw: unknown): { settings: WorkflowSettings; problems: string[] } {
	const settings: WorkflowSettings = {
		...DEFAULT_SETTINGS,
		childTools: [...DEFAULT_SETTINGS.childTools],
		childExcludeTools: [...DEFAULT_SETTINGS.childExcludeTools],
	};
	const problems: string[] = [];
	if (raw !== undefined && raw !== null) {
		if (typeof raw !== "object" || Array.isArray(raw)) {
			problems.push(`The "${SECTION}" settings must be an object; ${describe(raw)} was given, so the defaults are used.`);
		} else {
			for (const [key, value] of Object.entries(raw)) {
				const rule = RULES_BY_KEY.get(key);
				if (!rule) {
					problems.push(`"${SECTION}.${key}" is not a known setting and is ignored.`);
				} else if (value !== undefined) {
					readSetting(settings, problems, key, value, rule);
				}
			}
		}
	}
	return { settings, problems };
}

/**
 * The tools a subagent is started with: `childTools`, plus `powershell` on Windows, without
 * `childExcludeTools` and without a repeated name. The exclusion wins over the added tool too.
 */
export function effectiveChildTools(settings: WorkflowSettings, platform: string): string[] {
	const wanted = platform === WINDOWS_PLATFORM ? [...settings.childTools, WINDOWS_TOOL] : settings.childTools;
	const excluded = new Set(settings.childExcludeTools);
	return [...new Set(wanted)].filter((tool) => !excluded.has(tool));
}

/**
 * The settings as the text of a settings file: tab-indented JSON and a newline. Only the
 * settings are written, in the order of the schema, so nothing else is read back as unknown.
 */
export function serializeSettings(settings: WorkflowSettings): string {
	const record: Record<string, unknown> = {};
	for (const key of SETTING_KEYS) {
		record[key] = settings[key];
	}
	return `${JSON.stringify(record, null, "\t")}\n`;
}

/**
 * Uses a valid value for its setting, or names the key with the default that is used instead. A
 * number above the limit of its setting is used as the limit and named too. A list is copied, so
 * the settings share nothing with the object they were read from. When the rule says which entry
 * of the value cannot be used, the line names that entry beside the value.
 */
function readSetting(settings: WorkflowSettings, problems: string[], key: string, value: unknown, rule: SettingRule): void {
	if (!rule.accepts(value)) {
		const fallback = describe(DEFAULT_SETTINGS[key as keyof WorkflowSettings]);
		const faulty = rule.faulty?.(value);
		const given =
			faulty === undefined ? `${describe(value)} was given` : `the entry ${describe(faulty)} was given in ${describe(value)}`;
		problems.push(`"${SECTION}.${key}" must be ${rule.requirement}; ${given}, so the default ${fallback} is used.`);
		return;
	}
	let used = value;
	if (rule.limit !== undefined && typeof value === "number" && value > rule.limit) {
		used = rule.limit;
		problems.push(`"${SECTION}.${key}" is ${value}; the most it can be is ${rule.limit}, so ${rule.limit} is used.`);
	}
	Object.assign(settings, { [key]: Array.isArray(used) ? [...used] : used });
}

/** A value as a short text for a problem message: its JSON, cut when it is long. Never throws. */
function describe(value: unknown): string {
	try {
		const text = JSON.stringify(value) ?? String(value).replace(/\s+/g, " ");
		return text.length > DESCRIBED_LENGTH ? `${text.slice(0, DESCRIBED_LENGTH)}…` : text;
	} catch {
		return `a value of type ${typeof value}`;
	}
}
