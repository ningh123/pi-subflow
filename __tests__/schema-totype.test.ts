import assert from "node:assert/strict";
import { describe, it } from "node:test";

import ts from "typescript";

import type { JsonSchema } from "../compiler/schema.ts";
import { schemaToType } from "../compiler/schema-totype.ts";
import { validateSchema } from "../compiler/schema-validate.ts";

/** The name of the one file of every program the test builds. It exists only in memory. */
const DECLARATION_PATH = "/virtual/schema-totype/output.ts";

/** The options a workflow script is compiled with, as far as a declaration alone is concerned. */
const OPTIONS: ts.CompilerOptions = {
	strict: true,
	noEmit: true,
	target: ts.ScriptTarget.ES2022,
	lib: ["lib.es2022.d.ts"],
	types: [],
};

/** The keywords a message lists as supported, in the order it lists them. */
const SUPPORTED =
	"type, properties, required, additionalProperties, items, prefixItems, minItems, maxItems, anyOf, enum, const, description";

/** What a refusal says about the root of the schema, which has to become an interface. */
const NOT_AN_OBJECT =
	'The schema must describe an object with "type": "object" or with "properties", since it becomes an interface.';

/** What a refusal says about an object that names no property and carries no index signature. */
const SAYS_NOTHING =
	'says nothing about the properties of its object: name them in "properties", or describe them with "additionalProperties"';

/** Why TypeScript cannot write an optional property beside an index signature. */
const HELD_TO_INDEX = "since TypeScript holds every property to the index type";

/** A code review, written the way a delegation would hand it over: every kind of type of the subset. */
const REVIEW: JsonSchema = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	title: "Code review",
	type: "object",
	properties: {
		title: { type: "string", description: "The title of the review." },
		severity: { type: "string", enum: ["low", "medium", "high"], description: "How severe the findings are." },
		score: { type: "number", description: "From 0 to 10." },
		reviewer: { type: ["string", "null"] },
		findings: {
			type: "array",
			description: "What was found, most severe first.",
			items: {
				type: "object",
				properties: {
					file: { type: "string" },
					lines: { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }], minItems: 2, maxItems: 2 },
					notes: { type: "array", items: { type: "string" } },
				},
				required: ["file", "lines"],
				additionalProperties: false,
			},
		},
	},
	required: ["title", "severity", "findings"],
	additionalProperties: false,
};

/** The declaration of REVIEW as the test expects it, tabs and all. */
const REVIEW_DECLARATION = `interface Review {
	/** The title of the review. */
	title: string;
	/** How severe the findings are. */
	severity: "low" | "medium" | "high";
	/** From 0 to 10. */
	score?: number;
	reviewer?: string | null;
	/** What was found, most severe first. */
	findings: {
		file: string;
		lines: [number, number];
		notes?: string[];
	}[];
}`;

/**
 * A fresh program with `text` as its one file. A compiler host serves that file from memory and
 * reads the standard library from the installed package as usual.
 */
function inMemory(text: string): ts.Program {
	const host = ts.createCompilerHost(OPTIONS);
	const readFromDisk = host.getSourceFile;
	host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewFile) =>
		fileName === DECLARATION_PATH
			? ts.createSourceFile(fileName, text, languageVersionOrOptions, true)
			: readFromDisk(fileName, languageVersionOrOptions, onError, shouldCreateNewFile);
	host.writeFile = () => {};
	return ts.createProgram({ rootNames: [DECLARATION_PATH], options: OPTIONS, host });
}

/** The diagnostics of `text` compiled as the one file of a fresh program: none when it compiles. */
function diagnostics(text: string): readonly ts.Diagnostic[] {
	return ts.getPreEmitDiagnostics(inMemory(text));
}

/** Whether a value written as an object literal is of the type `name` declares. */
function accepted(name: string, declaration: string, value: unknown): boolean {
	return diagnostics(`${declaration}\nconst value: ${name} = ${JSON.stringify(value)};\n`).length === 0;
}

/** The declaration of a schema when it is accepted, failing the test with the message when it is refused. */
function declaration(schema: JsonSchema, name = "Output"): string {
	const result = schemaToType(schema, name);
	assert.equal(result.ok, true, result.ok ? "" : result.message);
	return result.ok ? result.declaration : "";
}

/** The message of the refusal of a schema, failing the test when it is accepted. */
function refusal(schema: unknown, name = "Output"): string {
	const result = schemaToType(schema as JsonSchema, name);
	assert.equal(result.ok, false, result.ok ? `accepted as ${result.declaration}` : "");
	return result.ok ? "" : result.message;
}

/** A schema, or whatever stands where one should, as the type of the property `a` of an object. */
function property(a: unknown): JsonSchema {
	return { type: "object", properties: { a } };
}

/** The declaration of an object with the one required property `a` of the given type. */
function requiredProperty(a: JsonSchema): JsonSchema {
	return { type: "object", properties: { a }, required: ["a"] };
}

/** The message of a refusal for a keyword that is not supported: the problem, then what is. */
function unsupported(problem: string): string {
	return `${problem}. Only ${SUPPORTED} are supported.`;
}

describe("schemaToType", () => {
	it("writes the interface of a schema written by hand", () => {
		assert.deepEqual(schemaToType(REVIEW, "Review"), { ok: true, declaration: REVIEW_DECLARATION });
	});

	it("quotes a property name that is not an identifier, and marks an optional property with a question mark", () => {
		const keyed: JsonSchema = {
			type: "object",
			properties: {
				"some-key": { type: "string" },
				"0": { type: "number" },
				"with space": { type: "string" },
				'say "hi"': { type: "string" },
				if: { type: "boolean" },
				$name: { type: "number" },
				_under: { type: "number" },
				名称: { type: "number" },
			},
			required: ["some-key", 'say "hi"'],
		};
		// A name that is a whole number is listed first, as JavaScript lists the properties of every object.
		assert.equal(
			declaration(keyed),
			`interface Output {
	"0"?: number;
	"some-key": string;
	"with space"?: string;
	"say \\"hi\\"": string;
	if?: boolean;
	$name?: number;
	_under?: number;
	"名称"?: number;
}`,
		);
		// A property is optional unless `required` names it, whatever else it has.
		assert.equal(
			declaration({ type: "object", properties: { a: { type: "string" } }, required: [] }),
			"interface Output {\n\ta?: string;\n}",
		);
		assert.equal(
			declaration({ type: "object", properties: { a: { type: "string" } }, required: ["a"] }),
			"interface Output {\n\ta: string;\n}",
		);
	});

	it("writes an index signature for additionalProperties as a schema, and nothing for false or true", () => {
		const strings: JsonSchema = { type: "string" };
		assert.equal(
			declaration({ type: "object", additionalProperties: strings }),
			"interface Output {\n\t[key: string]: string;\n}",
		);
		assert.equal(
			declaration({ type: "object", properties: { a: strings }, required: ["a"], additionalProperties: strings }),
			"interface Output {\n\ta: string;\n\t[key: string]: string;\n}",
		);
		const nested: JsonSchema = { type: "object", properties: { v: { type: "number" } }, required: ["v"] };
		assert.equal(
			declaration({ type: "object", additionalProperties: nested }),
			"interface Output {\n\t[key: string]: {\n\t\tv: number;\n\t};\n}",
		);
		for (const additionalProperties of [false, true, undefined]) {
			assert.equal(
				declaration({ type: "object", properties: { a: strings }, additionalProperties }),
				"interface Output {\n\ta?: string;\n}",
			);
		}
	});

	it("refuses an optional property beside additionalProperties as a schema, which TypeScript cannot write", () => {
		// TypeScript holds every named property to the index type, and an optional one may be undefined.
		assert.equal(
			refusal({ type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "string" } }),
			`"additionalProperties" cannot sit beside the optional property "a", ${HELD_TO_INDEX}.`,
		);
		const nested: JsonSchema = {
			type: "object",
			properties: {
				m: {
					type: "object",
					properties: { x: { type: "number" }, y: { type: "number" } },
					required: ["x"],
					additionalProperties: { type: "number" },
				},
			},
			required: ["m"],
		};
		assert.equal(
			refusal(nested),
			`"additionalProperties" at properties.m cannot sit beside the optional property "y", ${HELD_TO_INDEX}.`,
		);
	});

	it("leaves a required property that does not fit the index type to the compiler", () => {
		// It takes the whole declaration to tell, and TypeScript reports it where the script is compiled.
		const text = declaration({
			type: "object",
			properties: { version: { const: 1 } },
			required: ["version"],
			additionalProperties: { type: "string" },
		});
		const found = diagnostics(text);
		assert.equal(found.length, 1);
		assert.equal(found[0].code, 2411);
		// One that fits is not reported, even when it is a literal the index type widens.
		const fits = declaration({
			type: "object",
			properties: { kind: { enum: ["a", "b"] } },
			required: ["kind"],
			additionalProperties: { type: "string" },
		});
		assert.deepEqual(diagnostics(fits), []);
	});

	it("writes nested objects as nested type literals", () => {
		const id: JsonSchema = { type: "object", properties: { id: { type: "integer" } }, required: ["id"] };
		const nested: JsonSchema = {
			type: "object",
			properties: {
				outer: {
					type: "object",
					properties: {
						inner: {
							type: "object",
							properties: { deep: { type: "string", description: "Deep down." }, list: { type: "array", items: id } },
							required: ["deep"],
						},
						pair: { type: "array", prefixItems: [id, id] },
					},
					required: ["inner", "pair"],
				},
			},
			required: ["outer"],
		};
		assert.equal(
			declaration(nested),
			`interface Output {
	outer: {
		inner: {
			/** Deep down. */
			deep: string;
			list?: {
				id: number;
			}[];
		};
		pair: [{
			id: number;
		}, {
			id: number;
		}];
	};
}`,
		);
	});

	it("writes arrays, tuples, unions, and literal types, each of which compiles", () => {
		const types: [JsonSchema, string][] = [
			[{ type: "string" }, "string"],
			[{ type: "number" }, "number"],
			// TypeScript has no integer, so it is the nearest type, a number.
			[{ type: "integer" }, "number"],
			[{ type: "boolean" }, "boolean"],
			[{ type: "null" }, "null"],
			[{ type: ["string", "null"] }, "string | null"],
			[{ type: ["integer", "null"] }, "number | null"],
			[{ type: "array", items: { type: "string" } }, "string[]"],
			[{ type: "array", items: { type: "array", items: { type: "number" } } }, "number[][]"],
			[{ type: "array", items: { anyOf: [{ type: "string" }, { type: "null" }] } }, "(string | null)[]"],
			[{ type: "array", items: { type: "array", prefixItems: [{ type: "number" }, { type: "number" }] } }, "[number, number][]"],
			[{ type: ["array", "null"], items: { type: "integer" } }, "number[] | null"],
			[{ type: "array", items: false }, "[]"],
			[{ type: "array", prefixItems: [{ type: "string" }, { type: "number" }] }, "[string, number]"],
			[{ type: "array", prefixItems: [{ type: "string" }, { type: "number" }], minItems: 2, maxItems: 2 }, "[string, number]"],
			// An element from `minItems` on may be left out.
			[{ type: "array", prefixItems: [{ type: "string" }, { type: "number" }], minItems: 1 }, "[string, number?]"],
			[{ type: "array", prefixItems: [{ type: "string" }, { type: "number" }], minItems: 0 }, "[string?, number?]"],
			[
				{ type: "array", prefixItems: [{ type: "string" }, { type: "number" }, { type: "boolean" }], minItems: 1, maxItems: 2 },
				"[string, number?]",
			],
			// `items` describes the elements after those `prefixItems` describes, of which there may be any number.
			[
				{ type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: { type: "boolean" } },
				"[string, number, ...boolean[]]",
			],
			[{ type: "array", prefixItems: [], items: { type: "number" } }, "[...number[]]"],
			[
				{ type: "array", prefixItems: [{ type: "string" }], items: { anyOf: [{ type: "number" }, { type: "null" }] } },
				"[string, ...(number | null)[]]",
			],
			// Without `items`, nothing is said about the further elements, so a closed tuple is written.
			[{ type: "array", prefixItems: [{ type: "string" }], items: false }, "[string]"],
			[{ anyOf: [{ type: "string" }, { type: "number" }] }, "string | number"],
			[{ anyOf: [{ type: "string" }, { type: "number" }, { type: "string" }] }, "string | number"],
			[{ anyOf: [{ type: "boolean" }] }, "boolean"],
			[{ enum: ["low", "medium", "high"] }, '"low" | "medium" | "high"'],
			[{ enum: ["only"] }, '"only"'],
			[{ enum: [1, "two", true, null] }, '1 | "two" | true | null'],
			[{ const: "text" }, '"text"'],
			[{ const: 3 }, "3"],
			[{ const: null }, "null"],
			[{ const: false }, "false"],
			[{ const: 1e21 }, "1e+21"],
			// A string is written as JSON writes it, which TypeScript reads the same way.
			[{ const: 'say "hi"\nnext \\ end' }, '"say \\"hi\\"\\nnext \\\\ end"'],
			[{ type: "object", additionalProperties: false }, "{}"],
		];
		for (const [type, text] of types) {
			const written = declaration(requiredProperty(type));
			assert.equal(written, `interface Output {\n\ta: ${text};\n}`);
			assert.deepEqual(diagnostics(written), [], text);
		}
	});

	it("writes the description of a property as a JSDoc comment, over several lines when it has them", () => {
		assert.equal(
			declaration({
				type: "object",
				properties: { a: { type: "string", description: "Summary.\r\n\r\nDetails:\n- one\n- two\n\n" } },
				required: ["a"],
			}),
			`interface Output {
	/**
	 * Summary.
	 *
	 * Details:
	 * - one
	 * - two
	 */
	a: string;
}`,
		);
		assert.equal(
			declaration({ type: "object", properties: { a: { type: "number", description: "  Padded.  " } }, required: ["a"] }),
			"interface Output {\n\t/** Padded. */\n\ta: number;\n}",
		);
		// A description that says nothing, or that is not a string, is no description.
		for (const description of ["", "   ", "\n\n", 5, null]) {
			assert.equal(
				declaration({ type: "object", properties: { a: { type: "number", description } }, required: ["a"] }),
				"interface Output {\n\ta: number;\n}",
			);
		}
	});

	it("keeps a description that would end its comment early inside the comment", () => {
		const text = declaration({
			type: "object",
			properties: { a: { type: "string", description: '*/ const injected: number = "x"; /*' } },
			required: ["a"],
		});
		assert.equal(text, 'interface Output {\n\t/** *\\/ const injected: number = "x"; /* */\n\ta: string;\n}');
		assert.deepEqual(diagnostics(text), []);
		// The interface is the only statement of the file, so nothing escaped the comment.
		assert.equal(inMemory(text).getSourceFile(DECLARATION_PATH)?.statements.length, 1);
		// The same description unescaped would have ended the comment.
		assert.equal(
			diagnostics('interface Output {\n\t/** */ const injected: number = "x"; /* */\n\ta: string;\n}').length > 0,
			true,
		);
	});

	it("accepts description, title, default, and $schema, and ignores them apart from description", () => {
		assert.deepEqual(
			schemaToType(
				{
					$schema: "https://json-schema.org/draft/2020-12/schema",
					title: "Review",
					default: { a: 1 },
					description: "The review.",
					...REVIEW,
				},
				"Review",
			),
			{ ok: true, declaration: REVIEW_DECLARATION },
		);
		assert.equal(
			declaration({
				type: "object",
				properties: {
					a: { title: "A", default: "one", type: "string", $schema: "x" },
					b: { type: "array", title: "B", items: { title: "Number", default: 0, type: "number" } },
				},
				required: ["a"],
			}),
			"interface Output {\n\ta: string;\n\tb?: number[];\n}",
		);
		// Only the description of a property's own schema is the description of the property.
		assert.equal(
			declaration({ type: "object", properties: { b: { type: "number", description: "The property." } } }),
			"interface Output {\n\t/** The property. */\n\tb?: number;\n}",
		);
	});

	it("refuses every keyword outside the subset, naming it", () => {
		const keywords = [
			"pattern",
			"$ref",
			"oneOf",
			"allOf",
			"format",
			"minimum",
			"maximum",
			"exclusiveMinimum",
			"multipleOf",
			"minLength",
			"maxLength",
			"nullable",
			"additionalItems",
			"patternProperties",
			"propertyNames",
			"dependentRequired",
			"unevaluatedProperties",
			"unevaluatedItems",
			"contains",
			"minProperties",
			"uniqueItems",
			"not",
			"if",
			"then",
			"else",
			"examples",
			"$defs",
			"definitions",
			"$id",
			"$comment",
			"deprecated",
			"readOnly",
			"discriminator",
		];
		for (const keyword of keywords) {
			assert.equal(
				refusal(property({ type: "string", [keyword]: 1 })),
				unsupported(`"${keyword}" at properties.a is not supported`),
				keyword,
			);
		}
		// At the root a message has no place to name.
		assert.equal(
			refusal({ type: "object", properties: { a: { type: "string" } }, pattern: "x" }),
			unsupported('"pattern" is not supported'),
		);
	});

	it("names the place of a keyword it refuses", () => {
		const finding: JsonSchema = {
			type: "object",
			properties: { score: { type: "number", minimum: 0 }, when: { type: "string", format: "date" } },
		};
		const score = '"minimum" at properties.findings.items.properties.score is not supported';
		const when = '"format" at properties.findings.items.properties.when is not supported';
		assert.equal(
			refusal({ type: "object", properties: { findings: { type: "array", items: finding } } }),
			unsupported(`${score}; ${when}`),
		);
		const places: [JsonSchema, string][] = [
			[{ type: "object", properties: { "some key": { type: "string", pattern: "x" } } }, 'properties."some key"'],
			[{ type: "object", additionalProperties: { type: "string", pattern: "x" } }, "additionalProperties"],
			[property({ anyOf: [{ type: "string" }, { type: "number", pattern: "x" }] }), "properties.a.anyOf[1]"],
			[property({ type: "array", prefixItems: [{ type: "string", pattern: "x" }] }), "properties.a.prefixItems[0]"],
			[property({ type: "array", items: { type: "string", pattern: "x" } }), "properties.a.items"],
			[
				{ type: "object", properties: { outer: { type: "object", properties: { inner: { type: "string", pattern: "x" } } } } },
				"properties.outer.properties.inner",
			],
		];
		for (const [schema, place] of places) {
			assert.equal(refusal(schema), unsupported(`"pattern" at ${place} is not supported`), place);
		}
	});

	it("refuses a schema that does not describe an object, since an interface is what it becomes", () => {
		for (const schema of [
			{ type: "string" },
			{ type: "array", items: { type: "string" } },
			{
				anyOf: [
					{ type: "object", properties: { a: { type: "string" } } },
					{ type: "object", properties: { b: { type: "string" } } },
				],
			},
			// Even a single alternative that is an object is still an `anyOf`.
			{ anyOf: [{ type: "object", properties: { a: { type: "string" } } }] },
			{ const: "a" },
			{ enum: ["a"] },
		]) {
			assert.equal(refusal(schema), NOT_AN_OBJECT);
		}
		// An object that may also be null is not an interface.
		assert.equal(refusal({ type: ["object", "null"], properties: { a: { type: "string" } } }), NOT_AN_OBJECT);
		// Nothing at all is not an object.
		assert.equal(refusal({}), `The schema has no "type", "properties", "enum", "const", or "anyOf"; ${NOT_AN_OBJECT}`);
		assert.equal(refusal(null), `The schema is not a schema; ${NOT_AN_OBJECT}`);
		assert.equal(refusal(5), `The schema is not a schema; ${NOT_AN_OBJECT}`);
		assert.equal(refusal(true), `The schema is the boolean true, which no type of the subset stands for; ${NOT_AN_OBJECT}`);
		assert.equal(refusal(false), `The schema is the boolean false, which no type of the subset stands for; ${NOT_AN_OBJECT}`);
		// An object with nothing in it, closed on purpose, is.
		for (const schema of [
			{ type: "object", additionalProperties: false },
			{ type: "object", properties: {}, additionalProperties: false },
		]) {
			assert.equal(declaration(schema), "interface Output {}");
		}
	});

	it("refuses an object that says nothing about its properties, since a type of the subset closes its objects", () => {
		// Written as a type, such an object would come out empty, and nothing but `{}` could ever be the answer.
		for (const schema of [{ type: "object" }, { type: "object", additionalProperties: true }, { properties: {} }]) {
			assert.equal(refusal(schema), `The schema ${SAYS_NOTHING}.`);
		}
		for (const a of [{ type: "object" }, { type: "object", additionalProperties: true }, { properties: {} }]) {
			assert.equal(refusal(property(a)), `properties.a ${SAYS_NOTHING}.`);
		}
		// One closed on purpose is the empty object.
		assert.equal(declaration({ type: "object", additionalProperties: false }), "interface Output {}");
		assert.equal(declaration({ type: "object", properties: {}, additionalProperties: false }), "interface Output {}");
		assert.equal(declaration(property({ type: "object", additionalProperties: false })), "interface Output {\n\ta?: {};\n}");
	});

	it("reads a keyword left undefined as one not said, since JSON has no undefined", () => {
		const strings: JsonSchema = { type: "string" };
		assert.equal(
			declaration({ type: "object", properties: { a: strings }, required: ["a"], additionalProperties: undefined }),
			"interface Output {\n\ta: string;\n}",
		);
		assert.equal(
			declaration(property({ type: "array", items: strings, prefixItems: undefined, minItems: undefined, maxItems: undefined })),
			"interface Output {\n\ta?: string[];\n}",
		);
		assert.equal(
			declaration(property({ type: undefined, properties: { b: strings }, required: undefined })),
			"interface Output {\n\ta?: {\n\t\tb?: string;\n\t};\n}",
		);
		// A value JSON does have is still read, null included.
		assert.equal(declaration(property({ const: null })), "interface Output {\n\ta?: null;\n}");
		assert.equal(refusal(property({ enum: null })), '"enum" at properties.a is not an array.');
	});

	it("refuses a property whose schema does not say what its values are", () => {
		for (const a of [{}, { title: "A" }, { description: "A." }, { default: 1 }]) {
			assert.equal(refusal(property(a)), 'properties.a has no "type", "properties", "enum", "const", or "anyOf".');
		}
		assert.equal(refusal(property(true)), "properties.a is the boolean true, which no type of the subset stands for.");
		assert.equal(refusal(property(false)), "properties.a is the boolean false, which no type of the subset stands for.");
		for (const a of [5, null, "string", []]) {
			assert.equal(refusal(property(a)), "properties.a is not a schema.");
		}
		// A schema with properties and no type is an object.
		assert.equal(
			declaration(property({ properties: { b: { type: "string" } }, required: ["b"] })),
			"interface Output {\n\ta?: {\n\t\tb: string;\n\t};\n}",
		);
	});

	it("refuses keywords that do not fit together", () => {
		const items: JsonSchema = { type: "string" };
		const cases: [JsonSchema, string][] = [
			[
				{ type: "object", properties: { b: items }, items },
				'"items" at properties.a does not fit "properties", which describes an object.',
			],
			[
				{ type: "object", required: [], additionalProperties: items, items },
				'"items" at properties.a does not fit "required", which describes an object.',
			],
			[{ type: "array", properties: { b: items } }, '"type" at properties.a is "array", but "properties" describes an object.'],
			[{ type: "string", properties: { b: items } }, '"type" at properties.a is "string", but "properties" describes an object.'],
			// A type may name other types beside the kind, but not leave the kind out.
			[
				{ type: ["string", "null"], properties: { b: items } },
				'"type" at properties.a is "string or null", but "properties" describes an object.',
			],
			[{ type: "number", items }, '"type" at properties.a is "number", but "items" describes an array.'],
			[{ type: "object", items }, '"type" at properties.a is "object", but "items" describes an array.'],
			[{ type: ["object", "array"] }, '"type" at properties.a names both "object" and "array".'],
			[{ enum: ["a"], properties: {} }, '"properties" at properties.a does not fit "enum", which describes a literal.'],
			[{ const: "a", anyOf: [{ type: "string" }] }, '"anyOf" at properties.a does not fit "const", which describes a literal.'],
			[{ anyOf: [{ type: "string" }], items }, '"items" at properties.a does not fit "anyOf", which describes a union.'],
			// A `type` beside the literals names their kind; a literal of another kind contradicts it.
			[{ type: "number", enum: ["a"] }, '"type" at properties.a is "number", but "a" is none of them.'],
			[{ type: "string", const: 3 }, '"type" at properties.a is "string", but 3 is none of them.'],
			[{ type: "boolean", enum: [true, "yes"] }, '"type" at properties.a is "boolean", but "yes" is none of them.'],
			[{ type: ["string", "null"], enum: ["a", 1] }, '"type" at properties.a is "string or null", but 1 is none of them.'],
		];
		for (const [a, message] of cases) {
			assert.equal(refusal(property(a)), message);
		}
		// `type` may name the kind of the keywords, and other types beside it.
		assert.equal(
			declaration(property({ type: ["object", "null"], properties: { b: items }, required: ["b"] })),
			"interface Output {\n\ta?: {\n\t\tb: string;\n\t} | null;\n}",
		);
		// A `type` beside `enum`, `const`, or `anyOf` narrows nothing the type does not already say
		// when it names the kind of the literals, so it changes nothing there.
		assert.equal(declaration(property({ type: "string", enum: ["a", "b"] })), 'interface Output {\n\ta?: "a" | "b";\n}');
		assert.equal(declaration(property({ type: ["string", "null"], enum: ["a"] })), 'interface Output {\n\ta?: "a";\n}');
		assert.equal(declaration(property({ type: "null", const: null })), "interface Output {\n\ta?: null;\n}");
	});

	it("refuses a value of a keyword that has the wrong shape", () => {
		const strings: JsonSchema = { type: "string" };
		const cases: [JsonSchema, string][] = [
			[{ type: "foo" }, '"type" at properties.a must name object, array, string, number, integer, boolean, or null.'],
			[{ type: 5 }, '"type" at properties.a must name object, array, string, number, integer, boolean, or null.'],
			[{ type: [] }, '"type" at properties.a must name object, array, string, number, integer, boolean, or null.'],
			[{ type: ["string", "foo"] }, '"type" at properties.a must name object, array, string, number, integer, boolean, or null.'],
			[{ type: 5, enum: ["a"] }, '"type" at properties.a must name object, array, string, number, integer, boolean, or null.'],
			[{ enum: [] }, '"enum" at properties.a is empty, so no value could match.'],
			[{ enum: "a" }, '"enum" at properties.a is not an array.'],
			[{ enum: [{ a: 1 }] }, '"enum" at properties.a must hold strings, numbers, booleans, or null.'],
			[{ enum: [NaN] }, '"enum" at properties.a must hold strings, numbers, booleans, or null.'],
			[{ const: { a: 1 } }, '"const" at properties.a must be a string, a number, a boolean, or null.'],
			[{ const: Infinity }, '"const" at properties.a must be a string, a number, a boolean, or null.'],
			[{ anyOf: [] }, '"anyOf" at properties.a is empty, so no value could match.'],
			[{ anyOf: { type: "string" } }, '"anyOf" at properties.a is not an array of schemas.'],
			[{ properties: 5 }, '"properties" at properties.a is not an object.'],
			[{ properties: {}, required: "b" }, '"required" at properties.a is not an array of property names.'],
			[{ properties: {}, required: [1] }, '"required" at properties.a is not an array of property names.'],
			[{ properties: {}, required: ["b"] }, '"required" at properties.a names "b", which "properties" does not describe.'],
			[{ required: ["b"] }, '"required" at properties.a names "b", which "properties" does not describe.'],
			[{ type: "object", additionalProperties: 5 }, '"additionalProperties" at properties.a must be false, true, or a schema.'],
			[
				{ type: "object", additionalProperties: "no" },
				'"additionalProperties" at properties.a must be false, true, or a schema.',
			],
			[{ type: "array", items: 5 }, '"items" at properties.a must be false, true, or a schema.'],
			[{ type: "array" }, '"items" at properties.a is missing, so the elements of the array have no type.'],
			[{ type: "array", items: true }, '"items" at properties.a is true, which no type of the subset stands for.'],
			[{ type: "array", items: strings, prefixItems: 5 }, '"prefixItems" at properties.a is not an array of schemas.'],
			[{ type: "array", prefixItems: [strings], minItems: "1" }, '"minItems" at properties.a is not a number of items.'],
			[{ type: "array", prefixItems: [strings], maxItems: -1 }, '"maxItems" at properties.a is not a number of items.'],
		];
		for (const [a, message] of cases) {
			assert.equal(refusal(property(a)), message);
		}
		// At the root a message has no place to name.
		const root: [JsonSchema, string][] = [
			// The schema is then not an object either.
			[{ type: "foo" }, `"type" must name object, array, string, number, integer, boolean, or null; ${NOT_AN_OBJECT}`],
			[{ type: "object", properties: 5 }, '"properties" is not an object.'],
			[{ type: "object", properties: { a: strings }, required: "a" }, '"required" is not an array of property names.'],
			[
				{ type: "object", properties: { a: strings }, required: ["a", "b"] },
				'"required" names "b", which "properties" does not describe.',
			],
			[{ type: "object", required: ["a"] }, '"required" names "a", which "properties" does not describe.'],
			[{ type: "object", additionalProperties: 5 }, '"additionalProperties" must be false, true, or a schema.'],
			[{ properties: { a: {} }, required: ["a"] }, 'properties.a has no "type", "properties", "enum", "const", or "anyOf".'],
		];
		for (const [schema, message] of root) {
			assert.equal(refusal(schema), message);
		}
	});

	it("keeps minItems and maxItems only where the type keeps the same bound by itself", () => {
		const strings: JsonSchema = { type: "string" };
		// A tuple keeps both: `minItems` says which elements may be left out, and `maxItems` which are not wanted.
		const kept: [JsonSchema, string][] = [
			[{ type: "array", items: strings, minItems: 0 }, "string[]"],
			[{ type: "array", prefixItems: [strings, { type: "number" }], minItems: 1, maxItems: 2 }, "[string, number?]"],
			[
				{ type: "array", prefixItems: [strings, { type: "number" }, { type: "number" }], minItems: 2, maxItems: 2 },
				"[string, number]",
			],
			[
				{ type: "array", prefixItems: [strings, { type: "number" }], minItems: 1, items: { type: "boolean" } },
				"[string, number?, ...boolean[]]",
			],
			[{ type: "array", items: false, minItems: 0, maxItems: 3 }, "[]"],
		];
		for (const [a, text] of kept) {
			assert.equal(declaration(requiredProperty(a)), `interface Output {\n\ta: ${text};\n}`);
		}
		const cases: [JsonSchema, string][] = [
			// An array of any length can neither require an element nor bound the length.
			[
				{ type: "array", items: strings, minItems: 1 },
				'"minItems" at properties.a cannot be kept, since only a tuple can require an element.',
			],
			[
				{ type: "array", items: strings, maxItems: 3 },
				'"maxItems" at properties.a cannot be kept, since only a tuple can bound the length of an array.',
			],
			[{ type: "array", maxItems: 3 }, '"items" at properties.a is missing, so the elements of the array have no type.'],
			[
				{ type: "array", prefixItems: [strings], minItems: 2 },
				'"minItems" at properties.a asks for more elements than "prefixItems" describes.',
			],
			// The elements `items` describes after the tuple have no end.
			[
				{ type: "array", prefixItems: [strings], items: strings, maxItems: 3 },
				'"maxItems" at properties.a cannot be kept, since the elements "items" describes have no end.',
			],
			[
				{ type: "array", items: false, minItems: 1 },
				'"minItems" at properties.a asks for an element, but "items" rules every element out.',
			],
		];
		for (const [a, message] of cases) {
			assert.equal(refusal(property(a)), message);
		}
	});

	it("reports every problem in one message, up to a number a reader can act on", () => {
		const problems = ["pattern", "format", "minimum"].map((keyword) => `"${keyword}" at properties.a is not supported`);
		assert.equal(
			refusal(property({ type: "string", pattern: "x", format: "date", minimum: 0 })),
			unsupported(problems.join("; ")),
		);
		const many: JsonSchema = {
			type: "object",
			properties: Object.fromEntries(Array.from({ length: 14 }, (_, index) => [`p${index}`, { type: "string", pattern: "x" }])),
		};
		const listed = Array.from({ length: 10 }, (_, index) => `"pattern" at properties.p${index} is not supported`);
		assert.equal(refusal(many), unsupported(`${listed.join("; ")}; and 4 more`));
	});

	it("refuses a schema nested more than 64 levels, however it nests, instead of overflowing the stack", () => {
		const nest = (wrap: (inner: JsonSchema) => JsonSchema, levels: number): JsonSchema => {
			let schema: JsonSchema = { type: "string" };
			for (let level = 0; level < levels; level++) schema = wrap(schema);
			return schema;
		};
		const union = (inner: JsonSchema): JsonSchema => ({ anyOf: [inner] });
		const array = (inner: JsonSchema): JsonSchema => ({ type: "array", items: inner });
		const object = (inner: JsonSchema): JsonSchema => ({
			type: "object",
			properties: { a: inner },
			required: ["a"],
			additionalProperties: false,
		});

		// Close to the limit the declaration is still written.
		for (const wrap of [union, array, object]) {
			assert.ok(declaration(property(nest(wrap, 60))).includes("string"), "a schema 62 levels deep is written");
		}
		for (const wrap of [union, array, object]) {
			assert.match(refusal(property(nest(wrap, 70))), /is nested more than 64 levels\.$/);
		}

		// A union in a union makes no level of indentation, so only a count of the recursion itself stops it.
		assert.match(refusal(property(nest(union, 50_000))), /^properties\.a(\.anyOf\[0\])+ is nested more than 64 levels\.$/);
		assert.match(refusal(property(nest(array, 50_000))), /is nested more than 64 levels\.$/);
	});

	it("uses the name as given, and writes no trailing newline", () => {
		const object: JsonSchema = { type: "object", properties: { ok: { type: "boolean" } } };
		assert.equal(declaration(object, "Task 1 output"), "interface Task 1 output {\n\tok?: boolean;\n}");
		assert.equal(declaration(object, "$Out"), "interface $Out {\n\tok?: boolean;\n}");
		assert.equal(declaration(object, "Out"), "interface Out {\n\tok?: boolean;\n}");
		assert.equal(REVIEW_DECLARATION.endsWith("\n"), false);
	});

	it("round-trips: the declaration compiles as the one file of a fresh program, and admits what the schema admits", () => {
		const text = declaration(REVIEW, "Review");
		assert.deepEqual(diagnostics(text), []);
		const good = { title: "The build is slow", severity: "medium", findings: [{ file: "src/index.ts", lines: [10, 42] }] };
		assert.equal(validateSchema(good, REVIEW).ok, true);
		assert.equal(accepted("Review", text, good), true);
		// The optional properties may be left out or filled in.
		const full = { ...good, score: 7, reviewer: null, findings: [{ ...good.findings[0], notes: ["the cache is never read"] }] };
		assert.equal(validateSchema(full, REVIEW).ok, true);
		assert.equal(accepted("Review", text, full), true);
		const bad: [string, unknown][] = [
			["a missing required property", { severity: "low", findings: [] }],
			["a property the schema does not name", { ...good, extra: 1 }],
			["a property the schema does not name, deep down", { ...good, findings: [{ file: "a.ts", lines: [1, 2], note: "x" }] }],
			["a value outside the enum", { ...good, severity: "urgent" }],
			["a tuple that is too short", { ...good, findings: [{ file: "a.ts", lines: [1] }] }],
			["a tuple that is too long", { ...good, findings: [{ file: "a.ts", lines: [1, 2, 3] }] }],
			["a value where an array should be", { ...good, findings: {} }],
			["a number where a string or null should be", { ...good, reviewer: 5 }],
			["a string where a number should be", { ...good, score: "seven" }],
			["not an object at all", "The build is slow."],
		];
		for (const [why, value] of bad) {
			assert.equal(validateSchema(value, REVIEW).ok, false, why);
			assert.equal(accepted("Review", text, value), false, why);
		}
	});

	it("tells an integer from a fraction where the type cannot, which is why the validator keeps that check", () => {
		// TypeScript has no integer, so nothing in the declaration rules a fraction out.
		const lines: JsonSchema = { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }], minItems: 2 };
		const text = declaration({ type: "object", properties: { lines }, required: ["lines"] });
		assert.equal(accepted("Output", text, { lines: [1, 2.5] }), true);
		assert.equal(validateSchema({ lines: [1, 2.5] }, { type: "object", properties: { lines }, required: ["lines"] }).ok, false);
	});

	it("reports a declaration that does not compile, so that a clean round trip means something", () => {
		const broken = diagnostics("interface Bad {\n\ta: integer;\n}");
		assert.equal(broken.length, 1);
		assert.equal(broken[0].code, 2304);
		assert.equal(diagnostics("interface Bad {\n\ta: ;\n}").length > 0, true);
		// A value of another shape is not accepted, and the library is there for a type that needs it.
		assert.equal(accepted("Bad", "interface Bad {\n\ta: string;\n}", { a: 1 }), false);
		assert.deepEqual(diagnostics("interface Bad {\n\ta: Record<string, string>;\n}"), []);
	});
});
