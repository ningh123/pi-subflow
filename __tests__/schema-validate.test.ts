import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { JsonSchema, ValidationResult } from "../compiler/schema.ts";
import { validateSchema } from "../compiler/schema-validate.ts";

/** A review: an object with an enum, an array of objects, a tuple, and a nested array. */
const REVIEW: JsonSchema = {
	type: "object",
	properties: {
		title: { type: "string" },
		severity: { type: "string", enum: ["low", "medium", "high"] },
		findings: {
			type: "array",
			items: {
				type: "object",
				properties: {
					file: { type: "string" },
					lines: { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }], minItems: 2, items: false },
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

/** A review that matches REVIEW, down to the property it may leave out. */
const REVIEW_VALUE = {
	title: "The build is slow",
	severity: "medium",
	findings: [{ file: "src/index.ts", lines: [10, 42], notes: ["the cache is never read"] }],
};

/** A value that may be a string or a number. */
const STRING_OR_NUMBER: JsonSchema = { anyOf: [{ type: "string" }, { type: "number" }] };

/** The failure the validator is expected to report: the place of the value and what was expected of it. */
function rejected(path: string, expected: string, found: string): ValidationResult {
	return { ok: false, path, message: `expected ${expected}; found ${found}` };
}

/** A schema of the root as a boolean, which JSON Schema allows although the type of a schema is an object. */
function booleanSchema(value: boolean): JsonSchema {
	return value as unknown as JsonSchema;
}

/** One shape of a union of objects that `kind` tells apart: `kind` and every other property are required. */
function shape(kind: string, rest: Record<string, JsonSchema>): JsonSchema {
	return {
		type: "object",
		properties: { kind: { const: kind }, ...rest },
		required: ["kind", ...Object.keys(rest)],
		additionalProperties: false,
	};
}

describe("validateSchema", () => {
	it("accepts a value for an object with nested arrays and a tuple", () => {
		assert.deepEqual(validateSchema(REVIEW_VALUE, REVIEW), { ok: true });
		// `notes` is not required, and a finding without it still matches.
		assert.deepEqual(validateSchema({ ...REVIEW_VALUE, findings: [{ file: "src/index.ts", lines: [1, 2] }] }, REVIEW), {
			ok: true,
		});
		assert.deepEqual(validateSchema({ ...REVIEW_VALUE, findings: [] }, REVIEW), { ok: true });
		assert.deepEqual(validateSchema([1, { a: null }], {}), { ok: true });
	});

	it("names the type it expected and what it found for a value of another type", () => {
		const cases: [unknown, string, string][] = [
			[5, "string", "5"],
			["3", "number", '"3"'],
			["true", "boolean", '"true"'],
			[0, "null", "0"],
			[null, "object", "null"],
			[[], "object", "array"],
			[{}, "array", "object"],
			["one", "array", '"one"'],
			[false, "integer", "false"],
		];
		for (const [value, type, found] of cases) {
			assert.deepEqual(validateSchema(value, { type }), rejected("", type, found));
		}
		assert.deepEqual(validateSchema("one", { type: "string" }), { ok: true });
		assert.deepEqual(validateSchema(5, { type: "object" }), rejected("", "object", "5"));
	});

	it("reports a property of the wrong type at the place of the property", () => {
		assert.deepEqual(validateSchema({ ...REVIEW_VALUE, title: 5 }, REVIEW), rejected("title", "string", "5"));
		// A value of another type is reported as that type first, since the enum only names strings.
		assert.deepEqual(validateSchema({ ...REVIEW_VALUE, severity: 2 }, REVIEW), rejected("severity", "string", "2"));
		assert.deepEqual(
			validateSchema({ ...REVIEW_VALUE, severity: "critical" }, REVIEW),
			rejected("severity", "one of low, medium, high", '"critical"'),
		);
		assert.deepEqual(validateSchema({ ...REVIEW_VALUE, findings: {} }, REVIEW), rejected("findings", "array", "object"));
		const finding = { file: "src/index.ts", lines: ["10", 42], notes: ["one", 2] };
		assert.deepEqual(
			validateSchema({ ...REVIEW_VALUE, findings: [finding] }, REVIEW),
			rejected("findings[0].lines[0]", "integer", '"10"'),
		);
		assert.deepEqual(
			validateSchema({ ...REVIEW_VALUE, findings: [{ ...finding, lines: [10, 42] }] }, REVIEW),
			rejected("findings[0].notes[1]", "string", "2"),
		);
	});

	it("reports a missing property where it should have stood, with what was expected of it", () => {
		const { title, ...withoutTitle } = REVIEW_VALUE;
		const { severity, ...withoutSeverity } = REVIEW_VALUE;
		assert.deepEqual(validateSchema(withoutTitle, REVIEW), rejected("title", "string", "nothing"));
		assert.deepEqual(validateSchema(withoutSeverity, REVIEW), rejected("severity", "one of low, medium, high", "nothing"));
		assert.deepEqual(
			validateSchema({ ...REVIEW_VALUE, findings: [{ lines: [10, 42] }] }, REVIEW),
			rejected("findings[0].file", "string", "nothing"),
		);
		assert.deepEqual(
			validateSchema({ ...REVIEW_VALUE, findings: [{ file: "src/index.ts" }] }, REVIEW),
			rejected("findings[0].lines", "array", "nothing"),
		);
		// A name `properties` does not describe is only known to be needed.
		assert.deepEqual(validateSchema({}, { type: "object", required: ["a"] }), rejected("a", "a value", "nothing"));
	});

	it("reports a property that additionalProperties does not allow where it stands", () => {
		assert.deepEqual(validateSchema({ ...REVIEW_VALUE, extra: 1 }, REVIEW), rejected("extra", "nothing", "1"));
		assert.deepEqual(
			validateSchema({ ...REVIEW_VALUE, findings: [{ file: "a.ts", lines: [1, 2], note: "x" }] }, REVIEW),
			rejected("findings[0].note", "nothing", '"x"'),
		);
		assert.deepEqual(validateSchema({ a: 1 }, { type: "object", additionalProperties: false }), rejected("a", "nothing", "1"));
		// Without additionalProperties, a property the schema does not name is not checked.
		assert.deepEqual(validateSchema({ a: "one", extra: [1] }, { type: "object", properties: { a: { type: "string" } } }), {
			ok: true,
		});
	});

	it("checks a property the schema does not name against additionalProperties when it is a schema", () => {
		const keyed: JsonSchema = { type: "object", properties: { a: { type: "number" } }, additionalProperties: { type: "string" } };
		assert.deepEqual(validateSchema({ a: 1, b: "one" }, keyed), { ok: true });
		assert.deepEqual(validateSchema({ b: "one" }, keyed), { ok: true });
		assert.deepEqual(validateSchema({ a: 1, b: 2 }, keyed), rejected("b", "string", "2"));
		// A property the schema names is held to its own schema, whatever additionalProperties says.
		assert.deepEqual(validateSchema({ a: "one" }, keyed), rejected("a", "number", '"one"'));
		const nested: JsonSchema = {
			type: "object",
			properties: {
				tags: {
					type: "object",
					additionalProperties: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
				},
			},
			required: ["tags"],
		};
		assert.deepEqual(validateSchema({ tags: { cache: { v: "miss" } } }, nested), { ok: true });
		assert.deepEqual(validateSchema({ tags: { cache: { v: 1 } } }, nested), rejected("tags.cache.v", "string", "1"));
		assert.deepEqual(validateSchema({ tags: { cache: {} } }, nested), rejected("tags.cache.v", "string", "nothing"));
		assert.deepEqual(validateSchema({ a: "one", anything: [1] }, { type: "object", additionalProperties: true }), { ok: true });
	});

	it("reports an element of the root array as [0], and of a nested array by its index", () => {
		const strings: JsonSchema = { type: "array", items: { type: "string" } };
		assert.deepEqual(validateSchema(["one"], strings), { ok: true });
		assert.deepEqual(validateSchema([1], strings), rejected("[0]", "string", "1"));
		assert.deepEqual(validateSchema(["one", 2], strings), rejected("[1]", "string", "2"));
		assert.deepEqual(validateSchema([[], 5], { type: "array", items: strings }), rejected("[1]", "array", "5"));
		assert.deepEqual(
			validateSchema([{ a: 1 }], { type: "array", items: { type: "object", properties: { a: { type: "string" } } } }),
			rejected("[0].a", "string", "1"),
		);
	});

	it("reports the length of a tuple, and an element beyond it where it stands", () => {
		const pair: JsonSchema = { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], minItems: 2, items: false };
		assert.deepEqual(validateSchema(["one", 1], pair), { ok: true });
		assert.deepEqual(validateSchema(["one"], pair), rejected("", "at least 2 items", "1 item"));
		assert.deepEqual(validateSchema([], pair), rejected("", "at least 2 items", "0 items"));
		assert.deepEqual(validateSchema(["one", 1, true], pair), rejected("[2]", "nothing", "true"));
		assert.deepEqual(
			validateSchema(["one", 1, true], { type: "array", maxItems: 2 }),
			rejected("", "at most 2 items", "3 items"),
		);
		// Without `items`, the elements beyond the prefix are not described, so they are not checked.
		const open: JsonSchema = { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] };
		assert.deepEqual(validateSchema(["one", 1, true], open), { ok: true });
		assert.deepEqual(validateSchema(["one", "two"], open), rejected("[1]", "number", '"two"'));
		const rest: JsonSchema = { ...open, items: { type: "boolean" } };
		assert.deepEqual(validateSchema(["one", 1, true, false], rest), { ok: true });
		assert.deepEqual(validateSchema(["one", 1, "three"], rest), rejected("[2]", "boolean", '"three"'));
	});

	it("accepts an integer, and rejects a fraction, NaN, and a numeric string", () => {
		for (const value of [0, -7, 1e21, -0]) {
			assert.deepEqual(validateSchema(value, { type: "integer" }), { ok: true });
		}
		assert.deepEqual(validateSchema(1.5, { type: "integer" }), rejected("", "integer", "1.5"));
		assert.deepEqual(validateSchema(NaN, { type: "integer" }), rejected("", "integer", "NaN"));
		assert.deepEqual(validateSchema(Infinity, { type: "integer" }), rejected("", "integer", "Infinity"));
		assert.deepEqual(validateSchema("3", { type: "integer" }), rejected("", "integer", '"3"'));
		assert.deepEqual(validateSchema(1.5, { type: "number" }), { ok: true });
		assert.deepEqual(validateSchema(1.5, { type: ["integer", "number"] }), { ok: true });
	});

	it("reports a value outside an enum with the values it expected", () => {
		const severity: JsonSchema = { type: "string", enum: ["low", "medium", "high"] };
		assert.deepEqual(validateSchema("high", severity), { ok: true });
		assert.deepEqual(validateSchema("urgent", severity), rejected("", "one of low, medium, high", '"urgent"'));
		assert.deepEqual(validateSchema(4, { enum: [1, 2, 3] }), rejected("", "one of 1, 2, 3", "4"));
		// A string that is not a word, or that JSON would read as another value, is quoted.
		const words = { enum: ["in progress", "true", "null", "1", "done"] } satisfies JsonSchema;
		assert.deepEqual(validateSchema("yes", words), rejected("", 'one of "in progress", "true", "null", "1", done', '"yes"'));
		assert.deepEqual(validateSchema("no", { enum: ["yes"] }), rejected("", "yes", '"no"'));
		assert.deepEqual(validateSchema([1, 2], { enum: [[1, 2], [3]] }), { ok: true });
	});

	it("compares const as a JSON value, also when it is null or false", () => {
		assert.deepEqual(validateSchema("high", { type: "string", const: "high" }), { ok: true });
		assert.deepEqual(validateSchema("low", { type: "string", const: "high" }), rejected("", "high", '"low"'));
		assert.deepEqual(validateSchema(null, { const: null }), { ok: true });
		assert.deepEqual(validateSchema(0, { const: null }), rejected("", "null", "0"));
		assert.deepEqual(validateSchema(true, { const: false }), rejected("", "false", "true"));
		assert.deepEqual(validateSchema(4, { const: 3 }), rejected("", "3", "4"));
		assert.deepEqual(validateSchema("x", { const: "in progress" }), rejected("", '"in progress"', '"x"'));
		assert.deepEqual(validateSchema({ a: [1, 2] }, { const: { a: [1, 2] } }), { ok: true });
		assert.deepEqual(validateSchema({ a: [1, 3] }, { const: { a: [1, 2] } }), rejected("", '{"a":[1,2]}', "object"));
	});

	it("accepts a value that matches one branch of an anyOf", () => {
		assert.deepEqual(validateSchema("one", STRING_OR_NUMBER), { ok: true });
		assert.deepEqual(validateSchema(5, STRING_OR_NUMBER), { ok: true });
		assert.deepEqual(validateSchema(["one", 5], { type: "array", items: STRING_OR_NUMBER }), { ok: true });
		assert.deepEqual(validateSchema({ a: 5 }, { type: "object", properties: { a: STRING_OR_NUMBER }, required: ["a"] }), {
			ok: true,
		});
		assert.deepEqual(validateSchema(5, { anyOf: [false, { type: "number" }] }), { ok: true });
	});

	it("reports the branch of an anyOf that got furthest", () => {
		const objects: JsonSchema = {
			anyOf: [
				{ type: "object", properties: { a: { type: "string" } }, required: ["a"] },
				{
					type: "object",
					properties: { a: { type: "object", properties: { b: { type: "string" } }, required: ["b"] } },
					required: ["a"],
				},
			],
		};
		assert.deepEqual(validateSchema({ a: "one" }, objects), { ok: true });
		assert.deepEqual(validateSchema({ a: { b: "one" } }, objects), { ok: true });
		// The second branch got as far as `a.b`; the first only as far as `a`.
		assert.deepEqual(validateSchema({ a: { b: 1 } }, objects), rejected("a.b", "string", "1"));
		assert.deepEqual(validateSchema({ a: {} }, objects), rejected("a.b", "string", "nothing"));
		assert.deepEqual(
			validateSchema([5, true], { type: "array", items: STRING_OR_NUMBER }),
			rejected("[1]", "string or number", "true"),
		);
	});

	it("sums up an anyOf in one line when no branch matched anything", () => {
		assert.deepEqual(validateSchema(true, STRING_OR_NUMBER), rejected("", "string or number", "true"));
		assert.deepEqual(
			validateSchema(null, { anyOf: [{ type: "string" }, { enum: ["x", "y"] }] }),
			rejected("", "string or (one of x, y)", "null"),
		);
		assert.deepEqual(
			validateSchema(true, { anyOf: [{ anyOf: [{ type: "string" }, { type: "number" }] }, { type: "boolean", enum: [false] }] }),
			rejected("", "(string or number) or false", "true"),
		);
		// A branch is summed up by all it asks for, not only by the type the value lacked.
		assert.deepEqual(
			validateSchema(true, { anyOf: [{ type: "string", enum: ["x", "y"] }, { type: "number" }] }),
			rejected("", "(one of x, y) or number", "true"),
		);
		// Two branches of one type are named once.
		assert.deepEqual(validateSchema(5, { anyOf: [shape("a", {}), shape("b", {})] }), rejected("", "object", "5"));
		// A branch that got past the value itself is reported even when another did not.
		assert.deepEqual(
			validateSchema({ kind: "c" }, { anyOf: [{ type: "string" }, shape("a", {})] }),
			rejected("kind", "a", '"c"'),
		);
	});

	it("names what each branch asks of the value when the branches of an anyOf got equally far", () => {
		const sameShape: JsonSchema = {
			anyOf: [
				{ type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false },
				{ type: "object", properties: { a: { type: "number" } }, required: ["a"], additionalProperties: false },
			],
		};
		assert.deepEqual(validateSchema({ a: "one" }, sameShape), { ok: true });
		assert.deepEqual(validateSchema({ a: true }, sameShape), rejected("a", "string or number", "true"));
		assert.deepEqual(validateSchema({}, sameShape), rejected("a", "string or number", "nothing"));
		assert.deepEqual(
			validateSchema({ kind: "c" }, { anyOf: [shape("a", { x: { type: "string" } }), shape("b", {})] }),
			rejected("kind", "a or b", '"c"'),
		);
	});

	it("reports the branch of an anyOf that the value matched more of, whatever the order of the branches", () => {
		const byA = shape("a", { x: { type: "string" } });
		const byB = shape("b", { y: { type: "string" } });
		for (const branches of [
			[byA, byB],
			[byB, byA],
		]) {
			const union: JsonSchema = { anyOf: branches };
			assert.deepEqual(validateSchema({ kind: "a", x: "one" }, union), { ok: true });
			assert.deepEqual(validateSchema({ kind: "a", x: 1 }, union), rejected("x", "string", "1"));
			assert.deepEqual(validateSchema({ kind: "a" }, union), rejected("x", "string", "nothing"));
			assert.deepEqual(validateSchema({ kind: "b", y: 1, z: 1 }, union), rejected("y", "string", "1"));
		}
	});

	it("rejects every value for an anyOf without an alternative", () => {
		assert.deepEqual(validateSchema(1, { anyOf: [] }), rejected("", "nothing", "1"));
		// The alternative is only read where the property stands.
		const empty: JsonSchema = { type: "object", properties: { a: { anyOf: [] } } };
		assert.deepEqual(validateSchema({}, empty), { ok: true });
		assert.deepEqual(validateSchema({ a: "one" }, empty), rejected("a", "nothing", '"one"'));
	});

	it("accepts everything for the boolean true and rejects everything for the boolean false", () => {
		assert.deepEqual(validateSchema(1, booleanSchema(true)), { ok: true });
		assert.deepEqual(validateSchema(1, booleanSchema(false)), rejected("", "nothing", "1"));
		assert.deepEqual(validateSchema([1, 2], { type: "array", items: true }), { ok: true });
		assert.deepEqual(validateSchema([1, 2], { type: "array", items: false }), rejected("[0]", "nothing", "1"));
		assert.deepEqual(validateSchema({ a: 1 }, { type: "object", properties: { a: false } }), rejected("a", "nothing", "1"));
		assert.deepEqual(validateSchema({ a: 1 }, { type: "object", additionalProperties: false }), rejected("a", "nothing", "1"));
	});

	it("reads a schema without a type but with properties as an object", () => {
		const object: JsonSchema = { properties: { a: { type: "string" } } };
		assert.deepEqual(validateSchema({ a: "one" }, object), { ok: true });
		assert.deepEqual(validateSchema(5, object), rejected("", "object", "5"));
		assert.deepEqual(validateSchema({ a: 1 }, object), rejected("a", "string", "1"));
		assert.deepEqual(validateSchema(5, { properties: { a: { type: "string" } } }), rejected("", "object", "5"));
	});

	it("accepts a list of types", () => {
		const nullable: JsonSchema = { type: ["string", "null"] };
		assert.deepEqual(validateSchema("one", nullable), { ok: true });
		assert.deepEqual(validateSchema(null, nullable), { ok: true });
		assert.deepEqual(validateSchema(3, nullable), rejected("", "string or null", "3"));
		assert.deepEqual(validateSchema({ a: null }, { type: "object", properties: { a: nullable }, required: ["a"] }), { ok: true });
	});

	it("quotes a name that is not an identifier in the place of a value", () => {
		const keyed: JsonSchema = { type: "object", properties: { "some key": { type: "string" }, "a.b": { type: "number" } } };
		assert.deepEqual(validateSchema({ "some key": 1 }, keyed), rejected('["some key"]', "string", "1"));
		assert.deepEqual(validateSchema({ "some key": "one", "a.b": "two" }, keyed), rejected('["a.b"]', "number", '"two"'));
		const element: JsonSchema = { type: "array", items: { type: "object", properties: { "some key": { type: "string" } } } };
		assert.deepEqual(validateSchema([{}, { "some key": 1 }], element), rejected('[1]["some key"]', "string", "1"));
		// A name that is an identifier joins with a dot, even one every object has.
		assert.deepEqual(
			validateSchema({ some_key: 1 }, { type: "object", properties: { some_key: { type: "string" } } }),
			rejected("some_key", "string", "1"),
		);
	});

	it("reports the first failure in reading order", () => {
		assert.deepEqual(validateSchema({ ...REVIEW_VALUE, title: 1, severity: 2 }, REVIEW), rejected("title", "string", "1"));
		// A property of the wrong type comes before a missing one, and both before a property that should not be there.
		assert.deepEqual(validateSchema({ title: 1, extra: 2 }, REVIEW), rejected("title", "string", "1"));
		assert.deepEqual(validateSchema({ extra: 2 }, REVIEW), rejected("title", "string", "nothing"));
	});

	it("keeps a message to a length a log can hold", () => {
		const number: JsonSchema = { type: "number" };
		// The hundred characters include both quotes and the mark of the cut.
		assert.deepEqual(validateSchema("x".repeat(98), number), rejected("", "number", `"${"x".repeat(98)}"`));
		assert.deepEqual(validateSchema("x".repeat(99), number), rejected("", "number", `"${"x".repeat(97)}…"`));
		// The mark of the cut stays between the two halves of a surrogate pair.
		assert.deepEqual(validateSchema("\u{1F600}".repeat(80), number), rejected("", "number", `"${"\u{1F600}".repeat(48)}…"`));
		const values = Array.from({ length: 25 }, (_, index) => `v${index}`);
		assert.deepEqual(validateSchema("zz", { enum: values }), rejected("", `one of ${values.slice(0, 20).join(", ")}, …`, '"zz"'));
	});

	it("treats a node that is not a schema as false, so that a broken schema lets nothing through", () => {
		assert.deepEqual(validateSchema([1], { type: "array", items: 5 }), rejected("[0]", "nothing", "1"));
		assert.deepEqual(validateSchema({ a: 1 }, { type: "object", properties: { a: null } }), rejected("a", "nothing", "1"));
		assert.deepEqual(validateSchema({ a: 1 }, { type: "object", additionalProperties: 0 }), rejected("a", "nothing", "1"));
		assert.deepEqual(validateSchema("one", { anyOf: [5] }), rejected("", "nothing", '"one"'));
	});

	it("ignores a keyword of another shape, as JSON Schema does, and keeps checking the rest", () => {
		assert.deepEqual(
			validateSchema({ a: 1 }, { type: "object", required: "a", properties: { a: { type: "string" } } }),
			rejected("a", "string", "1"),
		);
		assert.deepEqual(validateSchema(5, { type: 5, enum: "low", anyOf: { type: "string" } }), { ok: true });
		assert.deepEqual(
			validateSchema([1], { type: "array", items: { type: "string" }, minItems: "2" }),
			rejected("[0]", "string", "1"),
		);
	});

	it("reads only the properties a value and a schema own, not the ones every object inherits", () => {
		const inherited: JsonSchema = {
			type: "object",
			properties: { constructor: { type: "number" } },
			required: ["constructor", "toString"],
		};
		assert.deepEqual(validateSchema({}, inherited), rejected("constructor", "number", "nothing"));
		assert.deepEqual(validateSchema({ constructor: 1 }, inherited), rejected("toString", "a value", "nothing"));
		assert.deepEqual(validateSchema({ constructor: "one", toString: 1 }, inherited), rejected("constructor", "number", '"one"'));
		const own = JSON.parse('{"__proto__": 1, "toString": 2}');
		assert.deepEqual(validateSchema(own, { type: "object", additionalProperties: false }), rejected("__proto__", "nothing", "1"));
	});

	it("describes a value JSON has no name for without failing", () => {
		const string: JsonSchema = { type: "string" };
		assert.deepEqual(validateSchema(undefined, string), rejected("", "string", "nothing"));
		assert.deepEqual(
			validateSchema(() => 1, string),
			rejected("", "string", "function"),
		);
		assert.deepEqual(validateSchema(1n, string), rejected("", "string", "bigint"));
		assert.deepEqual(validateSchema(Symbol("one"), string), rejected("", "string", "symbol"));
		assert.deepEqual(
			validateSchema(Object.assign(Object.create(null), { a: "one" }), { type: "object", properties: { a: { type: "string" } } }),
			{
				ok: true,
			},
		);
	});
});
