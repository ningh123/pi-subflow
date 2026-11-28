import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { compileScript } from "../compiler/index.ts";
import type { CompileResult } from "../compiler/types.ts";

/** The documents the model reads to write a workflow, each with the number of fenced TypeScript snippets it holds. */
const DOCUMENTS: readonly (readonly [file: string, snippets: number])[] = [
	["skill/pi-subflow/SKILL.md", 9],
	["README.md", 1],
];

/** A fenced TypeScript block of a document. */
interface Snippet {
	/** The document, as a path from the root of the package. */
	readonly file: string;
	/** The heading of the section the block stands in, as the document writes it. */
	readonly heading: string;
	/** The line of the document the opening fence stands on, counted from one. */
	readonly line: number;
	/** What stands between the fences. */
	readonly text: string;
}

/** What a real script has around a snippet that is only a fragment of one. */
interface Surroundings {
	/** What an earlier part of the script declared and the snippet reads without declaring; an entry is a line. */
	readonly prelude?: readonly string[];
	/** What follows the snippet in the script; an entry is a line. */
	readonly postlude?: readonly string[];
}

/** What a compilation that passed returns. */
type Compiled = Extract<CompileResult, { ok: true }>;

/**
 * The surroundings of every snippet that needs them, keyed by the document and the section it
 * stands in: the number of its heading, or the whole heading where it has no number, as in README.md.
 *
 * A prelude holds only what a real script has before the snippet and the snippet leaves out: a
 * phase marker, or a type, a subagent, or a value that an earlier part of the script declares. It
 * must not make good what the snippet itself gets wrong, such as a phase that owns no `ask` or
 * `world.run` or a `report` tag that names no preset. The model copies an example as it stands, so
 * that is fixed in the document.
 */
const SURROUNDINGS: Readonly<Record<string, Surroundings>> = {
	"skill/pi-subflow/SKILL.md#5": {
		prelude: ['phase("Fix the coupon test");', "interface Review { summary: string }"],
	},
	"skill/pi-subflow/SKILL.md#6": {
		prelude: ['const worker = agent("worker", "You fix tests.");'],
	},
	"skill/pi-subflow/SKILL.md#7": {
		prelude: ['const scout = agent("scout", "You look for what blocks a release.");'],
	},
	"skill/pi-subflow/SKILL.md#9": {
		prelude: ['phase("Lint the code");'],
	},
	"skill/pi-subflow/SKILL.md#10": {
		prelude: [
			"interface Finding { file: string; issue: string }",
			'const reviewer = agent("reviewer", "You review a change and report what is wrong.");',
		],
	},
	"skill/pi-subflow/SKILL.md#11": {
		prelude: [
			"interface Piece { source: string; translation: string }",
			'const translator = agent("translator", "You translate what you are given and keep its formatting.");',
			'const pieces: Piece[] = (await files.read("chapter.md")).split("\\n\\n").map((source) => ({ source, translation: "" }));',
		],
	},
	"skill/pi-subflow/SKILL.md#14": {
		// The metadata comment opens the script, so nothing may stand before it; the phase and the ask follow it.
		postlude: [
			'phase("Review the pull request");',
			`await agent("reviewer", "You review a pull request and report defects.").ask(\`Review pull request \${String(args.pr)}.\`);`,
		],
	},
};

/** The line that opens a fenced block: up to three spaces of indentation, three or more backticks, then the info string. */
const OPENING_FENCE = /^ {0,3}(`{3,})(.*)$/;

/** A heading of one to six `#`, with or without the `#` that may close it. */
const HEADING = /^#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;

/** The section a heading names: its number when it starts with one, and otherwise its whole title. */
function sectionOf(heading: string): string {
	return /^(\d+)\.[ \t]/.exec(heading)?.[1] ?? heading;
}

/** The key of the surroundings of a snippet: its document and its section. */
function keyOf(snippet: Snippet): string {
	return `${snippet.file}#${sectionOf(snippet.heading)}`;
}

/** Whether a line closes a fence of `backticks` backticks: up to three spaces of indentation, at least that many backticks, and nothing else. */
function closesFence(line: string, backticks: number): boolean {
	const content = line.trim();
	return line.length - line.trimStart().length <= 3 && /^`+$/.test(content) && content.length >= backticks;
}

/** Every fenced TypeScript block of a document, in order, each with the heading of the section it stands in. */
function snippetsOf(file: string, text: string): Snippet[] {
	const snippets: Snippet[] = [];
	let heading = "";
	let open: { backticks: number; typescript: boolean; heading: string; line: number; lines: string[] } | undefined;
	for (const [index, line] of text.split("\n").entries()) {
		if (open !== undefined) {
			if (closesFence(line, open.backticks)) {
				if (open.typescript) snippets.push({ file, heading: open.heading, line: open.line, text: open.lines.join("\n") });
				open = undefined;
			} else {
				open.lines.push(line);
			}
			continue;
		}
		const titled = HEADING.exec(line);
		if (titled !== null) heading = titled[1];
		const opening = OPENING_FENCE.exec(line);
		if (opening !== null) {
			open = {
				backticks: opening[1].length,
				typescript: opening[2].trim().split(/\s+/)[0] === "ts",
				heading,
				line: index + 1,
				lines: [],
			};
		}
	}
	return snippets;
}

/**
 * Compiles a snippet with what stands around it, and returns what it compiled to. Otherwise the
 * assertion names the document, the section, and every diagnostic with its line, column, code, and
 * message; a diagnostic inside the snippet stands at the line of the document.
 */
async function compiled(snippet: Snippet): Promise<Compiled> {
	const { prelude = [], postlude = [] } = SURROUNDINGS[keyOf(snippet)] ?? {};
	const before = prelude.join("\n");
	const text = [before, snippet.text, postlude.join("\n")].filter((part) => part !== "").join("\n");
	// A part that is there starts on the line after the one before it ends on.
	const snippetLine = before === "" ? 1 : prelude.length + 1;
	const postludeLine = snippetLine + snippet.text.split("\n").length;
	const place = (line: number): string => {
		if (line < snippetLine) return `the prelude, line ${line}`;
		if (line < postludeLine) return `line ${snippet.line + 1 + line - snippetLine} of the document`;
		return `the postlude, line ${line - postludeLine + 1}`;
	};
	const result = await compileScript({ text, path: `/virtual/${snippet.file}.ts` }, "run");
	if (!result.ok) {
		const diagnostics = result.diagnostics.map(
			({ line, column, code, message }) => `  ${place(line)}, column ${column}: ${code} ${message}`,
		);
		assert.fail(
			[
				`${snippet.file}, section "${snippet.heading}" (the snippet opens at line ${snippet.line}), did not compile:`,
				...diagnostics,
			].join("\n"),
		);
	}
	return result;
}

describe("the snippets of the authoring guide and of the README", () => {
	const snippets = DOCUMENTS.flatMap(([file]) => snippetsOf(file, readFileSync(new URL(`../${file}`, import.meta.url), "utf8")));

	for (const [file, expected] of DOCUMENTS) {
		const inFile = snippets.filter((snippet) => snippet.file === file);

		describe(file, () => {
			it(`holds ${expected} fenced TypeScript snippet${expected === 1 ? "" : "s"}`, () => {
				assert.equal(
					inFile.length,
					expected,
					"a snippet that was added or removed changes the number here, and one that is a fragment also needs its surroundings in SURROUNDINGS",
				);
			});

			for (const snippet of inFile) {
				it(`compiles the snippet of section ${snippet.heading}`, async () => {
					await compiled(snippet);
				});
			}
		});
	}

	it("gives surroundings to no section that holds no snippet", () => {
		const keys = snippets.map(keyOf);
		assert.deepEqual(
			Object.keys(SURROUNDINGS).filter((key) => !keys.includes(key)),
			[],
			"a section that was renumbered or removed takes its entry of SURROUNDINGS with it",
		);
	});

	it("reads the metadata of the sample of section 14, which is a comment and nothing else", async () => {
		const sample = snippets.find((snippet) => keyOf(snippet) === "skill/pi-subflow/SKILL.md#14");
		assert.ok(sample !== undefined, "skill/pi-subflow/SKILL.md has no snippet in section 14");

		const result = await compiled(sample);

		assert.equal(result.metadata?.name, "pr-review");
	});
});
