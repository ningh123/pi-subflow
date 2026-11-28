/**
 * Checks a value against a schema of the subset, without TypeScript. A run calls it where the
 * compiler is not loaded, on the answer of a typed ask and on the schema the compiler derived from
 * its type, so it reads only what the schema subset lists: `type`, `enum`, `const`, `required`,
 * `properties`, `additionalProperties`, `items`, `prefixItems`, `minItems`, `maxItems`, and
 * `anyOf`. Another keyword is not checked and one of another shape is ignored, as JSON Schema
 * ignores it. The boolean `false` rejects every value, and so does a node that is not a schema at
 * all, so that a broken schema never lets a value through.
 *
 * A failure names the value that was rejected and what was expected of it: the place
 * `findings[2].severity` with `expected one of low, medium, high; found "urgent"`. A place is
 * written from the root of the whole value, so the root itself is the empty string, an element of
 * the root array is `[0]`, and a name that is not an identifier is quoted: `["some key"]`. A value
 * that is missing is reported where it should have stood, and a value that should not be there
 * where it stands. When no branch of an `anyOf` matches, the failure of the branch that got furthest
 * is reported; when none got past the value itself, one line sums up what they ask for.
 */
import type { JsonSchema, ValidationResult } from "./schema.ts";

/** The most characters a quoted string or a literal takes up in a message. */
const QUOTE_LIMIT = 100;

/** The most values a message lists before it says that there are more. */
const LISTED_LIMIT = 20;

/**
 * A string a message writes without quotes, as an `enum` lists `low` in `one of low, medium, high`:
 * a word that JSON does not read as a boolean or as null.
 */
const BARE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const BARE_EXCEPT = new Set(["true", "false", "null"]);

/** A property name a place joins with a dot; any other is quoted in brackets. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Why one value was rejected: what was expected of it, what it holds instead, and where it lies. */
interface Failure {
	/** The place of the value, counted from the root of the whole value. */
	path: string;
	/** What the schema asks for, such as `string`, `nothing`, or `one of low, medium, high`. */
	expected: string;
	/**
	 * What the value holds: `"urgent"` or `1.5` as written, an object or an array by its kind, or
	 * `nothing` where a value is missing.
	 */
	found: string;
	/** How many levels below the value being checked the rejected value lies. */
	depth: number;
}

/**
 * The failures found in one value: the first in reading order, which is the one reported, and the
 * one furthest from the value.
 */
interface Failures {
	first: Failure;
	deepest: Failure;
}

/** What checking one value against one schema found. */
interface Probe {
	/** undefined once the value matches its schema. */
	failures: Failures | undefined;
	/** How many values below this one matched their schema. */
	matched: number;
}

/** Checks a value against a schema of the subset, without TypeScript. */
export function validateSchema(value: unknown, schema: JsonSchema): ValidationResult {
	const failure = probe(schema, value, "", 0).failures?.first;
	if (failure === undefined) return { ok: true };
	return { ok: false, path: failure.path, message: `expected ${failure.expected}; found ${failure.found}` };
}

/**
 * Checks `value` against `schema` at the place `path`, `depth` levels below the root. It reads the
 * whole value even after a failure, because how much of it matched is what tells two branches of an
 * `anyOf` apart.
 */
function probe(schema: unknown, value: unknown, path: string, depth: number): Probe {
	const result: Probe = { failures: undefined, matched: 0 };
	const reject = (expected: string, found = describe(value), at = path, level = depth): void => {
		add(result, { path: at, expected, found, depth: level });
	};

	if (schema === true) return result;
	// The boolean `false` rejects everything, and a node that is not a schema must not let everything through.
	if (!isRecord(schema)) {
		reject("nothing");
		return result;
	}

	const types = schemaTypes(schema) ?? (isRecord(schema.properties) ? ["object"] : undefined);
	if (types !== undefined && !types.some((type) => isType(value, type))) reject(types.join(" or "));
	if (Object.hasOwn(schema, "const") && !sameJson(schema.const, value)) reject(literal(schema.const));
	if (Array.isArray(schema.enum) && !schema.enum.some((member) => sameJson(member, value))) reject(oneOf(schema.enum));
	if (Array.isArray(schema.anyOf)) {
		const failure = furthest(schema.anyOf, value, path, depth);
		if (failure !== undefined) add(result, failure);
	}

	if (isRecord(value)) {
		const properties = isRecord(schema.properties) ? schema.properties : undefined;
		if (properties !== undefined) {
			for (const [name, property] of Object.entries(properties)) {
				if (Object.hasOwn(value, name)) absorb(result, probe(property, value[name], childPath(path, name), depth + 1));
			}
		}
		if (Array.isArray(schema.required)) {
			for (const name of schema.required) {
				if (typeof name !== "string" || Object.hasOwn(value, name)) continue;
				// A name `properties` does not describe is only known to be needed, so only a value can be expected of it.
				const described = properties !== undefined && Object.hasOwn(properties, name) ? properties[name] : true;
				reject(expectation(described), "nothing", childPath(path, name), depth + 1);
			}
		}
		const additional = schema.additionalProperties;
		if (additional !== undefined && additional !== true) {
			for (const name of Object.keys(value)) {
				if (properties !== undefined && Object.hasOwn(properties, name)) continue;
				if (additional === false) reject("nothing", describe(value[name]), childPath(path, name), depth + 1);
				else absorb(result, probe(additional, value[name], childPath(path, name), depth + 1));
			}
		}
	}

	if (Array.isArray(value)) {
		const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
		const shared = Math.min(value.length, prefix.length);
		for (let index = 0; index < shared; index++) {
			absorb(result, probe(prefix[index], value[index], `${path}[${index}]`, depth + 1));
		}
		const rest = schema.items;
		if (rest !== undefined && rest !== true) {
			for (let index = prefix.length; index < value.length; index++) {
				absorb(result, probe(rest, value[index], `${path}[${index}]`, depth + 1));
			}
		}
		if (isCount(schema.minItems) && value.length < schema.minItems) {
			reject(`at least ${itemCount(schema.minItems)}`, itemCount(value.length));
		}
		if (isCount(schema.maxItems) && value.length > schema.maxItems) {
			reject(`at most ${itemCount(schema.maxItems)}`, itemCount(value.length));
		}
	}

	return result;
}

/** Whether a value is of a type the `type` of a schema names; an integer is a number without a fraction, and not NaN. */
function isType(value: unknown, type: string): boolean {
	if (type === "object") return isRecord(value);
	if (type === "array") return Array.isArray(value);
	if (type === "null") return value === null;
	if (type === "integer") return typeof value === "number" && Number.isInteger(value);
	return typeof value === type;
}

/** Adds a failure to what a probe found. */
function add(probe: Probe, failure: Failure): void {
	if (probe.failures === undefined) probe.failures = { first: failure, deepest: failure };
	else if (failure.depth > probe.failures.deepest.depth) probe.failures.deepest = failure;
}

/** Adds what checking a value below the value of `probe` found, and counts that value when it matched. */
function absorb(probe: Probe, below: Probe): void {
	probe.matched += below.matched;
	if (below.failures === undefined) probe.matched += 1;
	else {
		add(probe, below.failures.first);
		add(probe, below.failures.deepest);
	}
}

/** How far one branch of an `anyOf` got before it failed. */
interface Attempt {
	/** The failure furthest from the value, which is the one that says how far the branch got. */
	deepest: Failure;
	/** How many values the branch matched before that failure. */
	matched: number;
}

/**
 * The failure to report when no branch of an `anyOf` matches a value, or undefined when one does.
 * It is the failure of the branch that got furthest: the one rejected deepest in the value and, at
 * one depth, the one that matched more values on the way. Branches that got exactly as far at the
 * same place are equally possible, so the failure names what each of them asks of that place. When
 * no branch got past the value itself the branches would only repeat each other, so the failure
 * sums up in one line what they ask for.
 */
function furthest(branches: unknown[], value: unknown, path: string, depth: number): Failure | undefined {
	const attempts: Attempt[] = [];
	for (const branch of branches) {
		const { failures, matched } = probe(branch, value, path, depth);
		if (failures === undefined) return undefined;
		attempts.push({ deepest: failures.deepest, matched });
	}
	// An `anyOf` without an alternative rejects like `false`.
	const first = attempts[0];
	if (first === undefined) return { path, expected: "nothing", found: describe(value), depth };
	const best = attempts.reduce((ahead, attempt) => (isFurther(attempt, ahead) ? attempt : ahead));
	if (best.deepest.depth === depth) {
		return { path, expected: alternatives(branches.map(expectation)), found: describe(value), depth };
	}
	// Branches that got exactly as far at the same place are equally possible: name what each asks of that place.
	const tied = attempts.filter((attempt) => attempt.matched === best.matched && attempt.deepest.path === best.deepest.path);
	if (tied.length === 1) return best.deepest;
	return { ...best.deepest, expected: alternatives(tied.map((attempt) => attempt.deepest.expected)) };
}

/** Whether one branch got further than another: deeper in the value, and at one depth after matching more values. */
function isFurther(attempt: Attempt, other: Attempt): boolean {
	if (attempt.deepest.depth !== other.deepest.depth) return attempt.deepest.depth > other.deepest.depth;
	return attempt.matched > other.matched;
}

/**
 * What a schema asks of a value, in the words of a message: `string`, `high`,
 * `one of low, medium, high`, or `object or string`.
 */
function expectation(schema: unknown): string {
	if (!isRecord(schema)) return schema === true ? "a value" : "nothing";
	if (Object.hasOwn(schema, "const")) return literal(schema.const);
	if (Array.isArray(schema.enum)) return oneOf(schema.enum);
	const types = schemaTypes(schema) ?? (isRecord(schema.properties) ? ["object"] : undefined);
	if (types !== undefined) return types.join(" or ");
	if (Array.isArray(schema.anyOf)) return alternatives(schema.anyOf.map(expectation));
	return "a value";
}

/** The way a message lists the values of an `enum`: `one of low, medium, high`, and a single value on its own. */
function oneOf(values: unknown[]): string {
	if (values.length === 1) return literal(values[0]);
	const listed = values.slice(0, LISTED_LIMIT).map(literal);
	if (values.length > LISTED_LIMIT) listed.push("…");
	return listed.length === 0 ? "nothing" : `one of ${listed.join(", ")}`;
}

/**
 * Several expectations joined into one with `or`; one of several words is bracketed so that its
 * own `or` is not read as the join.
 */
function alternatives(expected: string[]): string {
	const distinct = [...new Set(expected)];
	const listed = distinct.slice(0, LISTED_LIMIT);
	if (distinct.length > LISTED_LIMIT) listed.push("…");
	return listed.length === 0 ? "nothing" : listed.map((item) => (item.includes(" ") ? `(${item})` : item)).join(" or ");
}

/**
 * A value the way a message expects it, for `const` and `enum`: a string that is a word stands
 * bare, as in `one of low, medium, high`; any other is written as JSON writes it.
 */
function literal(value: unknown): string {
	if (typeof value === "string") return BARE.test(value) && !BARE_EXCEPT.has(value) ? value : quote(value);
	if (value === null || typeof value !== "object") return describe(value);
	return cut(JSON.stringify(value) ?? describe(value));
}

/** A string as JSON writes it, cut to the length a message can hold. */
function quote(text: string): string {
	return cut(JSON.stringify(text) ?? '""', '"');
}

/**
 * A JSON text cut to the length a message can hold, with `close` put back after the mark of the
 * cut. The cut stays between the two halves of a surrogate pair.
 */
function cut(json: string, close = ""): string {
	if (json.length <= QUOTE_LIMIT) return json;
	const end = QUOTE_LIMIT - close.length - 1;
	const last = json.charCodeAt(end - 1);
	const kept = end > 0 && last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
	return `${json.slice(0, kept)}…${close}`;
}

/**
 * What a value holds, the way a message names it: a string, a number, a boolean, and null as they
 * are written, an object or an array by its kind, and `nothing` where a value is missing.
 */
function describe(value: unknown): string {
	if (value === undefined) return "nothing";
	if (typeof value === "string") return quote(value);
	if (value === null || typeof value === "number" || typeof value === "boolean") return String(value);
	return kindOf(value);
}

/** The type of a value as the `type` of a schema names it. */
function kindOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

/** Whether two values are the same JSON value, which is how `enum` and `const` compare. */
function sameJson(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left)) {
		return Array.isArray(right) && left.length === right.length && left.every((item, index) => sameJson(item, right[index]));
	}
	if (isRecord(left) && isRecord(right)) {
		const names = Object.keys(left);
		return (
			names.length === Object.keys(right).length &&
			names.every((name) => Object.hasOwn(right, name) && sameJson(left[name], right[name]))
		);
	}
	return false;
}

/** The types the `type` of a schema names, in the order it names them; undefined when it names none that a value could have. */
function schemaTypes(schema: Record<string, unknown>): string[] | undefined {
	const declared = schema.type;
	if (typeof declared === "string") return [declared];
	if (!Array.isArray(declared)) return undefined;
	const types = declared.filter((type): type is string => typeof type === "string");
	return types.length > 0 ? types : undefined;
}

/** The place of the property `name` of the value at `path`. */
function childPath(path: string, name: string): string {
	if (IDENTIFIER.test(name)) return path === "" ? name : `${path}.${name}`;
	return `${path}[${JSON.stringify(name)}]`;
}

/** A number of items as a message counts them. */
function itemCount(count: number): string {
	return `${count} ${count === 1 ? "item" : "items"}`;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
