import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import ts from "typescript";
import type { JsonSchema } from "../compiler/schema.ts";
import { typeToSchema } from "../compiler/schema-type.ts";

const SCRIPT_PATH = "/virtual/schema-types.ts";

const require = createRequire(import.meta.url);
const TYPESCRIPT_LIB = join(dirname(require.resolve("typescript/package.json")), "lib");

/**
 * The declarations every type below is read from, the way a workflow script declares them. Each
 * type a test names is a type alias, so it is reached through the type node of its declaration.
 */
const DECLARATIONS = `
interface Review {
	/** The verdict, in one word. */
	verdict: "approve" | "reject";
	/** The score, from 0 to 10. */
	score: number;
	/** What to change,
	 * if anything. */
	notes?: string;
	readonly id: number;
	/** Reaches no one until it is sent. */
	sent: boolean | null;
	contact: string | undefined;
}
type ReviewObject = Review;

interface Annotated {
	/** Write to the owner at name@example.com. */
	contact: string;
	/** See {@link Review.verdict} for the values. */
	verdict: string;
	/** The score, from 0 to 10.
	 *
	 * @minimum 0
	 */
	score: number;
}
type AnnotatedObject = Annotated;

interface Block {
	/** The text as the author wrote it. */
	text: string;
	kind: "paragraph" | "code";
}
type Document = { title: string; tags: string[]; blocks: Block[]; matrix: number[][] };
type InlineBlock = {
	/** The text as the author wrote it. */
	text: string;
	kind: "paragraph" | "code";
};
type BlockAlias = Block;

type Point = [number, number];
type Entry = [name: string, score: number, note?: string];
type ReadonlyEntry = readonly [number, number];
type Rest = [string, ...number[]];
type Open = [name: string, count: number, ...rows: number[]];
type OptionalRest = [name?: string, ...counts: number[]];
type LeadingRest = [...string[], number];

type Kind = "draft" | "review" | "final";
type KindAgain = Kind;
enum Color { Red = "red", Blue = "blue" }
enum Size { Large = 2, Small = 1 }
type Palette = Color;
type Sizes = Size;
type Red = Color.Red;

type Counts = Record<string, number>;
type Index = { readonly [name: string]: number };
type Numbered = { total: number; [name: string]: number };
type Matrix = Array<number[]>;
type ReadonlyNames = readonly string[];

type Outcome = { ok: true; value: string } | { ok: false; error: string };
type Title = { title: string | null };
type Status = "open" | "closed" | null;
type Level = "low" | 1 | "high" | 2;
type Numbers = 1 | 2 | 3;
type Five = 5;
type Yes = true;
type Flag = boolean;
type Nothing = null;
type Text = string;
type Count = number;

interface Core {
	text: string;
}
type Answer = Core & { confidence: number };
type NotObjects = Core & string;
interface Box<T> {
	value: T;
}
type Boxed = Box<Box<string>>;
type WithPartial = { core: Partial<{ a: string; b?: number }> };
type Shared = { left: Core; right: Core };

class Data {
	/** The row number. */
	row = 0;
	readonly name: string = "";
	/**
	 * @param note - What the row is about.
	 * @param size How many lines it spans.
	 */
	constructor(public note: string, /** Read before the tag. */ public size: number) {}
}
type Plain = Data;
type Static = typeof Data;

type Empty = {};
type UndefinedProperty = { note: string | undefined; flag?: boolean | undefined; nothing: undefined };
type Prototype = { "__proto__": string };

type Any = any;
type Unknown = unknown;
type Never = never;
type Untyped = object;
type Missing = undefined;
type Absent = void;
type Callback = (x: number) => string;
type FunctionProperty = { items: { run: () => void }[] };
type Lookup = Map<string, number>;
type Unique = Set<string>;
type Day = Date;
type Later = Promise<number>;
type Tree = { value: number; children: Tree[] };
type Forest = ITree;
interface ITree {
	left: ITree | null;
}
type Growing = Grow<string>;
type Grow<T> = { a: Grow<[T]> };
type Constructor = new () => Data;
type SymbolType = symbol;
type BigIntType = bigint;
type Template = \`on-\${string}\`;
type NumberIndex = Record<number, string>;
type SymbolIndex = Record<symbol, string>;
type SymbolKey = { [Symbol.iterator]: string };
type TooLarge = 1e309;

// A type parameter is only ever the type of something inside a generic function, which is also
// the only place an ask could take one.
type Condition<T> = T extends string ? 1 : 2;
function generic<T>() {
	type TypeParameter = T;
	type UnresolvedCondition = Condition<T>;
	type UnresolvedKeys = keyof T;
}
function genericText<T extends string>() {
	type UnresolvedMapping = Uppercase<T>;
}

class Point2D {
	x = 0;
	move(by: number) {
		this.x += by;
	}
}
type Moving = Point2D;
class Meter {
	private count = 0;
	get total() {
		return this.count;
	}
	set total(value: number) {
		this.count = value;
	}
}
type Measuring = Meter;
interface Wheel {
	radius: number;
	roll(): void;
}
type Rolling = Wheel;
`;

/** Every alias above that is inside the subset, in the order the file declares them. */
const ACCEPTED = [
	"ReviewObject",
	"AnnotatedObject",
	"Document",
	"InlineBlock",
	"BlockAlias",
	"Point",
	"Entry",
	"ReadonlyEntry",
	"Rest",
	"Open",
	"OptionalRest",
	"Kind",
	"KindAgain",
	"Palette",
	"Sizes",
	"Red",
	"Counts",
	"Index",
	"Numbered",
	"Matrix",
	"ReadonlyNames",
	"Outcome",
	"Title",
	"Status",
	"Level",
	"Numbers",
	"Five",
	"Yes",
	"Flag",
	"Nothing",
	"Text",
	"Count",
	"Answer",
	"Boxed",
	"WithPartial",
	"Shared",
	"Plain",
	"Empty",
	"UndefinedProperty",
	"Prototype",
];

const STRING = { type: "string" };
const NUMBER = { type: "number" };
const BOOLEAN = { type: "boolean" };
const NULL = { type: "null" };

/** One script compiled in memory, with what reads its types. */
interface Compiled {
	program: ts.Program;
	sourceFile: ts.SourceFile;
	checker: ts.TypeChecker;
}

/**
 * Builds the program a script is read in: the script comes from memory and the standard library
 * from the installed `typescript` package.
 */
function compile(text: string): Compiled {
	const options: ts.CompilerOptions = {
		strict: true,
		noEmit: true,
		target: ts.ScriptTarget.ES2020,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		lib: ["lib.es2022.d.ts"],
		types: [],
		skipLibCheck: true,
	};
	const host = ts.createCompilerHost(options, true);
	const readFromDisk = host.getSourceFile.bind(host);
	const existsOnDisk = host.fileExists;
	const readTextFromDisk = host.readFile;
	host.getSourceFile = (fileName, languageVersionOrOptions) =>
		fileName === SCRIPT_PATH
			? ts.createSourceFile(fileName, text, languageVersionOrOptions, true)
			: readFromDisk(fileName, languageVersionOrOptions);
	host.fileExists = (fileName) => fileName === SCRIPT_PATH || existsOnDisk(fileName);
	host.readFile = (fileName) => (fileName === SCRIPT_PATH ? text : readTextFromDisk(fileName));
	host.getDefaultLibLocation = () => TYPESCRIPT_LIB;
	const program = ts.createProgram([SCRIPT_PATH], options, host);
	const sourceFile = program.getSourceFile(SCRIPT_PATH);
	assert.ok(sourceFile, "the script is part of the program");
	return { program, sourceFile, checker: program.getTypeChecker() };
}

/** The fixture of the declarations above. */
const MAIN = compile(DECLARATIONS);

/**
 * The type the checker resolves the type node of the alias `name` to, which is how the compiler
 * reads the type argument of an ask.
 */
function typeNamed(script: Compiled, name: string): ts.Type {
	let declaration: ts.TypeAliasDeclaration | undefined;
	const visit = (node: ts.Node): void => {
		if (declaration !== undefined) return;
		if (ts.isTypeAliasDeclaration(node) && node.name.text === name) declaration = node;
		else ts.forEachChild(node, visit);
	};
	visit(script.sourceFile);
	assert.ok(declaration, `the script declares the type alias ${name}`);
	return script.checker.getTypeFromTypeNode(declaration.type);
}

/** The schema of the alias `name` of the fixture, which has to be inside the subset. */
function schemaOf(name: string): JsonSchema {
	const result = typeToSchema(MAIN.checker, typeNamed(MAIN, name));
	assert.ok(result.ok, `the type ${name} should have a schema${result.ok ? "" : `: ${result.message}`}`);
	return result.schema;
}

/** Why the alias `name` of the fixture is outside the subset, which it has to be. */
function refusalOf(name: string): string {
	const result = typeToSchema(MAIN.checker, typeNamed(MAIN, name));
	assert.ok(!result.ok, `the type ${name} should be outside the subset`);
	return result.message;
}

/** The schema of the property `name` of an object schema. */
function propertyOf(schema: JsonSchema, name: string): JsonSchema {
	const properties = schema.properties as Record<string, JsonSchema>;
	assert.ok(Object.hasOwn(properties, name), `the schema describes a property ${name}`);
	return properties[name];
}

/** Whether `value` holds nothing that JSON does not: no `undefined`, no function. */
function isPlainJson(value: unknown): boolean {
	if (value === undefined || typeof value === "function") return false;
	if (value === null || typeof value !== "object") return true;
	return Object.values(value).every(isPlainJson);
}

describe("typeToSchema", () => {
	it("reads a fixture the checker accepts without a diagnostic, so every refusal below is the module's own", () => {
		const diagnostics = ts
			.getPreEmitDiagnostics(MAIN.program, MAIN.sourceFile)
			.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
		assert.deepEqual(diagnostics, []);
	});

	it("gives an object its properties, requires the ones that are not optional, and allows no other", () => {
		assert.deepEqual(schemaOf("ReviewObject"), {
			type: "object",
			properties: {
				verdict: { type: "string", enum: ["approve", "reject"], description: "The verdict, in one word." },
				score: { type: "number", description: "The score, from 0 to 10." },
				notes: { type: "string", description: "What to change,\nif anything." },
				id: { type: "number" },
				sent: { description: "Reaches no one until it is sent.", anyOf: [NULL, BOOLEAN] },
				contact: STRING,
			},
			required: ["verdict", "score", "id", "sent"],
			additionalProperties: false,
		});
	});

	it("keeps the line breaks of a comment that runs over several lines, whatever ends the lines of the script", () => {
		const script = compile("type Note = {\r\n\t/** First.\r\n\t * Second. */\r\n\ttext: string\r\n};\r\n");
		assert.deepEqual(typeToSchema(script.checker, typeNamed(script, "Note")), {
			ok: true,
			schema: {
				type: "object",
				properties: { text: { type: "string", description: "First.\nSecond." } },
				required: ["text"],
				additionalProperties: false,
			},
		});
	});

	it("keeps a comment as its author wrote it, where TypeScript would read a tag or a link into it", () => {
		const properties = schemaOf("AnnotatedObject").properties as Record<string, JsonSchema>;
		assert.equal(properties.contact.description, "Write to the owner at name@example.com.");
		assert.equal(properties.verdict.description, "See {@link Review.verdict} for the values.");
		assert.equal(properties.score.description, "The score, from 0 to 10.\n\n@minimum 0");
	});

	it("leaves undefined out of a union, so that a property whose type includes it is neither required nor a union", () => {
		assert.deepEqual(schemaOf("UndefinedProperty"), {
			type: "object",
			properties: { note: STRING, flag: BOOLEAN },
			required: [],
			additionalProperties: false,
		});
	});

	it("describes an object without properties as one that may have none", () => {
		assert.deepEqual(schemaOf("Empty"), { type: "object", properties: {}, required: [], additionalProperties: false });
	});

	it("keeps a property named __proto__ as an own property, where an object literal would have changed its prototype", () => {
		const schema = schemaOf("Prototype");

		assert.deepEqual(schema.properties, { ["__proto__"]: STRING });
		assert.deepEqual(Object.keys(schema.properties as object), ["__proto__"]);
		assert.deepEqual(schema.required, ["__proto__"]);
		assert.equal(Object.getPrototypeOf(schema.properties), Object.prototype);
	});

	it("nests objects and arrays inside each other", () => {
		assert.deepEqual(schemaOf("Document"), {
			type: "object",
			properties: {
				title: STRING,
				tags: { type: "array", items: STRING },
				blocks: {
					type: "array",
					items: {
						type: "object",
						properties: {
							text: { type: "string", description: "The text as the author wrote it." },
							kind: { type: "string", enum: ["code", "paragraph"] },
						},
						required: ["text", "kind"],
						additionalProperties: false,
					},
				},
				matrix: { type: "array", items: { type: "array", items: NUMBER } },
			},
			required: ["title", "tags", "blocks", "matrix"],
			additionalProperties: false,
		});
	});

	it("reads an interface, an alias of it, and a type literal with the same members to one schema", () => {
		assert.deepEqual(schemaOf("BlockAlias"), schemaOf("InlineBlock"));
		assert.deepEqual(schemaOf("KindAgain"), schemaOf("Kind"));
		assert.deepEqual(schemaOf("BlockAlias").properties, {
			text: { type: "string", description: "The text as the author wrote it." },
			kind: { type: "string", enum: ["code", "paragraph"] },
		});
	});

	it("reads a class without methods as an object of its fields", () => {
		assert.deepEqual(schemaOf("Plain"), {
			type: "object",
			properties: {
				row: { type: "number", description: "The row number." },
				name: STRING,
				note: { type: "string", description: "What the row is about." },
				size: { type: "number", description: "Read before the tag. How many lines it spans." },
			},
			required: ["row", "name", "note", "size"],
			additionalProperties: false,
		});
	});

	it("merges the properties of an intersection", () => {
		assert.deepEqual(schemaOf("Answer"), {
			type: "object",
			properties: { text: STRING, confidence: NUMBER },
			required: ["text", "confidence"],
			additionalProperties: false,
		});
	});

	it("describes an array by its items, however it is written", () => {
		const expected = { type: "array", items: STRING };
		assert.deepEqual(schemaOf("ReadonlyNames"), expected);
		assert.deepEqual(schemaOf("Matrix"), { type: "array", items: { type: "array", items: NUMBER } });
	});

	it("describes a tuple with fixed elements by its elements alone, of exactly its length", () => {
		const expected = { type: "array", items: false, prefixItems: [NUMBER, NUMBER], minItems: 2, maxItems: 2 };
		assert.deepEqual(schemaOf("Point"), expected);
		assert.deepEqual(schemaOf("ReadonlyEntry"), expected);
	});

	it("bounds a tuple with optional elements between the elements that are not optional and all of them", () => {
		assert.deepEqual(schemaOf("Entry"), {
			type: "array",
			items: false,
			prefixItems: [STRING, NUMBER, STRING],
			minItems: 2,
			maxItems: 3,
		});
	});

	it("describes a tuple with a rest element by the elements before it and the schema of the rest, with no upper bound", () => {
		assert.deepEqual(schemaOf("Rest"), { type: "array", items: NUMBER, prefixItems: [STRING], minItems: 1 });
		assert.deepEqual(schemaOf("Open"), {
			type: "array",
			items: NUMBER,
			prefixItems: [STRING, NUMBER],
			minItems: 2,
		});
	});

	it("counts no optional element before a rest element toward minItems", () => {
		assert.deepEqual(schemaOf("OptionalRest"), { type: "array", items: NUMBER, prefixItems: [STRING], minItems: 0 });
	});

	it("reads string literals as one enum, sorted", () => {
		assert.deepEqual(schemaOf("Kind"), { type: "string", enum: ["draft", "final", "review"] });
	});

	it("reads a numeric literal as a const and several numeric literals as one enum, sorted", () => {
		assert.deepEqual(schemaOf("Five"), { type: "number", const: 5 });
		assert.deepEqual(schemaOf("Numbers"), { type: "number", enum: [1, 2, 3] });
	});

	it("reads boolean, its literals, null, string, and number", () => {
		assert.deepEqual(schemaOf("Flag"), BOOLEAN);
		assert.deepEqual(schemaOf("Yes"), { type: "boolean", const: true });
		assert.deepEqual(schemaOf("Nothing"), NULL);
		assert.deepEqual(schemaOf("Text"), STRING);
		assert.deepEqual(schemaOf("Count"), NUMBER);
	});

	it("sorts the literals of a union, so that the schema is the same whatever the script made the checker create first", () => {
		// The checker lists the literals of a union by which of them it created first, so in this script as 3, 2, 1.
		const other = compile("const later = 3;\nconst sooner = 2;\ntype Numbers = 1 | 2 | 3;");
		const expected = { type: "number", enum: [1, 2, 3] };
		assert.deepEqual(typeToSchema(other.checker, typeNamed(other, "Numbers")), { ok: true, schema: expected });
		assert.deepEqual(schemaOf("Numbers"), expected);
	});

	it("reads a union of literals of several kinds as an anyOf of one enum per kind", () => {
		const alternatives = schemaOf("Level").anyOf as JsonSchema[];
		// The kinds come in whatever order the checker lists them, so both sides are compared sorted.
		assert.deepEqual(
			alternatives.map((alternative) => JSON.stringify(alternative)).sort(),
			['{"type":"number","enum":[1,2]}', '{"type":"string","enum":["high","low"]}'].sort(),
		);
	});

	it("reads a string enum and a numeric enum by the values of their members, in the order they are declared", () => {
		assert.deepEqual(schemaOf("Palette"), { type: "string", enum: ["red", "blue"] });
		assert.deepEqual(schemaOf("Sizes"), { type: "number", enum: [2, 1] });
		assert.deepEqual(schemaOf("Red"), { type: "string", enum: ["red"] });
	});

	it("describes a union of two object shapes with anyOf", () => {
		assert.deepEqual(schemaOf("Outcome"), {
			anyOf: [
				{
					type: "object",
					properties: { ok: { type: "boolean", const: true }, value: STRING },
					required: ["ok", "value"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: { ok: { type: "boolean", const: false }, error: STRING },
					required: ["ok", "error"],
					additionalProperties: false,
				},
			],
		});
	});

	it("keeps null inside a union as an alternative of its own", () => {
		assert.deepEqual(schemaOf("Title"), {
			type: "object",
			properties: { title: { anyOf: [NULL, STRING] } },
			required: ["title"],
			additionalProperties: false,
		});
		assert.deepEqual(schemaOf("Status"), { anyOf: [NULL, { type: "string", enum: ["closed", "open"] }] });
	});

	it("reads Record<string, T> as additionalProperties of the schema of its value", () => {
		assert.deepEqual(schemaOf("Counts"), { type: "object", additionalProperties: NUMBER });
	});

	it("reads a string index signature as additionalProperties, beside the properties when there are any", () => {
		assert.deepEqual(schemaOf("Index"), { type: "object", additionalProperties: NUMBER });
		assert.deepEqual(schemaOf("Numbered"), {
			type: "object",
			properties: { total: NUMBER },
			required: ["total"],
			additionalProperties: NUMBER,
		});
	});

	it("reads the result of a mapped type and of a generic type by what they resolve to", () => {
		assert.deepEqual(schemaOf("WithPartial"), {
			type: "object",
			properties: {
				core: {
					type: "object",
					properties: { a: STRING, b: NUMBER },
					required: [],
					additionalProperties: false,
				},
			},
			required: ["core"],
			additionalProperties: false,
		});
		assert.deepEqual(schemaOf("Boxed"), {
			type: "object",
			properties: {
				value: { type: "object", properties: { value: STRING }, required: ["value"], additionalProperties: false },
			},
			required: ["value"],
			additionalProperties: false,
		});
	});

	it("does not mistake a type that is read twice beside itself for a recursive one", () => {
		const core = { type: "object", properties: { text: STRING }, required: ["text"], additionalProperties: false };
		assert.deepEqual(schemaOf("Shared"), {
			type: "object",
			properties: { left: core, right: core },
			required: ["left", "right"],
			additionalProperties: false,
		});
	});

	it("refuses any, unknown, never, object, undefined, void, symbol, and bigint, naming each", () => {
		assert.equal(refusalOf("Any"), 'A typed ask cannot use "any".');
		assert.equal(refusalOf("Unknown"), 'A typed ask cannot use "unknown".');
		assert.equal(refusalOf("Never"), 'A typed ask cannot use "never".');
		assert.equal(refusalOf("Untyped"), 'A typed ask cannot use "object".');
		assert.equal(refusalOf("Missing"), 'A typed ask cannot use "undefined".');
		assert.equal(refusalOf("Absent"), 'A typed ask cannot use "void".');
		assert.equal(refusalOf("SymbolType"), 'A typed ask cannot use "symbol".');
		assert.equal(refusalOf("BigIntType"), 'A typed ask cannot use "bigint".');
	});

	it("refuses a function, also where it is only the type of a property", () => {
		assert.equal(refusalOf("Callback"), "A typed ask cannot use a function.");
		assert.equal(refusalOf("FunctionProperty"), "A typed ask cannot use a function.");
	});

	it("refuses an intersection with a member that is not an object type", () => {
		assert.equal(refusalOf("NotObjects"), "A typed ask cannot use an intersection with a member that is not an object type.");
	});

	it("refuses a type that does not resolve inside a generic function, such as its type parameter", () => {
		assert.equal(refusalOf("TypeParameter"), 'A typed ask cannot use the type parameter "T".');
		assert.equal(refusalOf("UnresolvedCondition"), "A typed ask cannot use a conditional type that does not resolve.");
		assert.equal(refusalOf("UnresolvedKeys"), "A typed ask cannot use a keyof type that does not resolve.");
		assert.equal(refusalOf("UnresolvedMapping"), "A typed ask cannot use a string mapping type such as Uppercase<string>.");
	});

	it("refuses the built-in types, naming each", () => {
		assert.equal(refusalOf("Lookup"), 'A typed ask cannot use the built-in type "Map".');
		assert.equal(refusalOf("Unique"), 'A typed ask cannot use the built-in type "Set".');
		assert.equal(refusalOf("Day"), 'A typed ask cannot use the built-in type "Date".');
		assert.equal(refusalOf("Later"), 'A typed ask cannot use the built-in type "Promise".');
	});

	it("refuses a type that recurses, naming it", () => {
		assert.equal(refusalOf("Tree"), 'A typed ask cannot use the recursive type "Tree".');
		assert.equal(refusalOf("Forest"), 'A typed ask cannot use the recursive type "ITree".');
	});

	it("refuses a type that recurses through a generic, where every level is a new type, once it nests too deep", () => {
		assert.equal(
			refusalOf("Growing"),
			'A typed ask cannot use a type nested more than 64 levels, which the recursive type "Grow" produces.',
		);
	});

	it("refuses a class with methods, naming the class and the method", () => {
		assert.equal(refusalOf("Moving"), 'A typed ask cannot use the method "move" of the class "Point2D".');
	});

	it("refuses a class with an accessor, which is no field, naming the class and the accessor", () => {
		assert.equal(refusalOf("Measuring"), 'A typed ask cannot use the accessor "total" of the class "Meter".');
	});

	it("refuses an interface with a method, naming the interface and the method", () => {
		assert.equal(refusalOf("Rolling"), 'A typed ask cannot use the method "roll" of "Wheel".');
	});

	it("refuses a constructor", () => {
		assert.equal(refusalOf("Constructor"), "A typed ask cannot use a constructor.");
		assert.equal(refusalOf("Static"), "A typed ask cannot use a constructor.");
	});

	it("refuses a template literal type", () => {
		assert.equal(refusalOf("Template"), "A typed ask cannot use a template literal type.");
	});

	it("refuses an index signature keyed by a number or by a symbol", () => {
		assert.equal(refusalOf("NumberIndex"), "A typed ask cannot use a number index signature.");
		assert.equal(refusalOf("SymbolIndex"), "A typed ask cannot use a symbol index signature.");
	});

	it("refuses a property keyed by a symbol", () => {
		assert.equal(refusalOf("SymbolKey"), "A typed ask cannot use a property keyed by a symbol.");
	});

	it("refuses a rest element that is not the last element of a tuple", () => {
		assert.equal(refusalOf("LeadingRest"), "A typed ask cannot use a rest element that is not the last element of a tuple.");
	});

	it("refuses a numeric literal that is not a finite number", () => {
		assert.equal(refusalOf("TooLarge"), "A typed ask cannot use a numeric literal that is not a finite number.");
	});

	it("writes the keywords of every schema in one order", () => {
		const review = schemaOf("ReviewObject");
		assert.deepEqual(Object.keys(review), ["type", "properties", "required", "additionalProperties"]);
		assert.deepEqual(Object.keys(propertyOf(review, "verdict")), ["type", "enum", "description"]);
		assert.deepEqual(Object.keys(propertyOf(review, "sent")), ["description", "anyOf"]);
		assert.deepEqual(Object.keys(schemaOf("Entry")), ["type", "items", "prefixItems", "minItems", "maxItems"]);
		assert.deepEqual(Object.keys(schemaOf("Rest")), ["type", "items", "prefixItems", "minItems"]);
		assert.deepEqual(Object.keys(schemaOf("Outcome")), ["anyOf"]);
		assert.deepEqual(Object.keys(schemaOf("Counts")), ["type", "additionalProperties"]);
		assert.deepEqual(Object.keys(schemaOf("Five")), ["type", "const"]);
	});

	it("returns plain JSON, which a JSON round trip leaves as it is", () => {
		for (const name of ACCEPTED) {
			const schema = schemaOf(name);
			assert.ok(isPlainJson(schema), `the schema of ${name} holds nothing that JSON does not`);
			assert.deepEqual(JSON.parse(JSON.stringify(schema)), schema);
		}
	});

	it("gives the same schema for the same type on every call, also after a type was refused", () => {
		const first = schemaOf("Document");
		refusalOf("Tree");
		refusalOf("Growing");
		assert.deepEqual(schemaOf("Document"), first);
	});
});
