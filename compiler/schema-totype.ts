/**
 * Writes the TypeScript declaration of a schema: the inverse of `schema-type.ts`, for the same
 * subset. A delegation has no script to begin with; it turns the
 * `output_schema` of a task into a typed ask, which needs an interface in the script it writes.
 *
 * The schema must describe an object, and only an object, since an interface is what it becomes;
 * `name` is used as given. A property becomes a nested type literal, an array becomes an array
 * type or a tuple, `anyOf` becomes a union, and `enum` and `const` become literal types. A
 * description becomes the JSDoc comment of the property it belongs to. The declaration is
 * indented with tabs and has no trailing newline.
 *
 * Nothing is dropped silently. A keyword outside the subset is refused by name, and so is anything
 * a type of the subset cannot say: `minItems` and `maxItems` are kept only where a tuple keeps the
 * same bound by itself; a schema that does not say what its values are is refused, since `unknown`
 * is not in the subset; so is an object that names no property, unless it is closed on purpose,
 * since a type closes its objects and it would come out empty; and so is an optional property
 * beside `additionalProperties`, which TypeScript cannot write. A `type` beside the keywords of a
 * kind has to name that kind: it may add other types, such as null, but not leave the kind out;
 * beside `enum` and `const` it has to name the kind of every literal, and beside `anyOf` it is
 * not read, since no one type names what a union says. Every problem is reported in one message,
 * each with the place of its keyword in the schema, such as `properties.findings.items`.
 *
 * TypeScript holds every named property to the type of an index signature. Whether a required
 * property fits it is for the compiler to say when the script is compiled, since that takes the
 * whole declaration; this module only writes the declaration.
 */
import type { JsonSchema, TypeGenResult } from "./schema.ts";

/** What the keywords of each kind of type describe, and the keywords themselves. */
const KINDS = {
	literal: { describes: "a literal", keywords: ["enum", "const"] },
	union: { describes: "a union", keywords: ["anyOf"] },
	object: { describes: "an object", keywords: ["properties", "required", "additionalProperties"] },
	array: { describes: "an array", keywords: ["items", "prefixItems"] },
} as const;

type Kind = keyof typeof KINDS;

/** The order in which a schema is read for the kind of type it describes. */
const ORDER: Kind[] = ["literal", "union", "object", "array"];

/** What bounds the length of an array; a bound is kept only where the type keeps it by itself. */
const LENGTH_KEYWORDS = ["minItems", "maxItems"];

/** What a schema may say without narrowing its values; `description` is the only one that is used. */
const ANNOTATIONS = ["description", "title", "default", "$schema"];

/** Every keyword a schema may use to describe its values, in the order a message lists them. */
const SUPPORTED = [
	"type",
	"properties",
	"required",
	"additionalProperties",
	"items",
	"prefixItems",
	...LENGTH_KEYWORDS,
	"anyOf",
	"enum",
	"const",
	"description",
];

/** Every keyword a schema may use: those, and the annotations. */
const ALLOWED = new Set([...SUPPORTED, ...ANNOTATIONS]);

/** The types the `type` of a schema may name. */
const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];

/** A property name that is written as it is; any other is quoted. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * The most levels a schema may nest, counted along the schema it reads, each `anyOf` alternative,
 * `items`, and property included, as in the other direction. A union in a
 * union adds no indentation, so the indentation alone could not stop the recursion.
 */
const MAX_DEPTH = 64;

/** The most problems one message lists. */
const PROBLEM_LIMIT = 10;

/** What stands in the text where a refused schema would. The declaration is not returned once anything was refused. */
const NOTHING: TypeText = { text: "never", union: false, object: false };

/** A type as the declaration writes it. */
interface TypeText {
	text: string;
	/** Whether alternatives are joined with `|` at its top level, which an array writes in parentheses. */
	union: boolean;
	/** Whether it is an object type literal and nothing beside, which is what the root of the schema has to be for an interface. */
	object: boolean;
}

/**
 * What was refused in a schema: the problems to report, how many there are, and how many name a
 * keyword that is not supported at all.
 */
interface Problems {
	listed: string[];
	count: number;
	unsupported: number;
	/** How deep the reading is in the schema at this moment. */
	level: number;
}

/** The declaration `interface <name> { … }` for a schema. */
export function schemaToType(schema: JsonSchema, name: string): TypeGenResult {
	const problems: Problems = { listed: [], count: 0, unsupported: 0, level: 0 };
	const type = typeText(schema, 0, "", problems);
	// An interface is an object type and nothing else, so the schema has to describe one.
	if (!type.object) {
		refuseAt(problems, "", 'must describe an object with "type": "object" or with "properties", since it becomes an interface');
	}
	if (problems.count === 0) return { ok: true, declaration: `interface ${name} ${type.text}` };
	const more = problems.count > problems.listed.length ? `; and ${problems.count - problems.listed.length} more` : "";
	const hint = problems.unsupported > 0 ? ` Only ${SUPPORTED.join(", ")} are supported.` : "";
	return { ok: false, message: `${problems.listed.join("; ")}${more}.${hint}` };
}

/**
 * The type of the schema at `where`, with the lines inside it indented for standing `depth` levels
 * deep. A refused schema gives `never` and a problem; its text is then never returned.
 *
 * A schema nested more than `MAX_DEPTH` levels is refused where the limit is passed, so that a
 * schema handed over from elsewhere cannot wear the stack out.
 */
function typeText(schema: unknown, depth: number, where: string, problems: Problems): TypeText {
	if (problems.level >= MAX_DEPTH) {
		refuseAt(problems, where, `is nested more than ${MAX_DEPTH} levels`);
		return NOTHING;
	}
	problems.level += 1;
	try {
		return readSchema(schema, depth, where, problems);
	} finally {
		problems.level -= 1;
	}
}

function readSchema(schema: unknown, depth: number, where: string, problems: Problems): TypeText {
	if (!isRecord(schema)) {
		if (schema === true || schema === false)
			refuseAt(problems, where, `is the boolean ${schema}, which no type of the subset stands for`);
		else refuseAt(problems, where, "is not a schema");
		return NOTHING;
	}
	for (const keyword of Object.keys(schema)) {
		if (ALLOWED.has(keyword)) continue;
		problems.unsupported += 1;
		refuseKeyword(problems, where, keyword, "is not supported");
	}

	// A schema is read as the first kind of type whose keywords it has; a keyword of another kind does not fit it.
	const used = ORDER.flatMap((kind) => {
		const keyword = KINDS[kind].keywords.find((candidate) => has(schema, candidate));
		return keyword === undefined ? [] : [{ kind, keyword }];
	});
	const [primary] = used;
	for (const other of used.slice(1)) {
		refuseKeyword(
			problems,
			where,
			other.keyword,
			`does not fit "${primary.keyword}", which describes ${KINDS[primary.kind].describes}`,
		);
	}
	if (primary?.kind === "literal") {
		// A `type` beside the literals names their kind; it narrows nothing the literals do not
		// already say, but a literal of another kind contradicts it, and is refused rather than read past.
		const declared = declaredTypes(schema, where, problems);
		if (declared === undefined) return NOTHING;
		const values = has(schema, "const") ? [schema.const] : schema.enum;
		if (declared.length > 0 && Array.isArray(values)) {
			for (const value of values.filter(isPrimitive)) {
				const kind = value === null ? "null" : typeof value;
				if (!declared.includes(kind)) {
					refuseKeyword(problems, where, "type", `is "${declared.join(" or ")}", but ${literal(value)} is none of them`);
				}
			}
		}
		return literalText(schema, where, problems);
	}
	if (primary?.kind === "union") return unionText(schema, depth, where, problems);

	const declared = declaredTypes(schema, where, problems);
	if (declared === undefined) return NOTHING;
	const alternatives = declared.filter((type) => type !== "object" && type !== "array");
	const structural = declared.filter((type) => type === "object" || type === "array");
	if (structural.length > 1) {
		refuseKeyword(problems, where, "type", 'names both "object" and "array"');
		return NOTHING;
	}
	// `type` may name the kind of the keywords, and other types beside it such as null, but not leave that kind out.
	if (primary !== undefined && declared.length > 0 && !structural.includes(primary.kind)) {
		refuseKeyword(
			problems,
			where,
			"type",
			`is "${declared.join(" or ")}", but "${primary.keyword}" describes ${KINDS[primary.kind].describes}`,
		);
	}
	// The keywords a schema has decide its kind, whatever a conflicting `type` says.
	if (primary !== undefined) {
		const text =
			primary.kind === "object" ? objectText(schema, depth, where, problems) : single(arrayText(schema, depth, where, problems));
		return withAlternatives(text, alternatives);
	}
	if (structural[0] === "object") {
		return withAlternatives(objectText(schema, depth, where, problems), alternatives);
	}
	if (structural[0] === "array") {
		return withAlternatives(single(arrayText(schema, depth, where, problems)), alternatives);
	}
	if (alternatives.length > 0) return { text: alternatives.join(" | "), union: alternatives.length > 1, object: false };
	refuseAt(problems, where, 'has no "type", "properties", "enum", "const", or "anyOf"');
	return NOTHING;
}

/** A type that is not a union. */
function single(text: string, object = false): TypeText {
	return { text, union: false, object };
}

/**
 * The types the `type` of a schema names as TypeScript writes them, in the order it names them:
 * none when it has no `type`, and undefined when it names one it may not. TypeScript has no
 * integer, so that is a number.
 */
function declaredTypes(schema: Record<string, unknown>, where: string, problems: Problems): string[] | undefined {
	if (!has(schema, "type")) return [];
	const named = Array.isArray(schema.type) ? schema.type : [schema.type];
	const types = named.filter((type): type is string => typeof type === "string" && TYPES.includes(type));
	if (types.length === 0 || types.length !== named.length) {
		refuseKeyword(problems, where, "type", "must name object, array, string, number, integer, boolean, or null");
		return undefined;
	}
	return [...new Set(types.map((type) => (type === "integer" ? "number" : type)))];
}

/** The type of a schema with `enum` or `const`: the literal types of its values. */
function literalText(schema: Record<string, unknown>, where: string, problems: Problems): TypeText {
	if (has(schema, "const")) {
		if (!isPrimitive(schema.const)) {
			refuseKeyword(problems, where, "const", "must be a string, a number, a boolean, or null");
			return NOTHING;
		}
		return single(literal(schema.const));
	}
	const values = schema.enum;
	if (!Array.isArray(values)) {
		refuseKeyword(problems, where, "enum", "is not an array");
		return NOTHING;
	}
	if (values.length === 0) {
		refuseKeyword(problems, where, "enum", "is empty, so no value could match");
		return NOTHING;
	}
	if (!values.every(isPrimitive)) {
		refuseKeyword(problems, where, "enum", "must hold strings, numbers, booleans, or null");
		return NOTHING;
	}
	const literals = [...new Set(values.map(literal))];
	return { text: literals.join(" | "), union: literals.length > 1, object: false };
}

/** The type of a schema with `anyOf`: the union of the types of its alternatives. */
function unionText(schema: Record<string, unknown>, depth: number, where: string, problems: Problems): TypeText {
	const branches = schema.anyOf;
	if (!Array.isArray(branches) || branches.length === 0) {
		refuseKeyword(
			problems,
			where,
			"anyOf",
			Array.isArray(branches) ? "is empty, so no value could match" : "is not an array of schemas",
		);
		return NOTHING;
	}
	const alternatives = branches.map(
		(branch, index) => typeText(branch, depth, `${under(where, "anyOf")}[${index}]`, problems).text,
	);
	const distinct = [...new Set(alternatives)];
	return { text: distinct.join(" | "), union: distinct.length > 1, object: false };
}

/** The type of a schema with the keywords of an object: a type literal with one line per property. */
function objectText(schema: Record<string, unknown>, depth: number, where: string, problems: Problems): TypeText {
	const before = problems.count;
	const members = objectMembers(schema, depth + 1, where, problems);
	if (members.length === 0) {
		// A type of the subset closes its objects, so an object whose properties nothing describes would come out empty.
		// Only one closed on purpose, with `additionalProperties: false`, is the empty object.
		if (schema.additionalProperties !== false && problems.count === before) {
			refuseAt(
				problems,
				where,
				'says nothing about the properties of its object: name them in "properties", or describe them with "additionalProperties"',
			);
		}
		return single("{}", true);
	}
	const body = `{\n${members.map((member) => `${"\t".repeat(depth + 1)}${member}`).join("\n")}\n${"\t".repeat(depth)}}`;
	return single(body, true);
}

/**
 * The members of an object type, each on a line of its own indented by `level` tabs: the
 * properties, then the index signature.
 */
function objectMembers(schema: Record<string, unknown>, level: number, where: string, problems: Problems): string[] {
	const members: string[] = [];
	const properties = isRecord(schema.properties) ? schema.properties : undefined;
	if (has(schema, "properties") && properties === undefined) refuseKeyword(problems, where, "properties", "is not an object");
	const required = requiredNames(schema, where, properties, problems);
	for (const [name, property] of Object.entries(properties ?? {})) {
		const type = typeText(property, level, under(where, `properties.${propertyName(name)}`), problems);
		members.push(`${docComment(property, level)}${propertyName(name)}${required.has(name) ? "" : "?"}: ${type.text};`);
	}
	const additional = schema.additionalProperties;
	if (isRecord(additional)) {
		// TypeScript holds every named property to the type of an index signature, and an optional property may be undefined,
		// which no type of JSON has: such a property can never be written beside one.
		for (const name of Object.keys(properties ?? {})) {
			if (!required.has(name)) {
				refuseKeyword(
					problems,
					where,
					"additionalProperties",
					`cannot sit beside the optional property ${JSON.stringify(name)}, since TypeScript holds every property to the index type`,
				);
			}
		}
		members.push(`[key: string]: ${typeText(additional, level, under(where, "additionalProperties"), problems).text};`);
	} else if (has(schema, "additionalProperties") && additional !== true && additional !== false) {
		refuseKeyword(problems, where, "additionalProperties", "must be false, true, or a schema");
	}
	return members;
}

/** The names `required` lists; a name `properties` does not describe has no type, so it is refused. */
function requiredNames(
	schema: Record<string, unknown>,
	where: string,
	properties: Record<string, unknown> | undefined,
	problems: Problems,
): Set<string> {
	if (!has(schema, "required")) return new Set();
	const required = schema.required;
	if (!Array.isArray(required) || !required.every((name) => typeof name === "string")) {
		refuseKeyword(problems, where, "required", "is not an array of property names");
		return new Set();
	}
	const names = new Set<string>(required);
	for (const name of names) {
		if (properties === undefined || !Object.hasOwn(properties, name)) {
			refuseKeyword(problems, where, "required", `names ${JSON.stringify(name)}, which "properties" does not describe`);
		}
	}
	return names;
}

/** The JSDoc comment of the description of a property, followed by a newline and the indentation of the property. */
function docComment(property: unknown, level: number): string {
	if (!isRecord(property) || typeof property.description !== "string") return "";
	// A description cannot end the comment that carries it: its `*/` is escaped.
	const lines = property.description.split(/\r?\n/).map((line) => line.replace(/\*\//g, "*\\/").trim());
	while (lines[0] === "") lines.shift();
	while (lines.at(-1) === "") lines.pop();
	// A description of nothing but whitespace is no description.
	if (lines.length === 0) return "";
	const tabs = "\t".repeat(level);
	// One line is written on the line of the comment itself, and several each on a line of their own. The first line is
	// indented by whoever writes the property after the comment, so only the others carry their indentation here.
	if (lines.length === 1) return `/** ${lines[0]} */\n${tabs}`;
	return `/**\n${lines.map((line) => `${tabs} *${line === "" ? "" : ` ${line}`}`).join("\n")}\n${tabs} */\n${tabs}`;
}

/**
 * The type of a schema with the keywords of an array: an array type, or a tuple whose elements
 * `prefixItems` describes and whose further elements, if `items` describes any, have no end. The
 * length bounds say which of the described elements may be left out; one the type cannot keep is
 * refused, since dropping it would let through a value the schema rules out.
 */
function arrayText(schema: Record<string, unknown>, depth: number, where: string, problems: Problems): string {
	const items = schema.items;
	const rest = isRecord(items) ? typeText(items, depth, under(where, "items"), problems) : undefined;
	// An `items` that is not a schema leaves the elements without a type, so there is nothing more to read here.
	if (has(schema, "items") && items !== true && items !== false && rest === undefined) {
		refuseKeyword(problems, where, "items", "must be false, true, or a schema");
		return NOTHING.text;
	}
	const listed = Array.isArray(schema.prefixItems) ? schema.prefixItems : undefined;
	if (has(schema, "prefixItems") && listed === undefined)
		refuseKeyword(problems, where, "prefixItems", "is not an array of schemas");
	const min = lengthBound(schema, "minItems", where, problems);
	const max = lengthBound(schema, "maxItems", where, problems);

	if (listed === undefined) {
		// With no `prefixItems`, only `false` says what the elements are: that there are none.
		if (items === false) {
			if (min !== undefined && min > 0) {
				refuseKeyword(problems, where, "minItems", 'asks for an element, but "items" rules every element out');
			}
			return "[]";
		}
		if (rest === undefined) {
			const why =
				items === true
					? "is true, which no type of the subset stands for"
					: "is missing, so the elements of the array have no type";
			refuseKeyword(problems, where, "items", why);
			return NOTHING.text;
		}
		// The type of an array of any length cannot bound its length.
		if (min !== undefined && min > 0)
			refuseKeyword(problems, where, "minItems", "cannot be kept, since only a tuple can require an element");
		if (max !== undefined)
			refuseKeyword(problems, where, "maxItems", "cannot be kept, since only a tuple can bound the length of an array");
		return arrayOf(rest).text;
	}

	const elements = listed.map(
		(element, index) => typeText(element, depth, `${under(where, "prefixItems")}[${index}]`, problems).text,
	);
	const described = max === undefined || rest !== undefined ? elements.length : Math.min(max, elements.length);
	if (min !== undefined && min > described)
		refuseKeyword(problems, where, "minItems", `asks for more elements than "prefixItems" describes`);
	if (max !== undefined && rest !== undefined) {
		refuseKeyword(problems, where, "maxItems", `cannot be kept, since the elements "items" describes have no end`);
	}
	// An element from `minItems` on may be left out.
	const tuple = elements.slice(0, described).map((text, index) => (min !== undefined && index >= min ? `${text}?` : text));
	if (rest !== undefined) tuple.push(`...${arrayOf(rest).text}`);
	return `[${tuple.join(", ")}]`;
}

/** The value of `minItems` or `maxItems` when it is a number of items; undefined when the keyword is missing or is not one. */
function lengthBound(schema: Record<string, unknown>, keyword: string, where: string, problems: Problems): number | undefined {
	if (!has(schema, keyword)) return undefined;
	const count = schema[keyword];
	if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
		refuseKeyword(problems, where, keyword, "is not a number of items");
		return undefined;
	}
	return count;
}

/** The type of an array of values of `type`; a union is written in parentheses so that `[]` binds to all of it. */
function arrayOf(type: TypeText): TypeText {
	return single(type.union ? `(${type.text})[]` : `${type.text}[]`);
}

/** `type`, or the union of it with other types such as `null`, which an interface cannot stand for. */
function withAlternatives(type: TypeText, alternatives: string[]): TypeText {
	if (alternatives.length === 0) return type;
	return { text: [type.text, ...alternatives].join(" | "), union: true, object: false };
}

/** A primitive as a literal type is written: a string as JSON quotes it, which TypeScript reads the same way. */
function literal(value: null | string | number | boolean): string {
	return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** A property as the declaration writes its name: as an identifier, or in quotes when it is not one. */
function propertyName(name: string): string {
	return IDENTIFIER.test(name) ? name : JSON.stringify(name);
}

/** The place of `keyword` in a message: under `where`, or at the root of the schema. */
function under(where: string, keyword: string): string {
	return where === "" ? keyword : `${where}.${keyword}`;
}

/** Adds a problem to the list, counting every one although only some are listed. */
function refuse(problems: Problems, message: string): void {
	problems.count += 1;
	if (problems.listed.length < PROBLEM_LIMIT) problems.listed.push(message);
}

/** A problem with a keyword: the keyword is named first, and then the place it stands at. */
function refuseKeyword(problems: Problems, where: string, keyword: string, clause: string): void {
	refuse(problems, `"${keyword}"${where === "" ? "" : ` at ${where}`} ${clause}`);
}

/** A problem with the schema at `where` itself; the root of the schema is the schema. */
function refuseAt(problems: Problems, where: string, clause: string): void {
	refuse(problems, `${where === "" ? "The schema" : where} ${clause}`);
}

/** Whether a value is one JSON has and a literal type can stand for; NaN and infinity are not. */
function isPrimitive(value: unknown): value is null | string | number | boolean {
	return (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

/**
 * Whether the schema says `keyword`: it is the schema's own and holds a value. JSON has no
 * `undefined`, so a keyword left undefined is one not said.
 */
function has(schema: Record<string, unknown>, keyword: string): boolean {
	return Object.hasOwn(schema, keyword) && schema[keyword] !== undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
