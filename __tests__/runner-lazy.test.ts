import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/** The runner the extension entry imports at session start. */
const RUNNER = new URL("../subagent/runner.ts", import.meta.url).href;

/**
 * The runner is imported by `index.ts` while pi loads the extension. It must not pull the
 * TypeScript compiler in through a barrel: the compiler is meant to load only when something
 * actually compiles a script, and loading it at session start costs every session that time.
 *
 * The check runs in a child process, because the test process itself imports the compiler for
 * other tests and would already have TypeScript in its module cache.
 */
const CHECK = `
import { createRequire } from "node:module";

await import(${JSON.stringify(RUNNER)});

const require = createRequire(process.cwd() + "/noop.js");
const loaded = Object.keys(require.cache).some((file) =>
	file.replaceAll("\\\\", "/").includes("typescript/lib/typescript.js"),
);
if (loaded) {
	console.error("the runner loaded the TypeScript compiler");
	process.exit(1);
}
console.log("the runner did not load the TypeScript compiler");
`;

describe("the runner at session start", () => {
	it("does not load the TypeScript compiler", () => {
		const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", CHECK], {
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			encoding: "utf8",
		});

		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
		assert.match(result.stdout, /did not load the TypeScript compiler/);
	});
});
