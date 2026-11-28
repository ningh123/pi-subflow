import assert from "node:assert/strict";
import { basename } from "node:path";
import { describe, it } from "node:test";

import {
	agentKey,
	argsKey,
	artifactKey,
	askKey,
	holeIdOf,
	newQuestionId,
	newRunId,
	parseSite,
	runKey,
	sha256Hex,
	siteKey,
	steerKey,
} from "../runtime/keys.ts";

const SEPARATOR = "\x1f";

describe("sha256Hex", () => {
	it("returns the lowercase hex digest of the empty text", () => {
		assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	});

	it("returns the lowercase hex digest of a text", () => {
		assert.equal(sha256Hex("hello"), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
	});

	it("hashes the UTF-8 bytes of a text, not its characters", () => {
		assert.equal(sha256Hex("é"), "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c");
	});
});

describe("agentKey", () => {
	it("names a named agent with its slug and the first eight hex characters of the hash of its full name", () => {
		assert.equal(agentKey({ name: "reviewer" }), "n-reviewer-2d70999a");
	});

	it("keeps letters, digits, dots, underscores, and hyphens in the slug", () => {
		assert.equal(agentKey({ name: "v2.1_beta-gamma" }), "n-v2.1_beta-gamma-fee227d0");
	});

	it("turns every other character into a hyphen", () => {
		assert.equal(agentKey({ name: "code reviewer" }), "n-code-reviewer-5ec3e84d");
		assert.equal(agentKey({ name: "Révisé" }), "n-R-vis--23420b6c");
		assert.equal(agentKey({ name: "审查者" }), "n-----6791ba23");
	});

	it("tells apart two names that sanitize alike", () => {
		const withSpace = agentKey({ name: "code reviewer" });
		const withHyphen = agentKey({ name: "code-reviewer" });
		assert.equal(withSpace, "n-code-reviewer-5ec3e84d");
		assert.equal(withHyphen, "n-code-reviewer-e08ba693");
		assert.notEqual(withSpace, withHyphen);
	});

	it("stops the slug at 40 characters but hashes the whole name", () => {
		const sixty = "a".repeat(60);
		const fiftyNineAndOne = `${"a".repeat(59)}b`;
		assert.equal(agentKey({ name: sixty }), `n-${"a".repeat(40)}-11ee3912`);
		assert.equal(agentKey({ name: fiftyNineAndOne }), `n-${"a".repeat(40)}-e0e2b5ba`);
	});

	it("never puts two dots in a row, which git refuses in a branch name", () => {
		assert.equal(agentKey({ name: "a..b" }), "n-a.-b-f62b4241");
		assert.equal(agentKey({ name: "a...b" }), "n-a.-.b-eaf7617e");
		assert.equal(agentKey({ name: "..." }), "n-.-.-ab5df625");
	});

	it("keeps a key at 51 characters, however long the name", () => {
		assert.equal(agentKey({ name: "a".repeat(500) }).length, 51);
		assert.equal(agentKey({ name: "审".repeat(500) }).length, 51);
		assert.equal(agentKey({ name: "x" }), "n-x-2d711642");
		assert.equal(agentKey({ name: "x" }).length, 12);
	});

	it("gives the empty name its own key", () => {
		assert.equal(agentKey({ name: "" }), "n--e3b0c442");
	});

	it("never puts a path separator or a control character in a key", () => {
		for (const name of ["a/b", "a\\b", "a\u0000b", "..", ".", "a\tb", "a\nb", "🦀 reviewer"]) {
			const key = agentKey({ name });
			assert.match(key, /^n-[A-Za-z0-9._-]{1,40}-[0-9a-f]{8}$/);
			assert.equal(basename(key), key);
		}
		assert.equal(agentKey({ name: "🦀 reviewer" }), "n----reviewer-cf86919f");
	});

	it("names an unnamed agent by the line and column of its call site and its count there", () => {
		assert.equal(agentKey({ anon: { site: "L12C7", count: 3 } }), "a-12-7-3");
		assert.equal(agentKey({ anon: { site: "L3C1", count: 1 } }), "a-3-1-1");
	});

	it("throws when the site of an unnamed agent is not a call site", () => {
		assert.throws(() => agentKey({ anon: { site: "elsewhere", count: 1 } }), /Not a call site/);
	});

	it("keeps a named agent apart from an unnamed one", () => {
		const keys = new Set([
			agentKey({ name: "a-12-7-3" }),
			agentKey({ anon: { site: "L12C7", count: 3 } }),
			agentKey({ anon: { site: "L12C7", count: 4 } }),
			agentKey({ anon: { site: "L12C8", count: 3 } }),
		]);
		assert.equal(keys.size, 4);
	});
});

describe("parseSite", () => {
	it("reads the line and the column of a call site", () => {
		assert.deepEqual(parseSite("L12C7"), { line: 12, column: 7 });
		assert.deepEqual(parseSite("L240C135"), { line: 240, column: 135 });
	});

	it("reads the site of an anonymous agent in a key", () => {
		const key = agentKey({ anon: { site: "L240C135", count: 2 } });
		assert.equal(key, "a-240-135-2");
	});

	it("throws on text that is not a call site", () => {
		for (const site of ["", "12C7", "L12", "l12c7", "L12C7x", "L12_C7", " L12C7", "L12C-7", "LC"]) {
			assert.throws(() => parseSite(site), /Not a call site/, site);
		}
	});
});

describe("askKey", () => {
	/** The context of the asks below: one persona field, as a compiled ask without a schema sends it. */
	const brief = JSON.stringify({ persona: { system: "Be brief" } });

	it("joins the operation, the agent, the ordinal, and the hashes of the instructions and the context", () => {
		assert.equal(
			askKey("n-reviewer-2d70999a", 2, "Summarize", brief),
			"ask\x1fn-reviewer-2d70999a\x1f2\x1fe2683724d3eec401d6f3f88afa85812a346d838f85c2ac1406b057f0233c6c27\x1fdf5c2d163ce2d84a24a7f1b001e2b2ce627b20e50e94d64a431fb0070b611ada",
		);
	});

	it("changes with the agent, the ordinal, and the instructions", () => {
		const key = askKey("n-reviewer-2d70999a", 1, "Look at the tests", brief);
		assert.notEqual(askKey("n-writer-11111111", 1, "Look at the tests", brief), key);
		assert.notEqual(askKey("n-reviewer-2d70999a", 2, "Look at the tests", brief), key);
		assert.notEqual(askKey("n-reviewer-2d70999a", 1, "Look at the test", brief), key);
		assert.equal(askKey("n-reviewer-2d70999a", 1, "Look at the tests", brief), key);
	});

	it("keeps the instructions from adding fields to the key", () => {
		const key = askKey("n-reviewer-2d70999a", 1, `first\x1f2\x1ffake`, brief);
		assert.equal(key.split(SEPARATOR).length, 5);
	});

	it("changes with the persona and the other fields of the ask's context", () => {
		const context = (fields: Record<string, unknown>): string => JSON.stringify(fields);
		const brief = context({ persona: { system: "Be brief" } });
		const key = askKey("n-reviewer-2d70999a", 1, "Look at the tests", brief);
		assert.notEqual(askKey("n-reviewer-2d70999a", 1, "Look at the tests", context({ persona: { system: "Be thorough" } })), key);
		assert.notEqual(
			askKey("n-reviewer-2d70999a", 1, "Look at the tests", context({ persona: { system: "Be brief" }, model: "other" })),
			key,
		);
		assert.notEqual(
			askKey("n-reviewer-2d70999a", 1, "Look at the tests", context({ persona: { system: "Be brief" }, cwd: "elsewhere" })),
			key,
		);
		assert.equal(askKey("n-reviewer-2d70999a", 1, "Look at the tests", brief), key);
	});

	it("hashes the context into one field, so it cannot add fields to the key", () => {
		const key = askKey("n-reviewer-2d70999a", 1, "Look at the tests", `first\x1f2\x1ffake`);
		assert.equal(key.split(SEPARATOR).length, 5);
	});
});

describe("steerKey", () => {
	it("joins the operation, the agent, and the hash of the message followed by the mode", () => {
		assert.equal(
			steerKey("n-reviewer-2d70999a", "Look at tests", "steer"),
			"steer\x1fn-reviewer-2d70999a\x1f67d27577d34a497ec5fabac60e457a8f94dc9a191e0ecbb73223be90fea671f4",
		);
	});

	it("changes with the mode", () => {
		assert.equal(
			steerKey("n-reviewer-2d70999a", "Look at tests", "follow_up"),
			"steer\x1fn-reviewer-2d70999a\x1f86b1415cff7de3fad6d7d4fa8cacc5f1d5ec8cf33b039a1ac209e1f360ed6640",
		);
	});
});

describe("runKey", () => {
	it("hashes the command, the arguments, and the options as one JSON array", () => {
		assert.equal(
			runKey("git", ["status", "--porcelain"], { timeoutMs: 5000 }),
			"run\x1febb15dd382d9db233cd9f5825515ef7368f6dd525651ac8fc58d24e55042bd8e",
		);
	});

	it("gives equal calls built from different objects the same key", () => {
		assert.equal(runKey("npm", ["test"], { output: "discard" }), runKey("npm", ["test"], { output: "discard" }));
	});

	it("changes with the command, the arguments, or the options", () => {
		const key = runKey("npm", ["test"], { timeoutMs: 1000 });
		assert.notEqual(runKey("pnpm", ["test"], { timeoutMs: 1000 }), key);
		assert.notEqual(runKey("npm", ["run", "test"], { timeoutMs: 1000 }), key);
		assert.notEqual(runKey("npm", ["test"], { timeoutMs: 2000 }), key);
	});

	it("reads a call without arguments or options as two nulls", () => {
		assert.equal(runKey("ls", undefined, undefined), "run\x1f51dc923f963652918747210b0b3e54e7a3f37b4b8dd7eb738a16ef6315e30fdb");
		assert.notEqual(runKey("ls", [], {}), runKey("ls", undefined, undefined));
	});

	it("keeps the arguments from adding fields to the key", () => {
		const key = runKey("a\x1frun", ["x\x1fy"], { output: "discard\x1f" });
		assert.equal(key.split(SEPARATOR).length, 2);
	});
});

describe("argsKey", () => {
	it("joins the operation and the hash of the arguments as JSON", () => {
		assert.equal(argsKey("read", ["src/index.ts"]), "read\x1f7054d00b268c67236e86fd5fafb9dbdae2efdbf5901516aecbcd3d9a4b5ee850");
	});

	it("reads arguments that are missing as null", () => {
		assert.equal(argsKey("log", undefined), "log\x1f74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b");
	});

	it("changes with the operation and with the arguments", () => {
		const key = argsKey("grep", ["TODO", "src/**/*.ts"]);
		assert.notEqual(argsKey("glob", ["TODO", "src/**/*.ts"]), key);
		assert.notEqual(argsKey("grep", ["FIXME", "src/**/*.ts"]), key);
		assert.notEqual(argsKey("grep", ["TODO"]), key);
	});

	it("tells apart two git functions once the function is part of the arguments", () => {
		assert.notEqual(argsKey("git", ["status"]), argsKey("git", ["log"]));
		assert.notEqual(argsKey("status", []), argsKey("log", []));
	});
});

describe("artifactKey", () => {
	it("joins the operation, the id, and the publication count", () => {
		assert.equal(artifactKey("summary", 3), "artifact\x1fsummary\x1f3");
	});

	it("changes with the id and with the publication count", () => {
		assert.notEqual(artifactKey("summary", 2), artifactKey("summary", 3));
		assert.notEqual(artifactKey("report.md", 3), artifactKey("summary", 3));
	});
});

describe("siteKey", () => {
	it("joins the operation, the call site, and the request count of the site", () => {
		assert.equal(siteKey("log", "L4C2", 1), "log\x1fL4C2\x1f1");
		assert.equal(siteKey("hole", "L12C7", 4), "hole\x1fL12C7\x1f4");
	});

	it("changes with the operation, the site, or the count", () => {
		const key = siteKey("report", "L4C2", 1);
		assert.notEqual(siteKey("log", "L4C2", 1), key);
		assert.notEqual(siteKey("report", "L4C3", 1), key);
		assert.notEqual(siteKey("report", "L4C2", 2), key);
	});
});

describe("holeIdOf", () => {
	it("is hole# and the first eight hex characters of the hash of the site", () => {
		assert.equal(holeIdOf("L12C7"), "hole#0797e565");
	});

	it("is the same for the same site and apart for a neighboring site", () => {
		assert.equal(holeIdOf("L12C7"), holeIdOf("L12C7"));
		assert.equal(holeIdOf("L12C8"), "hole#18caabd8");
		assert.equal(holeIdOf("L13C7"), "hole#4e0abe03");
	});
});

describe("newRunId", () => {
	it("makes an id of wf- and 12 hex characters", () => {
		assert.match(newRunId(), /^wf-[0-9a-f]{12}$/);
	});

	it("never repeats an id", () => {
		const ids = new Set(Array.from({ length: 2000 }, () => newRunId()));
		assert.equal(ids.size, 2000);
	});
});

describe("newQuestionId", () => {
	it("makes an id of q- and 12 hex characters", () => {
		assert.match(newQuestionId(), /^q-[0-9a-f]{12}$/);
	});

	it("never repeats an id", () => {
		const ids = new Set(Array.from({ length: 2000 }, () => newQuestionId()));
		assert.equal(ids.size, 2000);
	});
});
