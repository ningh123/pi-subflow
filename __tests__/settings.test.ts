import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	DEFAULT_SETTINGS,
	effectiveChildTools,
	MAX_GOAL_ROUNDS,
	MAX_TIMER_MS,
	parseSettings,
	serializeSettings,
	type WorkflowSettings,
} from "../settings.ts";

type ParseResult = ReturnType<typeof parseSettings>;

const DEFAULT_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

/** The two settings that bound concurrency. They are validated alike. */
const CONCURRENCY_KEYS = ["maxConcurrentSubagentsPerRun", "maxConcurrentSubagentsPerSession"] as const;

/** What `parseSettings` returns when nothing is wrong. */
function result(settings: WorkflowSettings, problems: string[] = []): ParseResult {
	return { settings, problems };
}

/** Asserts that a raw settings object is read as the defaults plus exactly one problem that names `key`. */
function assertRejected(raw: unknown, key: string): void {
	const parsed = parseSettings(raw);
	assert.deepEqual(parsed.settings, DEFAULT_SETTINGS, key);
	assert.equal(parsed.problems.length, 1, key);
	assert.ok(parsed.problems[0].includes(`"subflow.${key}"`), parsed.problems[0]);
}

describe("parseSettings", () => {
	it("returns the defaults when nothing is configured", () => {
		assert.deepEqual(parseSettings(undefined), result(DEFAULT_SETTINGS));
		assert.deepEqual(parseSettings(null), result(DEFAULT_SETTINGS));
		assert.deepEqual(parseSettings({}), result(DEFAULT_SETTINGS));
	});

	it("defaults to asking before a resume, to resuming on a reload, to eight active runs, and to five concurrent asks", () => {
		assert.equal(DEFAULT_SETTINGS.resumePolicy, "ask");
		assert.equal(DEFAULT_SETTINGS.resumeOnReload, "auto");
		assert.equal(DEFAULT_SETTINGS.resumeWindowHours, 24);
		assert.equal(DEFAULT_SETTINGS.maxActiveRuns, 8);
		assert.equal(DEFAULT_SETTINGS.maxConcurrentSubagentsPerRun, 5);
		assert.equal(DEFAULT_SETTINGS.maxConcurrentSubagentsPerSession, 5);
		assert.equal(DEFAULT_SETTINGS.maxSpawnsPerRun, 128);
		assert.equal(DEFAULT_SETTINGS.maxSpawnsPerSession, 512);
		assert.equal(DEFAULT_SETTINGS.transientMaxAttempts, 8);
	});

	it("names the autoResume key of an earlier version as unknown", () => {
		assert.deepEqual(parseSettings({ autoResume: false }), {
			settings: DEFAULT_SETTINGS,
			problems: ['"subflow.autoResume" is not a known setting and is ignored.'],
		});
	});

	it("reads every setting from an object", () => {
		const raw: WorkflowSettings = {
			enabled: false,
			maxConcurrentSubagentsPerRun: 6,
			maxConcurrentSubagentsPerSession: 4,
			childTools: ["read", "grep"],
			childExcludeTools: ["bash"],
			childMcp: true,
			childExtensions: "user",
			defaultContext: "fork",
			maxForkBytes: 131072,
			subagentModel: "provider/model-id",
			widget: false,
			autoApprove: true,
			syncWatchdogMs: 60000,
			sandboxMemoryMiB: 512,
			maxActiveRuns: 2,
			maxSpawnsPerRun: 0,
			maxSpawnsPerSession: 4096,
			transientMaxAttempts: 12,
			retentionDays: 3,
			resumePolicy: "discard",
			resumeWindowHours: 6,
			resumeOnReload: "ask",
			confirmDelegate: true,
			stallMinutes: 20,
			goalMaxRounds: 5,
			storageDir: "/tmp/subflow-data",
		};
		assert.deepEqual(parseSettings(raw), result(raw));
	});

	it("fills the settings that are missing with their defaults", () => {
		assert.deepEqual(parseSettings({ widget: false }), result({ ...DEFAULT_SETTINGS, widget: false }));
	});

	it("returns a copy, so a caller cannot change the defaults through it", () => {
		const first = parseSettings({ widget: false }).settings;
		first.widget = true;
		first.childTools.push("powershell");
		first.childExcludeTools.push("read");
		assert.equal(DEFAULT_SETTINGS.widget, true);
		assert.deepEqual(DEFAULT_SETTINGS.childTools, DEFAULT_TOOLS);
		assert.deepEqual(DEFAULT_SETTINGS.childExcludeTools, []);
		assert.deepEqual(parseSettings({}), result(DEFAULT_SETTINGS));
	});

	it("does not share a tool list with the object it reads", () => {
		const raw = { childTools: ["read"], childExcludeTools: ["bash"] };
		const { settings } = parseSettings(raw);
		raw.childTools.push("write");
		raw.childExcludeTools.push("edit");
		assert.deepEqual(settings.childTools, ["read"]);
		assert.deepEqual(settings.childExcludeTools, ["bash"]);
	});

	it("names an unknown key, ignores it, and keeps the settings around it", () => {
		assert.deepEqual(parseSettings({ colour: "red", widget: false }), {
			settings: { ...DEFAULT_SETTINGS, widget: false },
			problems: ['"subflow.colour" is not a known setting and is ignored.'],
		});
	});

	it("names a key whose value has the wrong type and keeps its default", () => {
		const wrongTypes: [string, unknown][] = [
			["enabled", "yes"],
			["maxConcurrentSubagentsPerRun", "8"],
			["maxConcurrentSubagentsPerSession", true],
			["childTools", "read"],
			["childExcludeTools", "bash"],
			["childMcp", "false"],
			["childExtensions", "all"],
			["defaultContext", "both"],
			["maxForkBytes", "big"],
			["subagentModel", 42],
			["widget", 0],
			["autoApprove", null],
			["syncWatchdogMs", "30000"],
			["sandboxMemoryMiB", "256"],
			["maxActiveRuns", [8]],
			["maxSpawnsPerRun", null],
			["maxSpawnsPerSession", "512"],
			["transientMaxAttempts", 4.5],
			["retentionDays", true],
			["resumePolicy", true],
			["resumeWindowHours", "24"],
			["resumeOnReload", 0],
			["confirmDelegate", 1],
			["stallMinutes", null],
			["storageDir", 42],
		];
		for (const [key, value] of wrongTypes) {
			assertRejected({ [key]: value }, key);
		}
	});

	it("says what a key needs, what it was given, and which default is used", () => {
		assert.deepEqual(parseSettings({ maxActiveRuns: 20 }).problems, [
			'"subflow.maxActiveRuns" must be a whole number from 1 to 16; 20 was given, so the default 8 is used.',
		]);
		assert.deepEqual(parseSettings({ childExtensions: "all" }).problems, [
			'"subflow.childExtensions" must be "none" or "user"; "all" was given, so the default "none" is used.',
		]);
		assert.deepEqual(parseSettings({ storageDir: false }).problems, [
			'"subflow.storageDir" must be a string; false was given, so the default "" is used.',
		]);
		assert.deepEqual(parseSettings({ maxSpawnsPerRun: -1 }).problems, [
			'"subflow.maxSpawnsPerRun" must be a whole number, at least 0, where 0 means unlimited; -1 was given, ' +
				"so the default 128 is used.",
		]);
		assert.deepEqual(parseSettings({ resumePolicy: "later" }).problems, [
			'"subflow.resumePolicy" must be "ask", "auto", or "discard"; "later" was given, so the default "ask" is used.',
		]);
		assert.deepEqual(parseSettings({ resumeOnReload: "never" }).problems, [
			'"subflow.resumeOnReload" must be "auto", "ask", or "discard"; "never" was given, so the default "auto" is used.',
		]);
		assert.deepEqual(parseSettings({ resumeWindowHours: "24" }).problems, [
			'"subflow.resumeWindowHours" must be a whole number of hours, at least 1; "24" was given, so the default 24 is used.',
		]);
		assert.deepEqual(parseSettings({ childTools: [] }).problems, [
			'"subflow.childTools" must be a list with at least one tool name, each a non-empty string without a leading + or -; [] was given, ' +
				`so the default ${JSON.stringify(DEFAULT_TOOLS)} is used.`,
		]);
		assert.deepEqual(parseSettings({ transientMaxAttempts: 0 }).problems, [
			'"subflow.transientMaxAttempts" must be a whole number from 1 to 100; 0 was given, so the default 8 is used.',
		]);
	});

	it('defaults the subagent conversation to "fresh", and reads only "fresh" or "fork"', () => {
		assert.equal(DEFAULT_SETTINGS.defaultContext, "fresh");
		assert.deepEqual(parseSettings({ defaultContext: "fork" }), result({ ...DEFAULT_SETTINGS, defaultContext: "fork" }));
		assert.deepEqual(parseSettings({ defaultContext: "fresh" }), result(DEFAULT_SETTINGS));
		assert.deepEqual(parseSettings({ defaultContext: "inherit" }).problems, [
			'"subflow.defaultContext" must be "fresh" or "fork"; "inherit" was given, so the default "fresh" is used.',
		]);
	});

	it("caps a fork copy at a whole number of bytes, at least 1, default 262144", () => {
		assert.equal(DEFAULT_SETTINGS.maxForkBytes, 262144);
		for (const value of [1, 1024, 262144, 2 ** 30]) {
			assert.deepEqual(
				parseSettings({ maxForkBytes: value }),
				result({ ...DEFAULT_SETTINGS, maxForkBytes: value }),
				`maxForkBytes: ${value}`,
			);
		}
		assert.deepEqual(parseSettings({ maxForkBytes: 0 }).problems, [
			'"subflow.maxForkBytes" must be a whole number of bytes, at least 1; 0 was given, so the default 262144 is used.',
		]);
	});

	it("refuses an entry that starts with + or - in a tool list, and names the entry: pi starts no child with such a list", () => {
		for (const key of ["childTools", "childExcludeTools"] as const) {
			for (const entry of ["+bash", "-read", "+", "-"]) {
				assertRejected({ [key]: ["read", entry] }, key);
			}
		}
		assert.deepEqual(parseSettings({ childTools: ["read", "+bash"] }), {
			settings: DEFAULT_SETTINGS,
			problems: [
				'"subflow.childTools" must be a list with at least one tool name, each a non-empty string without a leading + or -; ' +
					`the entry "+bash" was given in ["read","+bash"], so the default ${JSON.stringify(DEFAULT_TOOLS)} is used.`,
			],
		});
		assert.deepEqual(parseSettings({ childExcludeTools: ["read", "-write"] }).problems, [
			'"subflow.childExcludeTools" must be a list of tool names, each a string without a leading + or -; ' +
				'the entry "-write" was given in ["read","-write"], so the default [] is used.',
		]);
		// A name that merely holds the character is a name.
		assert.deepEqual(parseSettings({ childExcludeTools: ["read-file", "a+b"] }).problems, []);
	});

	it("keeps the default for a number outside its range", () => {
		const outOfRange: [string, number][] = [
			["maxConcurrentSubagentsPerRun", 0],
			["maxConcurrentSubagentsPerSession", 0],
			["syncWatchdogMs", 999],
			["retentionDays", 0],
			["sandboxMemoryMiB", 15],
			["sandboxMemoryMiB", 4097],
			["maxActiveRuns", 0],
			["maxActiveRuns", 17],
			["maxSpawnsPerRun", -1],
			["maxSpawnsPerSession", -1],
			["transientMaxAttempts", 0],
			["transientMaxAttempts", 101],
			["syncWatchdogMs", 2 ** 31],
			["stallMinutes", 35792],
			["resumeWindowHours", 0],
			["stallMinutes", 0],
		];
		for (const [key, value] of outOfRange) {
			assertRejected({ [key]: value }, key);
		}
	});

	it("reads a number on the edge of its range as given", () => {
		const inRange: [keyof WorkflowSettings, number][] = [
			["maxConcurrentSubagentsPerRun", 1],
			["maxConcurrentSubagentsPerRun", 500],
			["maxConcurrentSubagentsPerSession", 1],
			["maxConcurrentSubagentsPerSession", 500],
			["syncWatchdogMs", 1000],
			["syncWatchdogMs", 86400000],
			["sandboxMemoryMiB", 16],
			["sandboxMemoryMiB", 4096],
			["maxActiveRuns", 1],
			["maxActiveRuns", 16],
			["maxSpawnsPerRun", 0],
			["maxSpawnsPerRun", 1000000],
			["maxSpawnsPerSession", 0],
			["transientMaxAttempts", 1],
			["transientMaxAttempts", 100],
			["syncWatchdogMs", 2 ** 31 - 1],
			["stallMinutes", 35791],
			["retentionDays", 1],
			["resumeWindowHours", 1],
			["stallMinutes", 1],
		];
		for (const [key, value] of inRange) {
			assert.deepEqual(parseSettings({ [key]: value }), result({ ...DEFAULT_SETTINGS, [key]: value }), `${key}: ${value}`);
		}
	});

	it("keeps the default for a number that is not a whole number", () => {
		const notWhole = [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -8];
		for (const value of notWhole) {
			const parsed = parseSettings({ retentionDays: value, stallMinutes: value });
			assert.equal(parsed.problems.length, 2, String(value));
			assert.equal(parsed.settings.retentionDays, 14);
			assert.equal(parsed.settings.stallMinutes, 10);
		}
	});

	it("keeps the default for a tool list that is empty or holds a name that is empty or not a string", () => {
		for (const value of [[], ["read", ""], ["read", 42], [null], [[]]]) {
			assertRejected({ childTools: value }, "childTools");
		}
	});

	it("keeps an exclusion list that has an empty name, because dropping it would hand back a tool the user withheld", () => {
		assert.deepEqual(parseSettings({ childExcludeTools: ["read", ""] }), {
			settings: { ...DEFAULT_SETTINGS, childExcludeTools: ["read", ""] },
			problems: [],
		});
	});

	it("keeps the default for an exclusion list that is not a list of strings", () => {
		for (const value of ["read", ["read", 42], [null], {}]) {
			assertRejected({ childExcludeTools: value }, "childExcludeTools");
		}
	});

	it("reports every bad key on its own line and keeps the good ones", () => {
		const parsed = parseSettings({
			widget: false,
			colour: "red",
			maxActiveRuns: 40,
			childExtensions: "all",
			storageDir: "/tmp/subflow-data",
		});
		assert.deepEqual(parsed.settings, { ...DEFAULT_SETTINGS, widget: false, storageDir: "/tmp/subflow-data" });
		assert.equal(parsed.problems.length, 3);
		for (const problem of parsed.problems) {
			assert.ok(!problem.includes("\n"), problem);
		}
		assert.match(parsed.problems[0], /"subflow\.colour"/);
		assert.match(parsed.problems[1], /"subflow\.maxActiveRuns"/);
		assert.match(parsed.problems[2], /"subflow\.childExtensions"/);
	});

	it("uses the defaults and one line when the settings are not an object", () => {
		for (const raw of ["yes", 42, true, [], [{ widget: false }]]) {
			const parsed = parseSettings(raw);
			assert.deepEqual(parsed.settings, DEFAULT_SETTINGS);
			assert.equal(parsed.problems.length, 1);
			assert.match(parsed.problems[0], /^The "subflow" settings must be an object; .* was given, so the defaults are used\.$/);
		}
	});

	it("treats a key that is undefined as missing", () => {
		assert.deepEqual(parseSettings({ widget: undefined, childTools: undefined }), result(DEFAULT_SETTINGS));
	});

	it("survives values that JSON cannot describe", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const parsed = parseSettings({ maxConcurrentSubagentsPerRun: 10n, self: circular });
		assert.equal(parsed.problems.length, 2);
		assert.deepEqual(parsed.settings, DEFAULT_SETTINGS);
		assert.match(parsed.problems[0], /^"subflow\.maxConcurrentSubagentsPerRun" must be .*; a value of type bigint was given/);
	});

	it("keeps the default for a function or a symbol, and still names it on one line", () => {
		const widget = function renderWidget() {
			return false;
		};
		const parsed = parseSettings({ widget, storageDir: Symbol("nowhere") });
		assert.deepEqual(parsed.settings, DEFAULT_SETTINGS);
		assert.equal(parsed.problems.length, 2);
		for (const problem of parsed.problems) {
			assert.ok(!problem.includes("\n"), problem);
			assert.ok(!problem.includes("\t"), problem);
		}
		assert.equal(
			parsed.problems[0],
			'"subflow.widget" must be true or false; function renderWidget() { return false; } was given, so the default true is used.',
		);
		assert.equal(
			parsed.problems[1],
			'"subflow.storageDir" must be a string; Symbol(nowhere) was given, so the default "" is used.',
		);
	});

	it("cuts a long value in a problem short", () => {
		const { problems } = parseSettings({ childExtensions: "x".repeat(500) });
		assert.equal(problems.length, 1);
		assert.ok(problems[0].length < 200, problems[0]);
		assert.ok(problems[0].endsWith('… was given, so the default "none" is used.'), problems[0]);
	});

	it("does not take a key of the prototype chain for a setting", () => {
		const raw = JSON.parse('{"__proto__": {"widget": false}, "constructor": "x", "toString": 1, "widget": false}');
		const parsed = parseSettings(raw);
		assert.deepEqual(parsed.settings, { ...DEFAULT_SETTINGS, widget: false });
		assert.equal(parsed.problems.length, 3);
		for (const key of ["__proto__", "constructor", "toString"]) {
			assert.ok(
				parsed.problems.some((problem) => problem.includes(`"subflow.${key}"`)),
				key,
			);
		}
		assert.equal(Object.hasOwn({}, "widget"), false);
	});
});

describe("the concurrency settings", () => {
	it("default to five asks for a run and for the session", () => {
		assert.equal(DEFAULT_SETTINGS.maxConcurrentSubagentsPerRun, 5);
		assert.equal(DEFAULT_SETTINGS.maxConcurrentSubagentsPerSession, 5);
	});

	it("take a whole number of at least 1, however high", () => {
		for (const key of CONCURRENCY_KEYS) {
			for (const value of [1, 5, 10, 32, 500]) {
				assert.deepEqual(parseSettings({ [key]: value }), result({ ...DEFAULT_SETTINGS, [key]: value }), `${key}: ${value}`);
			}
		}
	});

	it("falls back to the default for a value below 1, a fraction, or text, with one line", () => {
		assert.deepEqual(parseSettings({ maxConcurrentSubagentsPerRun: 2.5 }), {
			settings: DEFAULT_SETTINGS,
			problems: [
				'"subflow.maxConcurrentSubagentsPerRun" must be a whole number of at least 1; 2.5 was given, so the default 5 is used.',
			],
		});
		for (const key of CONCURRENCY_KEYS) {
			for (const value of [0, -1, 2.5, "8", Number.NaN, Number.POSITIVE_INFINITY]) {
				const parsed = parseSettings({ [key]: value });
				assert.deepEqual(parsed.settings, DEFAULT_SETTINGS, `${key}: ${String(value)}`);
				assert.equal(parsed.problems.length, 1, `${key}: ${String(value)}`);
				assert.match(
					parsed.problems[0],
					new RegExp(`^"subflow\\.${key}" must be a whole number of at least 1; .* so the default 5 is used\\.$`),
				);
			}
		}
	});

	it("treats the two keys alike", () => {
		const alike: [unknown, number, number][] = [
			[1, 1, 0],
			[5, 5, 0],
			[10, 10, 0],
			[32, 32, 0],
			[0, 5, 1],
			[-1, 5, 1],
			[2.5, 5, 1],
			["8", 5, 1],
		];
		for (const [value, expected, problemCount] of alike) {
			const lines: string[] = [];
			for (const key of CONCURRENCY_KEYS) {
				const parsed = parseSettings({ [key]: value });
				assert.equal(parsed.settings[key], expected, `${key}: ${String(value)}`);
				assert.equal(parsed.problems.length, problemCount, `${key}: ${String(value)}`);
				lines.push(parsed.problems[0]?.replace(key, "<key>") ?? "");
			}
			// The line of one key is the line of the other with the key swapped.
			assert.equal(lines[0], lines[1], String(value));
		}
	});

	it("names each key once when both are wrong", () => {
		const parsed = parseSettings({ maxConcurrentSubagentsPerRun: 0, maxConcurrentSubagentsPerSession: 2.5 });
		assert.deepEqual(parsed.settings, DEFAULT_SETTINGS);
		assert.deepEqual(parsed.problems, [
			'"subflow.maxConcurrentSubagentsPerRun" must be a whole number of at least 1; 0 was given, so the default 5 is used.',
			'"subflow.maxConcurrentSubagentsPerSession" must be a whole number of at least 1; 2.5 was given, so the default 5 is used.',
		]);
	});

	it("never hands out a concurrency below 1", () => {
		for (let value = -5; value <= 500; value++) {
			for (const key of CONCURRENCY_KEYS) {
				const used = parseSettings({ [key]: value }).settings[key];
				assert.ok(used >= 1, `${key}: ${value} was read as ${used}`);
			}
		}
	});

	it("cuts no number that is not a concurrency", () => {
		const raw = { maxSpawnsPerRun: 1000000, maxSpawnsPerSession: 1000000, syncWatchdogMs: 86400000, retentionDays: 3650 };
		assert.deepEqual(parseSettings(raw), result({ ...DEFAULT_SETTINGS, ...raw }));
	});
});

describe("transientMaxAttempts", () => {
	it("is 8, and is kept at 8 for everything that is not a whole number from 1 to 100", () => {
		assert.equal(DEFAULT_SETTINGS.transientMaxAttempts, 8);
		for (const value of [0, -1, 101, 1000, 2.5, "8", null, true, Number.NaN]) {
			assertRejected({ transientMaxAttempts: value }, "transientMaxAttempts");
		}
	});
});

describe("a setting that becomes a timer", () => {
	it("is refused above what a timer can wait, since a longer delay fires after one millisecond", () => {
		assert.equal(MAX_TIMER_MS, 2 ** 31 - 1);
		assert.deepEqual(parseSettings({ syncWatchdogMs: 2 ** 31 }).problems, [
			'"subflow.syncWatchdogMs" must be a whole number of milliseconds from 1000 to 2147483647; 2147483648 was given, ' +
				"so the default 30000 is used.",
		]);
		assert.deepEqual(parseSettings({ stallMinutes: 10 ** 9 }).problems, [
			'"subflow.stallMinutes" must be a whole number of minutes from 1 to 35791; 1000000000 was given, so the default 10 is used.',
		]);
	});
});

describe("effectiveChildTools", () => {
	it("returns the configured tools on a platform that is not Windows", () => {
		assert.deepEqual(effectiveChildTools(DEFAULT_SETTINGS, "darwin"), DEFAULT_TOOLS);
		assert.deepEqual(effectiveChildTools(DEFAULT_SETTINGS, "linux"), DEFAULT_TOOLS);
	});

	it("adds powershell on Windows", () => {
		assert.deepEqual(effectiveChildTools(DEFAULT_SETTINGS, "win32"), [...DEFAULT_TOOLS, "powershell"]);
	});

	it("adds powershell on Windows only once", () => {
		const settings: WorkflowSettings = { ...DEFAULT_SETTINGS, childTools: ["powershell", "read"] };
		assert.deepEqual(effectiveChildTools(settings, "win32"), ["powershell", "read"]);
	});

	it("removes the excluded tools, on every platform and also the added one", () => {
		const settings: WorkflowSettings = { ...DEFAULT_SETTINGS, childExcludeTools: ["bash", "edit", "powershell"] };
		assert.deepEqual(effectiveChildTools(settings, "linux"), ["read", "write", "grep", "find", "ls"]);
		assert.deepEqual(effectiveChildTools(settings, "win32"), ["read", "write", "grep", "find", "ls"]);
	});

	it("lists a tool that is configured twice only once", () => {
		const settings: WorkflowSettings = { ...DEFAULT_SETTINGS, childTools: ["read", "bash", "read"] };
		assert.deepEqual(effectiveChildTools(settings, "linux"), ["read", "bash"]);
	});

	it("returns a new list and leaves the settings alone", () => {
		const settings: WorkflowSettings = { ...DEFAULT_SETTINGS, childTools: ["read"], childExcludeTools: ["bash"] };
		const tools = effectiveChildTools(settings, "win32");
		assert.deepEqual(tools, ["read", "powershell"]);
		tools.push("write");
		assert.deepEqual(settings.childTools, ["read"]);
		assert.deepEqual(effectiveChildTools(settings, "win32"), ["read", "powershell"]);
	});
});

describe("serializeSettings", () => {
	it("writes tab-indented JSON that ends with a newline", () => {
		const text = serializeSettings(DEFAULT_SETTINGS);
		assert.ok(text.endsWith("}\n"));
		assert.ok(text.includes('\n\t"enabled": true,\n\t"maxConcurrentSubagentsPerRun": 5,\n'));
		assert.deepEqual(JSON.parse(text), DEFAULT_SETTINGS);
	});

	it("round-trips through parseSettings", () => {
		const settings: WorkflowSettings = { ...DEFAULT_SETTINGS, widget: false, childTools: ["read"] };
		assert.deepEqual(parseSettings(JSON.parse(serializeSettings(settings))), result(settings));
	});

	it("writes the settings in the order of the schema, whatever the order of the object", () => {
		// The same settings with `enabled`, the first setting, written last.
		const { enabled, ...rest } = DEFAULT_SETTINGS;
		const enabledLast: WorkflowSettings = { ...rest, enabled };
		assert.equal(serializeSettings(enabledLast), serializeSettings(DEFAULT_SETTINGS));
		assert.equal(
			serializeSettings({ ...DEFAULT_SETTINGS, widget: false }),
			`${JSON.stringify(DEFAULT_SETTINGS, null, "\t")}\n`.replace('\t"widget": true', '\t"widget": false'),
		);
	});

	it("leaves out a property that is not a setting", () => {
		const withExtra: WorkflowSettings & { extra: boolean } = { ...DEFAULT_SETTINGS, extra: true };
		assert.equal(serializeSettings(withExtra), serializeSettings(DEFAULT_SETTINGS));
	});
});

describe("goalMaxRounds", () => {
	it("defaults to 3", () => {
		assert.equal(DEFAULT_SETTINGS.goalMaxRounds, 3);
		assert.deepEqual(parseSettings(undefined), result(DEFAULT_SETTINGS));
	});

	it("keeps a whole number from 1 to 8 as it is given", () => {
		for (const value of [1, 2, 7, 8]) {
			assert.deepEqual(
				parseSettings({ goalMaxRounds: value }),
				result({ ...DEFAULT_SETTINGS, goalMaxRounds: value }),
				String(value),
			);
		}
	});

	it("clamps a value above the exported cap, which is the one copy of it", () => {
		assert.equal(MAX_GOAL_ROUNDS, 8);
		assert.deepEqual(parseSettings({ goalMaxRounds: 99 }), {
			settings: { ...DEFAULT_SETTINGS, goalMaxRounds: 8 },
			problems: ['"subflow.goalMaxRounds" is 99; the most it can be is 8, so 8 is used.'],
		});
	});

	it("uses 8 for a value above 8 and names the key in one line", () => {
		assert.deepEqual(parseSettings({ goalMaxRounds: 12 }), {
			settings: { ...DEFAULT_SETTINGS, goalMaxRounds: 8 },
			problems: ['"subflow.goalMaxRounds" is 12; the most it can be is 8, so 8 is used.'],
		});
	});

	it("falls back to the default for a value below 1, a fraction, or text, with one line", () => {
		for (const value of [0, -3, 2.5, "3", Number.NaN]) {
			const parsed = parseSettings({ goalMaxRounds: value });
			assert.deepEqual(parsed.settings, DEFAULT_SETTINGS, String(value));
			assert.equal(parsed.problems.length, 1, String(value));
			assert.match(parsed.problems[0] ?? "", /^"subflow.goalMaxRounds" must be a whole number from 1 to 8;/, String(value));
		}
	});
});
