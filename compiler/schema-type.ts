/**
 * The JSON Schema (draft 2020-12) of a TypeScript type, for the type argument of a typed ask. It
 * reads the type the checker resolved rather than the syntax it was written as, so an alias, an
 * interface, an enum, or a mapped type gives the same schema as its definition.
 *
 * A schema is plain JSON: no key holds `undefined` and none holds a function. Its keys are always
 * written in the same order: `type`, `enum` or `const`, `description`, then the keywords that
 * describe a structure. A type outside the subset is refused with a message that names what is
 * wrong with it.
 */
import ts from "typescript";

import type { JsonSchema, SchemaResult } from "./schema.ts";

/**
 * The most levels a type may nest. A type that recurses through a generic produces a new type at
 * every level, so no type repeats and nothing but this limit stops it.
 */
const MAX_DEPTH = 64;

/** How the message of every refusal begins; what is wrong with the type follows it. */
const REFUSAL = "A typed ask cannot use";

/** The asterisk that every continuation line of a JSDoc comment starts with. */
const LINE_ASTERISK = /^[ \t]*\* ?/;

/** The hyphen a JSDoc tag may put between what it names and what it says, as in `@param size - How many rows`. */
const TAG_SEPARATOR = /^-\s+/;

/** The flag of a tuple element the tuple may repeat without end, `...T[]`. */
const OPEN_END = ts.ElementFlags.Rest | ts.ElementFlags.Variadic;

/** A literal type as JSON sees it: a string, a number, or a boolean. */
type Literal = { kind: "string"; value: string } | { kind: "number"; value: number } | { kind: "boolean"; value: boolean };

/**
 * The flags of the types outside the subset that are told apart by a flag alone, each with the
 * construct the message names.
 */
const OUTSIDE: readonly (readonly [ts.TypeFlags, string])[] = [
	[ts.TypeFlags.Any, '"any"'],
	[ts.TypeFlags.Unknown, '"unknown"'],
	[ts.TypeFlags.Never, '"never"'],
	[ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral, '"bigint"'],
	[ts.TypeFlags.ESSymbol | ts.TypeFlags.UniqueESSymbol, '"symbol"'],
	[ts.TypeFlags.Void, '"void"'],
	[ts.TypeFlags.Undefined, '"undefined"'],
	[ts.TypeFlags.NonPrimitive, '"object"'],
	[ts.TypeFlags.Index, "a keyof type that does not resolve"],
	[ts.TypeFlags.IndexedAccess, "an indexed access type that does not resolve"],
	[ts.TypeFlags.Conditional, "a conditional type that does not resolve"],
	[ts.TypeFlags.Substitution, "a type that does not resolve"],
	[ts.TypeFlags.TemplateLiteral, "a template literal type"],
	[ts.TypeFlags.StringMapping, "a string mapping type such as Uppercase<string>"],
	[ts.TypeFlags.Enum, "an enum that does not resolve"],
];

/** The JSON Schema of a TypeScript type, or why the type is outside the subset a typed ask may use. */
export function typeToSchema(checker: ts.TypeChecker, type: ts.Type): SchemaResult {
	return new TypeReader(checker).read(type);
}

/** Reads types with one checker, keeping track of the ones it is in the middle of. */
class TypeReader {
	private readonly checker: ts.TypeChecker;
	/** The types being read, the outermost first. One of them read again is a recursive type. */
	private readonly reading = new Set<ts.Type>();

	constructor(checker: ts.TypeChecker) {
		this.checker = checker;
	}

	/** The schema of `type`, `depth` levels below the type the conversion started with. */
	read(type: ts.Type, depth = 0): SchemaResult {
		const name = named(type);
		if (this.reading.has(type)) return refuse(name === undefined ? "a recursive type" : `the recursive type ${quoted(name)}`);
		if (depth > MAX_DEPTH) {
			return refuse(
				name === undefined
					? `a type nested more than ${MAX_DEPTH} levels`
					: `a type nested more than ${MAX_DEPTH} levels, which the recursive type ${quoted(name)} produces`,
			);
		}
		this.reading.add(type);
		try {
			return this.readType(type, depth);
		} finally {
			this.reading.delete(type);
		}
	}

	/** The schema of a type that is neither a union nor an intersection. */
	private readType(type: ts.Type, depth: number): SchemaResult {
		const { flags } = type;
		if (flags & ts.TypeFlags.Union) return this.union(type as ts.UnionType, depth);
		if (flags & ts.TypeFlags.Intersection) return this.intersection(type as ts.IntersectionType, depth);

		// A literal is read first, by the flags only a literal has.
		const literal = this.literalOf(type);
		if (literal !== undefined) return this.literal(literal);
		if (flags & ts.TypeFlags.EnumLiteral) return refuse("an enum member without a value");
		if (flags & ts.TypeFlags.Boolean) return { ok: true, schema: { type: "boolean" } };
		if (flags & ts.TypeFlags.String) return { ok: true, schema: { type: "string" } };
		if (flags & ts.TypeFlags.Number) return { ok: true, schema: { type: "number" } };
		if (flags & ts.TypeFlags.Null) return { ok: true, schema: { type: "null" } };

		if (flags & ts.TypeFlags.TypeParameter) return refuse(`the type parameter ${quoted(type.symbol.name)}`);
		const outside = OUTSIDE.find(([flag]) => (flags & flag) !== 0);
		if (outside !== undefined) return refuse(outside[1]);
		if (flags & ts.TypeFlags.Object) return this.object(type as ts.ObjectType, depth);
		return refuse("a type it cannot read");
	}

	/**
	 * The literal a type is, or undefined when it is not one. A string enum member is a string
	 * literal and a numeric one a number literal. The checker keeps no value on a boolean literal,
	 * so it is asked how the type is written.
	 */
	private literalOf(type: ts.Type): Literal | undefined {
		const { flags } = type;
		if ((flags & ts.TypeFlags.StringLiteral) !== 0) return { kind: "string", value: (type as ts.StringLiteralType).value };
		if ((flags & ts.TypeFlags.NumberLiteral) !== 0) return { kind: "number", value: (type as ts.NumberLiteralType).value };
		if ((flags & ts.TypeFlags.BooleanLiteral) !== 0)
			return { kind: "boolean", value: this.checker.typeToString(type) === "true" };
		return undefined;
	}

	/** The schema of one literal: a string is an `enum` of one value, a number and a boolean a `const`. */
	private literal(literal: Literal): SchemaResult {
		if (literal.kind === "number" && !Number.isFinite(literal.value))
			return refuse("a numeric literal that is not a finite number");
		return { ok: true, schema: literalSchema(literal) };
	}

	/**
	 * The schema of a union. `undefined` is left out, as it has no JSON form, and the literals of
	 * one kind become one `enum`. Only what is left over needs an `anyOf`.
	 *
	 * The checker lists literals in the order it created them, which depends on the rest of the
	 * script, so they are sorted. The members of an enum are listed as they are declared and keep
	 * that order.
	 */
	private union(type: ts.UnionType, depth: number): SchemaResult {
		const members = type.types.filter((member) => (member.flags & ts.TypeFlags.Undefined) === 0);
		if (members.length === 0) return refuse('"undefined"');
		if (members.length === 1) return this.read(members[0], depth + 1);

		const strings: string[] = [];
		const numbers: number[] = [];
		const booleans: boolean[] = [];
		// The kinds of literal with a member that does not belong to an enum.
		const plain = new Set<Literal["kind"]>();
		// The alternatives in the order the union names them: a kind of literal until they are all read, then its schema.
		const alternatives: (JsonSchema | Literal["kind"])[] = [];
		for (const member of members) {
			const literal = this.literalOf(member);
			if (literal === undefined) {
				const result = this.read(member, depth + 1);
				if (!result.ok) return result;
				alternatives.push(result.schema);
			} else if (literal.kind === "number" && !Number.isFinite(literal.value)) {
				return refuse("a numeric literal that is not a finite number");
			} else {
				if (!alternatives.includes(literal.kind)) alternatives.push(literal.kind);
				if (literal.kind === "string") strings.push(literal.value);
				else if (literal.kind === "number") numbers.push(literal.value);
				else booleans.push(literal.value);
				if ((member.flags & ts.TypeFlags.EnumLiteral) === 0) plain.add(literal.kind);
			}
		}

		const sortedStrings = plain.has("string") ? [...strings].sort() : strings;
		const sortedNumbers = plain.has("number") ? [...numbers].sort((left, right) => left - right) : numbers;
		const schemas = alternatives.map((alternative) => {
			if (typeof alternative !== "string") return alternative;
			if (alternative === "string") return { type: "string", enum: sortedStrings };
			if (alternative === "number") {
				return sortedNumbers.length === 1 ? { type: "number", const: sortedNumbers[0] } : { type: "number", enum: sortedNumbers };
			}
			return booleans.length === 2 ? { type: "boolean" } : { type: "boolean", const: booleans[0] };
		});
		if (schemas.length === 1) return { ok: true, schema: schemas[0] };
		return { ok: true, schema: { anyOf: schemas } };
	}

	/** The schema of an intersection: its members must all be object types, and their properties are merged. */
	private intersection(type: ts.IntersectionType, depth: number): SchemaResult {
		for (const member of type.types) {
			const result = this.read(member, depth + 1);
			if (!result.ok) return result;
			if (result.schema.type !== "object") return refuse("an intersection with a member that is not an object type");
		}
		return this.members(type, depth);
	}

	/** The schema of an object type: an array, a tuple, or a type with properties. */
	private object(type: ts.ObjectType, depth: number): SchemaResult {
		const reference = type as ts.TypeReference;
		if (reference.target !== undefined && reference.target.objectFlags & ts.ObjectFlags.Tuple) {
			return this.tuple(reference as ts.TupleTypeReference, depth);
		}
		const element = this.arrayElementOf(reference);
		if (element !== undefined) {
			const result = this.read(element, depth + 1);
			return result.ok ? { ok: true, schema: { type: "array", items: result.schema } } : result;
		}

		// A type whose declarations all stand in a declaration file is not declared in the script,
		// so it is a built-in such as Map or Date, or a type of the facade. The result of a mapped
		// type such as Record<string, T> is declared in one too, but it is a plain object type.
		if ((type.objectFlags & ts.ObjectFlags.Mapped) === 0 && isDeclaredOutsideScript(type.symbol)) {
			const name = named(type);
			return refuse(name === undefined ? "a type that is declared outside the script" : `the built-in type ${quoted(name)}`);
		}
		if (this.checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0) return refuse("a function");
		if (this.checker.getSignaturesOfType(type, ts.SignatureKind.Construct).length > 0) return refuse("a constructor");
		return this.members(type, depth);
	}

	/**
	 * The schema of the properties of an object type. A class contributes its fields, and nothing
	 * else: a method is no value an answer could hold, and an accessor, which TypeScript lists among
	 * the properties, computes one rather than storing it. A string index signature, which is what
	 * `Record<string, T>` resolves to, becomes `additionalProperties` of the schema of its value.
	 */
	private members(type: ts.Type, depth: number): SchemaResult {
		const properties = this.checker.getPropertiesOfType(type);
		const owner = named(type);
		const isClass = (type.symbol?.flags & ts.SymbolFlags.Class) !== 0;
		for (const property of properties) {
			const member = (property.flags & ts.SymbolFlags.Method) !== 0 ? "method" : isAccessor(property) ? "accessor" : undefined;
			if (member !== undefined) {
				return refuse(
					`the ${member} ${quoted(property.name)}${owner === undefined ? "" : ` of ${isClass ? "the class " : ""}${quoted(owner)}`}`,
				);
			}
			if (typeof property.escapedName === "string" && property.escapedName.startsWith("__@"))
				return refuse("a property keyed by a symbol");
		}

		const indexInfos = this.checker.getIndexInfosOfType(type);
		// Only a string index signature has a JSON form.
		const otherIndex = indexInfos.find((info) => (info.keyType.flags & ts.TypeFlags.String) === 0);
		if (otherIndex !== undefined) {
			return refuse(`a ${(otherIndex.keyType.flags & ts.TypeFlags.Number) !== 0 ? "number" : "symbol"} index signature`);
		}
		const stringIndex = indexInfos[0];
		// `false` when the names of the properties are all an object may have.
		let additionalProperties: JsonSchema | false = false;
		if (stringIndex !== undefined) {
			const result = this.read(stringIndex.type, depth + 1);
			if (!result.ok) return result;
			additionalProperties = result.schema;
		}

		const entries: [string, JsonSchema][] = [];
		const required: string[] = [];
		for (const property of properties) {
			const propertyType = this.checker.getTypeOfSymbol(property);
			// A property that can only be `undefined` never appears in JSON.
			if ((propertyType.flags & ts.TypeFlags.Undefined) !== 0) continue;
			const result = this.read(propertyType, depth + 1);
			if (!result.ok) return result;
			entries.push([property.name, described(result.schema, descriptionOf(property.valueDeclaration))]);
			// TypeScript lets a property whose type includes `undefined` be absent, so it is not required either.
			if ((property.flags & ts.SymbolFlags.Optional) === 0 && !includesUndefined(propertyType)) required.push(property.name);
		}

		const schema: JsonSchema = { type: "object" };
		// A type that only has an index signature is described by `additionalProperties` alone.
		if (entries.length > 0 || additionalProperties === false) {
			schema.properties = Object.fromEntries(entries);
			schema.required = required;
		}
		schema.additionalProperties = additionalProperties;
		return { ok: true, schema };
	}

	/**
	 * The schema of a tuple. Its fixed elements go in `prefixItems`, between `minItems`, the number
	 * of them that are not optional, and `maxItems`, which is all of them when the tuple has no end
	 * it may repeat. A rest element at the end, `...T[]`, is that end: its schema becomes `items`,
	 * and nothing bounds the length from above.
	 */
	private tuple(type: ts.TupleTypeReference, depth: number): SchemaResult {
		const { elementFlags, minLength } = type.target;
		const elements = this.checker.getTypeArguments(type);
		const last = elementFlags.length - 1;
		// A rest element anywhere but at the end has no form as a prefix and an end.
		if (elementFlags.slice(0, last).some((flag) => (flag & OPEN_END) !== 0)) {
			return refuse("a rest element that is not the last element of a tuple");
		}
		const rest = ((elementFlags[last] ?? 0) & OPEN_END) !== 0 ? elements[last] : undefined;

		const schema: JsonSchema = { type: "array" };
		if (rest === undefined) {
			schema.items = false;
		} else {
			const result = this.read(rest, depth + 1);
			if (!result.ok) return result;
			schema.items = result.schema;
		}
		const prefixItems: JsonSchema[] = [];
		for (const element of rest === undefined ? elements : elements.slice(0, last)) {
			const result = this.read(element, depth + 1);
			if (!result.ok) return result;
			prefixItems.push(result.schema);
		}
		schema.prefixItems = prefixItems;
		schema.minItems = minLength;
		if (rest === undefined) schema.maxItems = elements.length;
		return { ok: true, schema };
	}

	/**
	 * The element type when the type is an array, `T[]`, `Array<T>`, or a readonly one, and
	 * undefined for every other type. An array is a reference to one of two interfaces of the library.
	 */
	private arrayElementOf(type: ts.TypeReference): ts.Type | undefined {
		const name = type.symbol?.name;
		if ((name !== "Array" && name !== "ReadonlyArray") || !isDeclaredOutsideScript(type.symbol)) return undefined;
		const typeArguments = this.checker.getTypeArguments(type);
		return typeArguments.length === 1 ? typeArguments[0] : undefined;
	}
}

/** The message of a refusal, which is why a type is outside the subset. */
function refuse(what: string): SchemaResult {
	return { ok: false, message: `${REFUSAL} ${what}.` };
}

/** A name the way a message writes it. */
function quoted(name: string): string {
	return `"${name}"`;
}

/** Whether a property of a type is declared by a `get` or a `set` accessor, which is no field. */
function isAccessor(property: ts.Symbol): boolean {
	return (property.flags & (ts.SymbolFlags.GetAccessor | ts.SymbolFlags.SetAccessor)) !== 0;
}

/** The name a type is declared under, or undefined when it has none that a script author would know. */
function named(type: ts.Type): string | undefined {
	for (const symbol of [type.symbol, type.aliasSymbol]) {
		const name = symbol?.name;
		if (name !== undefined && !name.startsWith("__")) return name;
	}
	return undefined;
}

/** The schema of one literal. */
function literalSchema(literal: Literal): JsonSchema {
	if (literal.kind === "string") return { type: "string", enum: [literal.value] };
	return { type: literal.kind, const: literal.value };
}

/** Whether a type is `undefined` or has it among the members of a union. */
function includesUndefined(type: ts.Type): boolean {
	const { flags } = type;
	if ((flags & ts.TypeFlags.Undefined) !== 0) return true;
	return (flags & ts.TypeFlags.Union) !== 0 && (type as ts.UnionType).types.some(includesUndefined);
}

/**
 * Whether every declaration of a symbol stands in a declaration file, which in a program of one
 * script means it is not declared in the script.
 */
function isDeclaredOutsideScript(symbol: ts.Symbol | undefined): boolean {
	const declarations = symbol?.declarations;
	return (
		declarations !== undefined &&
		declarations.length > 0 &&
		declarations.every((declaration) => declaration.getSourceFile().isDeclarationFile)
	);
}

/** `schema` with its `description`, written after the `type`, `enum`, or `const` it may have and before everything else. */
function described(schema: JsonSchema, description: string | undefined): JsonSchema {
	if (description === undefined) return schema;
	const result: JsonSchema = {};
	let written = false;
	for (const [keyword, value] of Object.entries(schema)) {
		if (!written && keyword !== "type" && keyword !== "enum" && keyword !== "const") {
			result.description = description;
			written = true;
		}
		result[keyword] = value;
	}
	if (!written) result.description = description;
	return result;
}

/**
 * The JSDoc comments of a declaration as one description: each trimmed, and several joined with
 * one space. TypeScript hands out the comment of a declaration and a tag that is about it, which
 * is how a constructor parameter that becomes a property has two.
 */
function descriptionOf(declaration: ts.Declaration | undefined): string | undefined {
	if (declaration === undefined) return undefined;
	const comments = ts
		.getJSDocCommentsAndTags(declaration)
		.map((item) => (ts.isJSDoc(item) ? commentText(item) : tagText(item)))
		.filter((comment) => comment !== "");
	return comments.length === 0 ? undefined : comments.join(" ");
}

/**
 * The words of a JSDoc comment as its author wrote them, even where TypeScript reads a tag or a
 * link into them: what stands between the two markers, without the asterisk each of its lines
 * starts with and whatever ends the line, which in a script with Windows line endings is a
 * carriage return.
 */
function commentText(comment: ts.JSDoc): string {
	return comment
		.getText()
		.slice(3, -2)
		.split("\n")
		.map((line) => line.replace(LINE_ASTERISK, "").trimEnd())
		.join("\n")
		.trim();
}

/** What a tag says about a declaration, such as the `@param` of a constructor about a parameter it turns into a property. */
function tagText(tag: ts.JSDocTag): string {
	const { comment } = tag;
	if (typeof comment === "string") return comment.replace(TAG_SEPARATOR, "").trim();
	return comment === undefined
		? ""
		: comment
				.map((part) => part.text)
				.join("")
				.trim();
}
