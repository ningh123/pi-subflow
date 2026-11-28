/**
 * The analyzer of a workflow script. It walks the syntax tree with the TypeScript checker and
 * produces two things: the rule diagnostics (codes 9001 to 9017) and the
 * structural facts the rest of the compiler builds on — the phase graph, the command set, the
 * holes, the agent names, the model ids, and the number of asks.
 *
 * A script is compiled as the body of `async function __workflow() { … }`, so the analyzer is
 * given that wrapper file. Every position it reports is in script coordinates: the wrapper's
 * first line is dropped, and lines and columns are 1-based.
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import ts from "typescript";
import { typeToSchema } from "./schema.ts";
import type { AgentRef, Diagnostic, HoleInfo, PhaseInfo } from "./types.ts";

/**
 * A facade callable, named by what the transform has to do with its call sites. The methods of a
 * channel are among them: they make no call the script awaits, but every event they mirror is a
 * request that carries the phase of the call.
 */
export type FacadeCallKind =
	| "agent"
	| "ask"
	| "steer"
	| "world.run"
	| "files"
	| "git"
	| "log"
	| "report"
	| "phase"
	| "artifact.file"
	| "artifact.markdown"
	| "artifact.chart"
	| "artifact.table"
	| "artifact.metrics"
	| "artifact.board"
	| "hole"
	| "channel"
	| "send"
	| "close"
	| "future"
	| "model";

/** A function of a script, as the analyzer follows it, that can take the phase of its caller for a parameter. */
export type PhaseFunction = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration;

/**
 * How a function takes the phase of its caller. `"parameter"` is a parameter the transform adds
 * after the ones the script wrote. A function whose last parameter is a rest parameter cannot have
 * one, so `"rest"` is a wrapper the transform ends the arguments with, which the function takes off
 * its rest array: an argument the script wrote is never taken for it.
 */
export type PhaseParameter = "parameter" | "rest";

/**
 * The phase the plan gives a call site, for the transform to write into the call: the marker
 * that covers it, or the phases of the function it stands in. Where that is more than one, the
 * request carries the phase of the caller.
 */
export interface CallPhase {
	/** The phases the plan gives the site, in the order the plan indexes them; none before the first marker. */
	readonly names: readonly string[];
	/**
	 * Whether the site stands in the body of a function that takes the phase of its caller, so that
	 * the call reads what the function was handed instead of a name.
	 */
	readonly inherited: boolean;
	/** The function the call hands its phase to, when it calls one that takes it. */
	readonly callee?: PhaseFunction;
}

/** What the transform gives a function that takes the phase of its caller. */
export interface PhaseOfFunction {
	readonly how: PhaseParameter;
	/**
	 * How many parameters the function declares, a rest parameter left out. A call that gives
	 * fewer gets `undefined` for each before the phase, which would else land where the script
	 * reads an optional parameter or the default value of one.
	 */
	readonly parameters: number;
	/**
	 * The phase the function keeps when no caller hands it one, as a callback of an array method
	 * never does: the one phase the plan gives the function, or none when the plan gives it several
	 * or none at all.
	 */
	readonly fallback: string;
}

/** What the analyzer found in a script. `diagnostics` holds the rule diagnostics, sorted by line, then column. */
export interface Analysis {
	diagnostics: Diagnostic[];
	phases: PhaseInfo[];
	commands: string[];
	holes: HoleInfo[];
	/** Every name the compiler can read, in order of first appearance. */
	agentNames: string[];
	/** The `agent(…)` calls that read a definition file: the first one for each name. */
	agentRefs: AgentRef[];
	models: string[];
	askCount: number;
	/**
	 * The phase the plan gives a call site, by the node that stands there: every facade call, every
	 * call of a function that takes the phase of its caller, and every `for await` over a channel
	 * of the facade. A marker is given the phase it opens.
	 */
	readonly callPhases: ReadonlyMap<ts.Node, CallPhase>;
	/** The functions that take the phase of their caller. */
	readonly phaseFunctions: ReadonlyMap<PhaseFunction, PhaseOfFunction>;
}

/** The facade functions a script calls by their bare name. */
const FACADE_FUNCTIONS: ReadonlyMap<string, FacadeCallKind> = new Map([
	["agent", "agent"],
	["phase", "phase"],
	["log", "log"],
	["report", "report"],
	["hole", "hole"],
	["channel", "channel"],
	["future", "future"],
	["model", "model"],
]);

/** The members of the facade objects, by object name and member name. */
const FACADE_MEMBERS: ReadonlyMap<string, ReadonlyMap<string, FacadeCallKind>> = new Map([
	[
		"files",
		new Map<string, FacadeCallKind>([
			["glob", "files"],
			["read", "files"],
			["grep", "files"],
		]),
	],
	[
		"git",
		new Map<string, FacadeCallKind>([
			["changedFiles", "git"],
			["diff", "git"],
			["status", "git"],
			["log", "git"],
		]),
	],
	[
		"artifact",
		new Map<string, FacadeCallKind>([
			["file", "artifact.file"],
			["markdown", "artifact.markdown"],
			["chart", "artifact.chart"],
			["table", "artifact.table"],
			["metrics", "artifact.metrics"],
			["board", "artifact.board"],
		]),
	],
	["world", new Map<string, FacadeCallKind>([["run", "world.run"]])],
]);

/**
 * The methods a facade interface declares on a value the script holds: `Agent.ask`, `Agent.steer`,
 * and the `send` and `close` of a `Channel`. The transform gives each the phase of its call.
 */
const FACADE_METHODS: ReadonlyMap<string, FacadeCallKind> = new Map([
	["ask", "ask"],
	["steer", "steer"],
	["send", "send"],
	["close", "close"],
]);

/** The array methods whose callbacks fan out, where a phase marker and a hole must not stand. */
const ARRAY_METHODS: ReadonlySet<string> = new Set([
	"map",
	"forEach",
	"filter",
	"flatMap",
	"reduce",
	"reduceRight",
	"sort",
	"some",
	"every",
	"find",
	"findLast",
	"findIndex",
	"findLastIndex",
]);

/**
 * The facade calls that make no request, so that the plan gives their call site no phase to carry:
 * `agent` is settled in the sandbox, a marker carries its own name, and `future` and `model` send
 * nothing.
 */
const PHASELESS: ReadonlySet<FacadeCallKind> = new Set(["agent", "phase", "future", "model"]);

/** The wrappers around an expression that do not change what it denotes. */
const TRANSPARENT_WRAPPERS: ReadonlySet<ts.SyntaxKind> = new Set([
	ts.SyntaxKind.ParenthesizedExpression,
	ts.SyntaxKind.NonNullExpression,
	ts.SyntaxKind.AsExpression,
	ts.SyntaxKind.TypeAssertionExpression,
	ts.SyntaxKind.SatisfiesExpression,
	ts.SyntaxKind.PartiallyEmittedExpression,
]);

/** Globals a script can neither reach nor rely on (9009). */
const FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set([
	"fetch",
	"setTimeout",
	"setInterval",
	"queueMicrotask",
	"WeakRef",
	"FinalizationRegistry",
	"globalThis",
	"eval",
	"Function",
]);

/** The members that read the clock or roll dice (9009), by the name of the object they hang on. */
const CLOCK_MEMBERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["Date", new Set(["now"])],
	["Math", new Set(["random"])],
	["performance", new Set(["now"])],
]);

const ARTIFACT_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const ARTIFACT_LIMIT = 32;
/** Artifacts published with content, as opposed to the presets that reported items feed. */
const CONTENT_KINDS: ReadonlySet<string> = new Set(["file", "markdown"]);
const PRESET_KINDS: ReadonlySet<string> = new Set(["chart", "table", "metrics", "board"]);
const HOLE_NAME_LIMIT = 128;

/** A name the wrapper of a fill can take as a parameter, as the prelude needs one to be written. */
const FILL_PARAMETER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** The names the wrapper of a fill gives its own parameters, so that a binding cannot have one of them. */
const TAKEN: ReadonlySet<string> = new Set(["__snapshot", "arguments", "eval"]);

/** The prefix of the names the prelude keeps for its own, which the sandbox does not let a script declare again. */
const PRIVATE_PREFIX = "__";

/**
 * The names the sandbox declares around a script: it loads the body as `(tools, console) => {…}`,
 * so a binding of the top level with either name is a redefinition of a parameter. A `const` or a
 * class so named does not load at all; a `var` or a function shadows the parameter.
 */
const SANDBOX_NAMES: ReadonlySet<string> = new Set(["tools", "console"]);

type StatementContainer = ts.Block | ts.CaseClause | ts.DefaultClause;
type StatementList = ts.Block | ts.SourceFile;
type LoopStatement = ts.ForStatement | ts.ForInStatement | ts.ForOfStatement | ts.WhileStatement | ts.DoStatement;
type AnyFunction =
	| ts.ArrowFunction
	| ts.FunctionExpression
	| ts.FunctionDeclaration
	| ts.MethodDeclaration
	| ts.ConstructorDeclaration
	| ts.GetAccessorDeclaration
	| ts.SetAccessorDeclaration;

/** A facade call, as the analyzer lists them. */
interface FacadeCall {
	readonly call: ts.CallExpression;
	readonly kind: FacadeCallKind;
}

/** A `phase("…")` marker whose name is a string literal. */
interface Marker {
	readonly index: number;
	readonly call: ts.CallExpression;
}

/**
 * A function the analyzer follows by name, so that the steps in its body count for the phase that
 * calls it. A named one is declared by the top level of the script under a name: a `function`
 * declaration, or a `const` or `let` that holds an arrow function or a function expression; it is
 * walked where it is called and not where it is declared. Any other is a member of a class or of an
 * object literal, which is walked where it stands.
 */
interface ScriptFunction {
	readonly declaration: ts.Declaration;
	readonly body: ts.Block | ts.Expression;
	readonly named: boolean;
	/** The functions this one's own body calls by name. */
	readonly bodyCalls: Set<ScriptFunction>;
	/** The steps standing in this one's own body with no marker before them. */
	readonly steps: FacadeCall[];
	/** The markers standing anywhere in this one's own body. */
	readonly ownMarkers: number[];
	/** The markers standing here or in any function this one calls, directly or through others. */
	reachableMarkers: readonly number[];
}

/**
 * A `function` declaration anywhere in the script. It is hoisted, so it can run from anywhere in
 * the block that declares it, before a binding of that block has its value: its calls are followed
 * to tell which bindings those are. It is marked when its value goes anywhere but a call or a plain
 * alias, since where it runs from can then no longer be told.
 */
interface HoistedFunction {
	readonly declaration: ts.FunctionDeclaration;
	readonly calls: ts.CallExpression[];
	escaped: boolean;
}

/**
 * What may be uninitialized when a hoisted function runs: the bindings a call of it can be reached
 * before, or all of them when the function escaped.
 */
interface Entry {
	readonly pending: Set<ts.Symbol>;
	unknown: boolean;
}

/** Why a binding that is in scope at a hole is not handed to the fill of that hole. */
type Withheld = "after" | "enclosing" | "uninitialized" | "switch" | "name";

/** The bindings around a hole: those its fill sees, and those it does not get, each with why. */
interface Bindings {
	/** The bindings a fill sees, in order of declaration. */
	readonly seen: { readonly symbol: ts.Symbol; readonly at: number }[];
	readonly withheld: Map<ts.Symbol, Withheld>;
}

/** Where a node stands: in the range of a marker, or in the body of a function the analyzer follows. */
type Context = { readonly phase: Marker } | { readonly function: ScriptFunction };

/** Where the script starts inside the wrapper file, and which statement list is its top level. */
interface Geometry {
	readonly root: StatementList;
	/** Offset of the first script character in the wrapper text. */
	readonly offset: number;
	/** How many wrapper lines precede the script. */
	readonly lines: number;
}

/**
 * The body of a member of a class or of an object literal that is a function: a method, or a
 * property that holds an arrow function or a function expression.
 */
function memberBody(node: ts.Node): ts.Block | ts.Expression | undefined {
	if (ts.isMethodDeclaration(node) && node.body !== undefined) return node.body;
	if (ts.isPropertyAssignment(node)) {
		const { initializer } = node;
		if ((ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) && initializer.body !== undefined)
			return initializer.body;
	}
	return undefined;
}

/**
 * The node that names what an expression denotes when the expression is a name or a member read by
 * its name: `go` in `go(…)`, `read` in `files.read(…)`, and `"read"` in `files["read"](…)`.
 */
function namedBy(expression: ts.Expression): ts.Node | undefined {
	expression = unwrap(expression);
	if (ts.isIdentifier(expression) || ts.isPropertyAccessExpression(expression))
		return ts.isIdentifier(expression) ? expression : expression.name;
	if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression))
		return expression.argumentExpression;
	return undefined;
}

/** Whether a declaration lies wholly inside a node, so that what it declares comes into being only there. */
function liesWithin(declaration: ts.Node, node: ts.Node): boolean {
	return node.pos <= declaration.pos && declaration.end <= node.end;
}

/** Every name a binding pattern declares. */
function bindingNames(pattern: ts.BindingName, names: ts.Identifier[]): void {
	if (ts.isIdentifier(pattern)) names.push(pattern);
	else {
		for (const element of pattern.elements) {
			if (ts.isBindingElement(element)) bindingNames(element.name, names);
		}
	}
}

/** A member of a class or of an object literal that can carry a `#private` name: a field, a method, or an accessor. */
function isClassMember(
	node: ts.Node,
): node is ts.PropertyDeclaration | ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration {
	return (
		ts.isPropertyDeclaration(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isGetAccessorDeclaration(node) ||
		ts.isSetAccessorDeclaration(node)
	);
}

/** Whether a property is declared with the `accessor` keyword. */
function isAutoAccessor(property: ts.PropertyDeclaration): boolean {
	return ts.getModifiers(property)?.some((modifier) => modifier.kind === ts.SyntaxKind.AccessorKeyword) === true;
}

/**
 * How a message names what a declaration declares: `"Box"`, `"#count"`, or `"return"`, and
 * `this declaration` when it has no name.
 */
function named(declaration: ts.Node): string {
	const name = (declaration as ts.NamedDeclaration).name;
	if (name === undefined) return "this declaration";
	const text = ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : name.getText();
	return `"${text}"`;
}

/**
 * What every report of 9017 says about why: the compiler emits the helper functions a construct
 * needs above the function a script is compiled as, and the sandbox loads the body of that
 * function alone.
 */
const WITHOUT_HELPERS =
	"the script is compiled for a runtime without it, and the helper functions that would stand in for it " +
	"do not reach the sandbox, so the first use would fail.";

function isAnyFunction(node: ts.Node): node is AnyFunction {
	return (
		ts.isArrowFunction(node) ||
		ts.isFunctionExpression(node) ||
		ts.isFunctionDeclaration(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isConstructorDeclaration(node) ||
		ts.isGetAccessor(node) ||
		ts.isSetAccessor(node)
	);
}

function isJSDoc(node: ts.Node): boolean {
	return node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
}

function unwrap(expression: ts.Expression): ts.Expression {
	let result = expression;
	while (TRANSPARENT_WRAPPERS.has(result.kind)) result = (result as ts.ParenthesizedExpression).expression;
	return result;
}

/**
 * A node and what stands around it once the wrappers that change nothing are stepped over: the
 * outermost of those wrappers, which is the node itself when there are none, and its parent.
 */
function beyondWrappers(node: ts.Node): { readonly child: ts.Node; readonly parent: ts.Node } {
	let child = node;
	while (child.parent !== undefined && TRANSPARENT_WRAPPERS.has(child.parent.kind)) {
		if ((child.parent as ts.ParenthesizedExpression).expression !== child) break;
		child = child.parent;
	}
	return { child, parent: child.parent };
}

/**
 * Whether a facade callable is invoked where it stands: the callee of a call expression, with only
 * wrappers in between. A member read off it, as the `call` of `ask.call(…)`, is no direct call.
 */
function isCalledDirectly(node: ts.Node): boolean {
	const { child, parent } = beyondWrappers(node);
	return ts.isCallExpression(parent) && parent.expression === child;
}

/**
 * Whether a node is the object of a member access: `files` in `files.read(…)` and in `files[key]`,
 * wrappers in between notwithstanding. The access itself says whether it is allowed.
 */
function isMemberObject(node: ts.Node): boolean {
	const { child, parent } = beyondWrappers(node);
	return (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === child;
}

/**
 * The `Reflect` of a call that is `Reflect.get(object, name)`, which reads a member by a computed
 * name; undefined for any other call.
 */
function reflectGetOf(call: ts.CallExpression): ts.Identifier | undefined {
	const callee = unwrap(call.expression);
	if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "get" || call.arguments.length === 0) return undefined;
	return ts.isIdentifier(callee.expression) && callee.expression.text === "Reflect" ? callee.expression : undefined;
}

/** Whether a node is the object a `Reflect.get` call reads from; that call reports what it reads. */
function isReflectTarget(node: ts.Node): boolean {
	const { child, parent } = beyondWrappers(node);
	return ts.isCallExpression(parent) && reflectGetOf(parent) !== undefined && parent.arguments[0] === child;
}

/** The left side of a destructuring assignment: an object or an array literal that is assigned to. */
function isDestructuringTarget(node: ts.Node): node is ts.ObjectLiteralExpression | ts.ArrayLiteralExpression {
	return ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node);
}

/**
 * Whether a node is what a destructuring reads the members of: the initializer of a declaration
 * whose name is an object binding pattern, or the right side of a destructuring assignment. The
 * members such a pattern takes are reported where the pattern takes them, so the object is left
 * alone here.
 */
function isDestructuredFrom(node: ts.Node): boolean {
	const { child, parent } = beyondWrappers(node);
	if (ts.isVariableDeclaration(parent)) return parent.initializer === child && ts.isObjectBindingPattern(parent.name);
	return (
		ts.isBinaryExpression(parent) &&
		parent.right === child &&
		parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
		isDestructuringTarget(parent.left)
	);
}

/**
 * Whether an identifier reads a value. A declaration name, a property name, a type reference, and
 * a label all name something instead. A shorthand property (`{ model }`) does read a value.
 */
function readsValue(identifier: ts.Identifier): boolean {
	const parent = identifier.parent;
	if (ts.isShorthandPropertyAssignment(parent)) return true;
	return (
		(parent as ts.NamedDeclaration).name !== identifier &&
		!ts.isTypeNode(parent) &&
		!ts.isQualifiedName(parent) &&
		!ts.isExpressionWithTypeArguments(parent) &&
		!ts.isBreakStatement(parent) &&
		!ts.isContinueStatement(parent) &&
		!ts.isLabeledStatement(parent)
	);
}

function isStatementContainer(node: ts.Node | undefined): node is StatementContainer {
	return node !== undefined && (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node));
}

function isLoop(statement: ts.Node): statement is LoopStatement {
	return (
		ts.isForStatement(statement) ||
		ts.isForInStatement(statement) ||
		ts.isForOfStatement(statement) ||
		ts.isWhileStatement(statement) ||
		ts.isDoStatement(statement)
	);
}

/** The text of a string literal or of a template literal without substitutions; undefined for anything else. */
function literalText(expression: ts.Expression | undefined): string | undefined {
	return expression !== undefined && ts.isStringLiteralLike(expression) ? expression.text : undefined;
}

/** The text of a property name written as an identifier, a string literal, or a template literal; undefined otherwise. */
function propertyNameText(name: ts.PropertyName): string | undefined {
	return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

/**
 * The name a property is reached under: an identifier, a string literal, a template literal
 * without substitutions, or a computed name that is one of those; undefined for anything else.
 */
function propertyKey(name: ts.PropertyName | ts.BindingName): string | undefined {
	const key = ts.isComputedPropertyName(name) ? name.expression : name;
	return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
}

/** Names the way a message lists them: `"read"`, or `"ask", "steer"`. */
function listing(names: readonly string[]): string {
	return names.map((name) => `"${name}"`).join(", ");
}

function isTrue(expression: ts.Expression): boolean {
	return expression.kind === ts.SyntaxKind.TrueKeyword;
}

/** Whether a type is made of nothing but strings: `string`, string literals, template literal types, or a union of those. */
function isStringType(type: ts.Type): boolean {
	if (type.flags & ts.TypeFlags.Union) return (type as ts.UnionType).types.every(isStringType);
	return (type.flags & ts.TypeFlags.StringLike) !== 0;
}

/**
 * The variable declaration a binding is declared by: a declaration of its own, or a binding
 * element in the pattern of one. A function, a class, or a parameter declares nothing whose value
 * is still being computed while the body around it runs.
 */
function declaratorOf(declaration: ts.Node): ts.VariableDeclaration | undefined {
	for (let node: ts.Node | undefined = declaration; node !== undefined; node = node.parent) {
		if (ts.isVariableDeclaration(node)) return node;
		if (!ts.isBindingElement(node) && !ts.isObjectBindingPattern(node) && !ts.isArrayBindingPattern(node)) return undefined;
	}
	return undefined;
}

/**
 * Whether a hole call stands inside the variable declaration that declares a binding. The binding
 * has no value where the hole runs: it is the `chosen` of `const chosen = await hole(…)`, or one
 * declared around a hole that sits in the body of a filled hole.
 */
function liesInsideDeclarator(declaration: ts.Node, call: ts.CallExpression): boolean {
	const declarator = declaratorOf(declaration);
	return declarator !== undefined && declarator.pos <= call.pos && call.end <= declarator.end;
}

/**
 * Whether a source file is the facade. TypeScript names a file by the path it was given, so the
 * paths are compared as they are first; a relative `facadePath` is taken as relative to the
 * working directory, which is where the compiler looks it up.
 */
function isFacadeFile(sourceFile: ts.SourceFile, facadePath: string): boolean {
	return sourceFile.fileName === facadePath || resolve(sourceFile.fileName) === resolve(facadePath);
}

function declaredIn(symbol: ts.Symbol, facadePath: string): boolean {
	return (symbol.getDeclarations() ?? []).some((declaration) => isFacadeFile(declaration.getSourceFile(), facadePath));
}

/**
 * Whether an expression is a channel the facade declares, told by the `send` the facade declares on
 * its type. The receiver of such a channel is handed the phase of the loop or of the call that
 * made it, since every event it mirrors is a request.
 */
function isFacadeChannel(checker: ts.TypeChecker, expression: ts.Expression, facadePath: string): boolean {
	const send = checker.getPropertyOfType(checker.getTypeAtLocation(expression), "send");
	return send !== undefined && declaredIn(send, facadePath);
}

/** The function a declaration the analyzer follows declares: itself, or the function it holds as its initializer. */
function phaseFunctionOf(declaration: ts.Declaration): PhaseFunction | undefined {
	const initializer =
		ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration) ? declaration.initializer : undefined;
	const node: ts.Node = initializer ?? declaration;
	return ts.isArrowFunction(node) ||
		ts.isFunctionExpression(node) ||
		ts.isFunctionDeclaration(node) ||
		ts.isMethodDeclaration(node)
		? node
		: undefined;
}

/**
 * How a function can take the phase of its caller: as a parameter after its own, or off its rest
 * array when its last parameter is one. A rest parameter that is a binding pattern names nothing to
 * take the wrapper off, so such a function cannot take the phase at all.
 */
function phaseParameterOf(node: PhaseFunction): PhaseParameter | undefined {
	const last = node.parameters.at(-1);
	if (last?.dotDotDotToken === undefined) return "parameter";
	return ts.isIdentifier(last.name) ? "rest" : undefined;
}

/**
 * The name of a declaration that can hold members: a variable, an interface, a class, a type
 * alias, an enum, a namespace, or a function.
 */
function holderName(node: ts.Node): string | undefined {
	const name =
		ts.isVariableDeclaration(node) ||
		ts.isInterfaceDeclaration(node) ||
		ts.isClassDeclaration(node) ||
		ts.isClassExpression(node) ||
		ts.isTypeAliasDeclaration(node) ||
		ts.isEnumDeclaration(node) ||
		ts.isModuleDeclaration(node) ||
		ts.isFunctionDeclaration(node)
			? node.name
			: undefined;
	return name !== undefined && ts.isIdentifier(name) ? name.text : undefined;
}

/** The name of the facade declaration a facade member belongs to, such as `files` for `files.read`. */
function facadeHolder(symbol: ts.Symbol, facadePath: string): string | undefined {
	for (const declaration of symbol.getDeclarations() ?? []) {
		if (!isFacadeFile(declaration.getSourceFile(), facadePath)) continue;
		for (let node: ts.Node | undefined = declaration.parent; node; node = node.parent) {
			const name = holderName(node);
			if (name !== undefined) return name;
		}
	}
	return undefined;
}

/** The object literal a persona is written as, directly, through a wrapper such as `as const`, or through the variable that holds it. */
function personaObject(persona: ts.Expression | undefined, checker: ts.TypeChecker): ts.ObjectLiteralExpression | undefined {
	if (persona === undefined) return undefined;
	const expression = unwrap(persona);
	if (ts.isObjectLiteralExpression(expression)) return expression;
	if (!ts.isIdentifier(expression)) return undefined;
	const declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;
	const initializer = declaration !== undefined && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
	const object = initializer === undefined ? undefined : unwrap(initializer);
	return object !== undefined && ts.isObjectLiteralExpression(object) ? object : undefined;
}

/** Whether an object literal has a property `primary` whose value is the literal `true`. */
function hasPrimaryTrue(object: ts.ObjectLiteralExpression): boolean {
	return object.properties.some((property) => {
		if (!ts.isPropertyAssignment(property) || !isTrue(property.initializer)) return false;
		return propertyNameText(property.name) === "primary";
	});
}

/**
 * Whether a node stands in the callback of an array method: inside an arrow function or a
 * function expression passed to `.map`, `["forEach"]`, and the like, at any depth in between.
 * The name of the method is read the same way it is written, as a member or in brackets.
 */
function insideArrayCallback(node: ts.Node): boolean {
	for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
		const call = ancestor.parent;
		if (!call || !ts.isCallExpression(call) || !call.arguments.some((argument) => argument === ancestor)) continue;
		const callee = unwrap(call.expression);
		if (ts.isPropertyAccessExpression(callee) && ARRAY_METHODS.has(callee.name.text)) return true;
		if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
			if (ARRAY_METHODS.has(callee.argumentExpression.text)) return true;
		}
	}
	return false;
}

function isStandaloneStatement(call: ts.CallExpression): boolean {
	return ts.isExpressionStatement(call.parent) && call.parent.expression === call;
}

/**
 * The statement part a hole is awaited inline in: the variable declaration or the assignment it
 * initializes, or the return statement it is the operand of. Undefined for any other shape.
 */
function awaitedHolder(call: ts.CallExpression): ts.Node | undefined {
	let awaited: ts.Node = call;
	while (TRANSPARENT_WRAPPERS.has(awaited.parent.kind)) awaited = awaited.parent;
	const awaitExpression = awaited.parent;
	if (!ts.isAwaitExpression(awaitExpression) || awaitExpression.expression !== awaited) return undefined;
	const holder = awaitExpression.parent;
	if (ts.isReturnStatement(holder) && holder.expression === awaitExpression) return holder;
	if (ts.isVariableDeclaration(holder) && holder.initializer === awaitExpression) return holder;
	if (
		ts.isBinaryExpression(holder) &&
		holder.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
		holder.right === awaitExpression
	) {
		return holder;
	}
	return undefined;
}

function nearestContainer(node: ts.Node): StatementContainer | undefined {
	for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
		if (isStatementContainer(ancestor)) return ancestor;
	}
	return undefined;
}

function addAll<T>(target: Set<T>, source: Iterable<T>): void {
	for (const item of source) target.add(item);
}

function union<T>(first: Iterable<T>, second: Iterable<T>): Set<T> {
	const result = new Set(first);
	addAll(result, second);
	return result;
}

function distinct<T>(items: readonly T[]): T[] {
	const result: T[] = [];
	for (const item of items) {
		if (!result.includes(item)) result.push(item);
	}
	return result;
}

/** Every function reached from `start` by following the calls their bodies make. */
function closure(start: Iterable<ScriptFunction>): Set<ScriptFunction> {
	const reached = new Set<ScriptFunction>();
	const queue = [...start];
	for (let index = 0; index < queue.length; index++) {
		const fn = queue[index];
		if (reached.has(fn)) continue;
		reached.add(fn);
		for (const callee of fn.bodyCalls) {
			if (!reached.has(callee)) queue.push(callee);
		}
	}
	return reached;
}

/** The markers standing in a function or in any function it calls, directly or through others. */
function reachableMarkers(fn: ScriptFunction): number[] {
	const markers = new Set<number>(fn.ownMarkers);
	for (const callee of closure(fn.bodyCalls)) addAll(markers, callee.ownMarkers);
	return [...markers];
}

/** Finds the wrapper function and, inside it, where the script starts. A file that is not wrapped is the script itself. */
function geometryOf(sourceFile: ts.SourceFile): Geometry {
	for (const statement of sourceFile.statements) {
		if (!ts.isFunctionDeclaration(statement) || statement.body === undefined) continue;
		const brace = statement.body.getStart(sourceFile);
		const head = sourceFile.text.indexOf("\n", brace);
		return head < 0
			? { root: statement.body, offset: brace + 1, lines: 0 }
			: { root: statement.body, offset: head + 1, lines: 1 };
	}
	return { root: sourceFile, offset: 0, lines: 0 };
}

/**
 * The facade callable a call expression invokes, or undefined when it is not one. Decide by where
 * the resolved declaration lives: a call counts only when the declaration of the invoked function
 * or method is in the file whose path is `facadePath`, so a script's own `ask` method on its own
 * class is left alone.
 */
export function classifyFacadeCall(
	call: ts.CallExpression,
	checker: ts.TypeChecker,
	facadePath: string,
): FacadeCallKind | undefined {
	const callee = unwrap(call.expression);
	const name = ts.isIdentifier(callee) ? callee : ts.isPropertyAccessExpression(callee) ? callee.name : undefined;
	if (name === undefined) return undefined;
	const symbol = checker.getSymbolAtLocation(name);
	if (symbol === undefined || !declaredIn(symbol, facadePath)) return undefined;
	if (ts.isIdentifier(callee)) return FACADE_FUNCTIONS.get(callee.text);
	if (!ts.isPropertyAccessExpression(callee)) return undefined;
	const method = FACADE_METHODS.get(callee.name.text);
	if (method !== undefined) return method;
	const holder = facadeHolder(symbol, facadePath);
	return holder === undefined ? undefined : FACADE_MEMBERS.get(holder)?.get(callee.name.text);
}
/** A statement control can jump out of: a loop, which can also be continued; a switch; or a labeled statement. */
interface JumpTarget {
	readonly label: string | undefined;
	readonly breaks: Set<number>;
	/** Loops only. */
	readonly continues: Set<number> | undefined;
}

/** What walking the body of a named function found: its first markers, and the markers current when it returns. */
interface FunctionEntry {
	/** The stand-in for "the function was just entered", which flows until the first marker of a path. */
	readonly sentinel: number;
	readonly first: Set<number>;
	readonly exit: Set<number>;
}

/**
 * Infers the edges between phases by walking statements. A marker that follows another gets an
 * edge from it; the last markers of the branches of an `if`, a `try`, or a `switch` precede what
 * follows; the last marker of a loop body gets an edge to the loop body's first marker, which
 * marks that phase as a loop; a `return`, `throw`, `break`, or `continue` ends the flow of its
 * block.
 *
 * The walk carries the set of phases that can be current. Negative numbers stand for points that
 * are no phase: a function just entered, or a loop body just entered. The first marker reached
 * from such a point is recorded against it, which is how the first markers of a function or of a
 * loop body are found.
 *
 * A named script function is walked as its own flow: a call to it leads from the phases current
 * at the call to its first markers, and its last markers flow on after the call. The body of an
 * inline function (an arrow function, a function expression, a method) continues from the phases
 * current where it stands.
 */
class PhaseFlow {
	readonly successors: number[][] = [];
	readonly loop: boolean[] = [];

	private readonly root: StatementList;
	private readonly markers: ReadonlyMap<ts.Node, Marker>;
	private readonly namedCalls: ReadonlyMap<ts.Node, ScriptFunction>;
	private readonly namedDeclarations: ReadonlySet<ts.Node>;
	private readonly edges: Set<number>[];
	private readonly looped: boolean[];
	private readonly entries = new Map<ScriptFunction, FunctionEntry>();
	private readonly sentinelFirst = new Map<number, Set<number>>();
	private nextSentinel = -1;
	private targets: JumpTarget[] = [];
	private returned: Set<number> = new Set();
	/** Every phase that was current at a statement the walk passed, in order: a catch clause starts from them. */
	private readonly seen: number[] = [];

	constructor(
		root: StatementList,
		markers: ReadonlyMap<ts.Node, Marker>,
		namedCalls: ReadonlyMap<ts.Node, ScriptFunction>,
		functions: readonly ScriptFunction[],
		phaseCount: number,
	) {
		this.root = root;
		this.markers = markers;
		this.namedCalls = namedCalls;
		this.namedDeclarations = new Set(functions.map((fn) => fn.declaration));
		this.edges = Array.from({ length: phaseCount }, () => new Set<number>());
		this.looped = Array.from({ length: phaseCount }, () => false);
	}

	run(): void {
		this.walkStatements(this.root.statements, new Set([this.newSentinel()]));
		for (let index = 0; index < this.edges.length; index++) {
			this.successors.push([...this.edges[index]].sort((left, right) => left - right));
			this.loop.push(this.looped[index]);
		}
	}

	private newSentinel(): number {
		const sentinel = this.nextSentinel;
		this.nextSentinel -= 1;
		this.sentinelFirst.set(sentinel, new Set<number>());
		return sentinel;
	}

	private addEdge(from: number, to: number): void {
		if (from !== to) this.edges[from]?.add(to);
	}

	private walkStatements(statements: readonly ts.Statement[], current: Set<number>): Set<number> {
		let flow = current;
		for (const statement of statements) {
			// Nothing reaches a statement after an unconditional return, throw, break, or continue.
			if (flow.size === 0) break;
			for (const phase of flow) {
				if (phase >= 0) this.seen.push(phase);
			}
			flow = this.walkStatement(statement, flow);
		}
		return flow;
	}

	private walkStatement(statement: ts.Statement, current: Set<number>, label?: string): Set<number> {
		if (ts.isBlock(statement)) return this.walkStatements(statement.statements, current);
		if (ts.isExpressionStatement(statement)) {
			const marker = this.markers.get(statement.expression);
			return marker === undefined ? this.walkExpression(statement.expression, current) : this.mark(marker.index, current);
		}
		if (ts.isIfStatement(statement)) {
			const after = this.walkExpression(statement.expression, current);
			const thenExit = this.walkStatement(statement.thenStatement, after);
			const elseExit = statement.elseStatement === undefined ? after : this.walkStatement(statement.elseStatement, after);
			return union(thenExit, elseExit);
		}
		if (isLoop(statement)) return this.walkLoop(statement, current, label);
		if (ts.isVariableStatement(statement)) {
			let exit = current;
			for (const declaration of statement.declarationList.declarations) {
				// A named function is walked where it is called, not where it is declared.
				if (!this.namedDeclarations.has(declaration)) exit = this.walkExpression(declaration.initializer, exit);
			}
			return exit;
		}
		if (ts.isReturnStatement(statement)) {
			const exit = this.walkExpression(statement.expression, current);
			addAll(this.returned, exit);
			return new Set();
		}
		if (ts.isThrowStatement(statement)) {
			this.walkExpression(statement.expression, current);
			return new Set();
		}
		if (ts.isBreakStatement(statement)) {
			const target = this.jumpTarget(statement.label?.text);
			if (target) addAll(target.breaks, current);
			return new Set();
		}
		if (ts.isContinueStatement(statement)) {
			const target = statement.label === undefined ? this.innermostLoop() : this.jumpTarget(statement.label.text);
			if (target?.continues) addAll(target.continues, current);
			return new Set();
		}
		if (ts.isTryStatement(statement)) return this.walkTry(statement, current);
		if (ts.isSwitchStatement(statement)) return this.walkSwitch(statement, current);
		if (ts.isLabeledStatement(statement)) {
			if (isLoop(statement.statement)) return this.walkStatement(statement.statement, current, statement.label.text);
			const target: JumpTarget = { label: statement.label.text, breaks: new Set<number>(), continues: undefined };
			this.targets.push(target);
			const exit = this.walkStatement(statement.statement, current);
			this.targets.pop();
			return union(exit, target.breaks);
		}
		// A function the top level declares under a name is walked when it is called.
		if (ts.isFunctionDeclaration(statement) && statement.parent === this.root) return current;
		return this.walkExpression(statement, current);
	}

	private walkLoop(statement: LoopStatement, current: Set<number>, label: string | undefined): Set<number> {
		let entry = current;
		if (ts.isForStatement(statement)) {
			const { initializer } = statement;
			if (initializer !== undefined) {
				if (ts.isVariableDeclarationList(initializer)) {
					for (const declaration of initializer.declarations) entry = this.walkExpression(declaration.initializer, entry);
				} else {
					entry = this.walkExpression(initializer, entry);
				}
			}
			entry = this.walkExpression(statement.condition, entry);
		} else if (ts.isForInStatement(statement) || ts.isForOfStatement(statement)) {
			entry = this.walkExpression(statement.expression, entry);
		} else if (ts.isWhileStatement(statement) || ts.isDoStatement(statement)) {
			entry = this.walkExpression(statement.expression, entry);
		}
		const target: JumpTarget = { label, breaks: new Set<number>(), continues: new Set<number>() };
		this.targets.push(target);
		const back = this.newSentinel();
		const bodyEntry = new Set(entry);
		bodyEntry.add(back);
		const bodyExit = this.walkStatement(statement.statement, bodyEntry);
		this.targets.pop();
		// The end of an iteration, and every continue, lead back to the first marker of the body.
		const first = this.sentinelFirst.get(back) ?? new Set<number>();
		for (const from of union(bodyExit, target.continues ?? [])) {
			if (from < 0) continue;
			for (const to of first) {
				this.addEdge(from, to);
				this.looped[to] = true;
			}
		}
		let exit: Set<number>;
		if (ts.isDoStatement(statement)) {
			// The body runs at least once; the expression decides what happens after it.
			exit = this.walkExpression(statement.expression, new Set(bodyExit));
		} else {
			// The body may not run at all, so what follows the loop is reached both from before it and from the end of its body.
			exit = union(entry, bodyExit);
			if (ts.isForStatement(statement)) exit = this.walkExpression(statement.incrementor, exit);
		}
		// A continue goes to the next iteration, which may be none, so its phases flow on past the loop too.
		addAll(exit, target.continues ?? []);
		addAll(exit, target.breaks);
		exit.delete(back);
		return exit;
	}

	private walkTry(statement: ts.TryStatement, current: Set<number>): Set<number> {
		const seenFrom = this.seen.length;
		const tryExit = this.walkStatement(statement.tryBlock, current);
		// An exception can leave the try block wherever one of its phases is current.
		const catchEntry = new Set(current);
		for (let index = seenFrom; index < this.seen.length; index++) catchEntry.add(this.seen[index]);
		const catchExits =
			statement.catchClause === undefined ? [] : [this.walkStatement(statement.catchClause.block, new Set(catchEntry))];
		if (statement.finallyBlock !== undefined) {
			const finallyEntry = new Set(this.seen.slice(seenFrom));
			addAll(finallyEntry, current);
			addAll(finallyEntry, tryExit);
			for (const catchExit of catchExits) addAll(finallyEntry, catchExit);
			const finallyExit = this.walkStatement(statement.finallyBlock, finallyEntry);
			// A try that always returns or throws does not go on after its finally block.
			const completes = tryExit.size > 0 || catchExits.some((catchExit) => catchExit.size > 0);
			return completes ? finallyExit : new Set();
		}
		const exit = new Set(tryExit);
		for (const catchExit of catchExits) addAll(exit, catchExit);
		return exit;
	}

	private walkSwitch(statement: ts.SwitchStatement, current: Set<number>): Set<number> {
		const entry = this.walkExpression(statement.expression, current);
		const target: JumpTarget = { label: undefined, breaks: new Set<number>(), continues: undefined };
		this.targets.push(target);
		const exit = new Set<number>();
		// A clause is reached either by matching the switch value or by falling through from the clause before it.
		let clauseEntry = new Set(entry);
		for (const clause of statement.caseBlock.clauses) {
			const clauseExit = this.walkStatements(clause.statements, clauseEntry);
			addAll(exit, clauseExit);
			clauseEntry = union(entry, clauseExit);
		}
		this.targets.pop();
		addAll(exit, target.breaks);
		return exit;
	}

	private jumpTarget(label: string | undefined): JumpTarget | undefined {
		if (label === undefined) return this.targets.at(-1);
		for (let index = this.targets.length - 1; index >= 0; index--) {
			if (this.targets[index].label === label) return this.targets[index];
		}
		return undefined;
	}

	private innermostLoop(): JumpTarget | undefined {
		for (let index = this.targets.length - 1; index >= 0; index--) {
			if (this.targets[index].continues !== undefined) return this.targets[index];
		}
		return undefined;
	}

	/** Returns the phases current after an expression: those before it, plus the last ones of every named function it calls. */
	private walkExpression(node: ts.Node | undefined, current: Set<number>): Set<number> {
		const exit = new Set(current);
		if (node !== undefined) this.walkInline(node, current, exit);
		return exit;
	}

	/** Walks what a node nests: the bodies of inline functions and the calls of named script functions. */
	private walkInline(node: ts.Node, current: Set<number>, exit: Set<number>): void {
		const fn = this.namedCalls.get(node);
		if (fn !== undefined) {
			this.inlineCall(fn, current, exit);
			return;
		}
		if (isAnyFunction(node)) {
			if (node.body !== undefined) this.walkFunctionBody(node.body, current);
			return;
		}
		ts.forEachChild(node, (child) => {
			this.walkInline(child, current, exit);
			return undefined;
		});
	}

	private inlineCall(fn: ScriptFunction, current: Set<number>, exit: Set<number>): void {
		const entry = this.enter(fn);
		const pending = [...current].filter((phase) => phase < 0);
		for (const from of current) {
			if (from >= 0) {
				for (const to of entry.first) this.addEdge(from, to);
			} else {
				// The first markers of the function are also the first ones reached from that point.
				const reached = this.sentinelFirst.get(from);
				if (reached) addAll(reached, entry.first);
			}
		}
		// A phase inside the function can be current when it throws, and it flows on after the call returns.
		for (const index of fn.reachableMarkers) this.seen.push(index);
		// When every path through the function passes a marker, the point the call started from has had its first marker.
		if (!entry.exit.has(entry.sentinel)) {
			for (const sentinel of pending) exit.delete(sentinel);
		}
		for (const phase of entry.exit) {
			if (phase >= 0) exit.add(phase);
		}
	}

	/** Walks the body of a named function once, from its entry; later calls reuse what the first walk found. */
	private enter(fn: ScriptFunction): FunctionEntry {
		const known = this.entries.get(fn);
		if (known) return known;
		const sentinel = this.newSentinel();
		const entry: FunctionEntry = {
			sentinel,
			first: this.sentinelFirst.get(sentinel) ?? new Set<number>(),
			exit: new Set<number>(),
		};
		// Recorded before the walk, so a function that calls itself shares the same entry.
		this.entries.set(fn, entry);
		const walk = this.walkFunctionBody(fn.body, new Set([sentinel]));
		addAll(entry.exit, walk.exit);
		addAll(entry.exit, walk.returned);
		return entry;
	}

	/** Walks the body of a function as a flow of its own; the labels and returns of the flow around it do not reach into it. */
	private walkFunctionBody(body: ts.Block | ts.Expression, current: Set<number>): { exit: Set<number>; returned: Set<number> } {
		const outerReturned = this.returned;
		const outerTargets = this.targets;
		this.returned = new Set<number>();
		this.targets = [];
		const exit = ts.isBlock(body) ? this.walkStatements(body.statements, current) : this.walkExpression(body, current);
		const returned = this.returned;
		this.returned = outerReturned;
		this.targets = outerTargets;
		return { exit, returned };
	}

	private mark(marker: number, current: Set<number>): Set<number> {
		for (const from of current) {
			if (from < 0) {
				const reached = this.sentinelFirst.get(from);
				if (reached) reached.add(marker);
			} else {
				this.addEdge(from, marker);
			}
		}
		return new Set([marker]);
	}
}

/** Walks one script: collects what its syntax tree holds, checks the rules, and assembles the analysis. */
class Analyzer {
	private readonly sourceFile: ts.SourceFile;
	private readonly checker: ts.TypeChecker;
	private readonly facadePath: string;
	private readonly mode: "run" | "eval";
	private readonly reserved: ReadonlySet<string>;
	private readonly root: StatementList;
	private readonly scriptOffset: number;
	private readonly scriptLines: number;
	private readonly diagnostics: Diagnostic[] = [];
	/** Every facade call, in source order. */
	private readonly calls: FacadeCall[] = [];
	/** Every marker with a literal name, in source order. */
	private readonly markers: Marker[] = [];
	private readonly markerByCall = new Map<ts.Node, Marker>();
	/** The markers that are statements of their own in a block or a switch clause, by that container. */
	private readonly markersIn = new Map<ts.Node, Marker[]>();
	/** Phase names in order of first appearance; the index in this list is the phase index. */
	private readonly phaseNames: string[] = [];
	private readonly functions: ScriptFunction[] = [];
	private readonly functionByDeclaration = new Map<ts.Node, ScriptFunction>();
	/** The functions each top-level statement holds, by that statement. */
	private readonly functionsIn = new Map<ts.Node, ScriptFunction[]>();
	/** Every call of a script function the analyzer resolved, by its name, by the member it names, or through an alias. */
	private readonly callsTo = new Map<ts.Node, ScriptFunction>();
	/** Every call of a named function, which the phase graph follows to where the function is called. */
	private readonly namedCalls = new Map<ts.Node, ScriptFunction>();
	/** Every `function` declaration, wherever it stands, by the declaration. */
	private readonly hoisted = new Map<ts.FunctionDeclaration, HoistedFunction>();
	private readonly hoistedBySymbol = new Map<ts.Symbol, HoistedFunction>();
	/** The `const` bindings that hold a hoisted function under another name, by the binding. */
	private readonly aliases = new Map<ts.Symbol, HoistedFunction>();
	/** What may be uninitialized when each hoisted function runs, found once the walk is over. */
	private readonly entries = new Map<HoistedFunction, Entry>();
	private readonly modelUses: { readonly text: string; readonly start: number }[] = [];
	private readonly holes: HoleInfo[] = [];
	private readonly agentNames: string[] = [];
	private readonly agentRefs: AgentRef[] = [];
	/** The phases the plan gives each function, in index order: every phase whose range calls it. */
	private readonly functionPhases = new Map<ScriptFunction, number[]>();
	/** The `for await` loops over a channel of the facade, whose receivers are handed the phase of the loop. */
	private readonly receivers: ts.ForOfStatement[] = [];
	private readonly callPhases = new Map<ts.Node, CallPhase>();
	private readonly phaseFunctions = new Map<PhaseFunction, PhaseOfFunction>();

	constructor(
		sourceFile: ts.SourceFile,
		checker: ts.TypeChecker,
		facadePath: string,
		mode: "run" | "eval",
		reserved: ReadonlySet<string>,
	) {
		const geometry = geometryOf(sourceFile);
		this.sourceFile = sourceFile;
		this.checker = checker;
		this.facadePath = facadePath;
		this.mode = mode;
		this.reserved = reserved;
		this.root = geometry.root;
		this.scriptOffset = geometry.offset;
		this.scriptLines = geometry.lines;
	}

	run(): Analysis {
		this.registerFunctions();
		ts.forEachChild(this.root, this.visit);
		this.findEntries();
		this.indexMarkers();
		this.checkPhases();
		this.checkReservedNames();
		const counts = this.countSteps();
		this.assignPhases();
		this.checkWorldRuns();
		this.checkAgents();
		this.checkArtifacts();
		this.checkModels();
		this.checkAskTypes();
		this.checkHoles();

		this.diagnostics.sort(
			(left, right) => left.line - right.line || left.column - right.column || left.code.localeCompare(right.code),
		);
		const named = this.functions.filter((fn) => fn.named);
		const flow = new PhaseFlow(this.root, this.markerByCall, this.namedCalls, named, this.phaseNames.length);
		flow.run();
		const models: string[] = [];
		for (const use of [...this.modelUses].sort((left, right) => left.start - right.start)) {
			if (!models.includes(use.text)) models.push(use.text);
		}
		return {
			diagnostics: distinctDiagnostics(this.diagnostics),
			phases: this.phaseNames.map((name, index) => ({
				name,
				index,
				successors: flow.successors[index],
				asks: counts.asks[index],
				commands: counts.commands[index],
				loop: flow.loop[index],
			})),
			commands: distinct(
				this.calls
					.filter((entry) => entry.kind === "world.run")
					.map((entry) => literalText(entry.call.arguments[0]))
					.filter((command): command is string => command !== undefined),
			),
			holes: this.holes,
			agentNames: this.agentNames,
			agentRefs: this.agentRefs,
			models,
			askCount: this.calls.filter((entry) => entry.kind === "ask").length,
			callPhases: this.callPhases,
			phaseFunctions: this.phaseFunctions,
		};
	}

	/**
	 * Registers the functions the analyzer follows, before anything in the script calls them: the
	 * named functions of the top level, the members of a class or of an object literal wherever they
	 * stand, and every `function` declaration.
	 */
	private registerFunctions(): void {
		for (const statement of this.root.statements) {
			const found: { body: ts.Block | ts.Expression; declaration: ts.Declaration }[] = [];
			if (ts.isFunctionDeclaration(statement) && statement.name !== undefined && statement.body !== undefined) {
				found.push({ body: statement.body, declaration: statement });
			} else if (ts.isVariableStatement(statement)) {
				for (const declaration of statement.declarationList.declarations) {
					const initializer = declaration.initializer;
					const isFunction =
						initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
					if (ts.isIdentifier(declaration.name) && isFunction && initializer.body !== undefined) {
						found.push({ body: initializer.body, declaration });
					}
				}
			}
			const registered = found.map((item) => this.registerFunction(item.body, item.declaration, true));
			const members: ScriptFunction[] = [];
			const nested = (node: ts.Node): void => {
				if (isJSDoc(node)) return;
				if (ts.isFunctionDeclaration(node) && node.name !== undefined) this.registerHoisted(node, node.name);
				const body = memberBody(node);
				if (body !== undefined) members.push(this.registerFunction(body, node as ts.Declaration, false));
				ts.forEachChild(node, nested);
			};
			nested(statement);
			if (registered.length + members.length > 0) this.functionsIn.set(statement, [...registered, ...members]);
		}
	}

	private registerFunction(body: ts.Block | ts.Expression, declaration: ts.Declaration, named: boolean): ScriptFunction {
		const fn: ScriptFunction = {
			declaration,
			body,
			named,
			bodyCalls: new Set<ScriptFunction>(),
			steps: [],
			ownMarkers: [],
			reachableMarkers: [],
		};
		this.functions.push(fn);
		this.functionByDeclaration.set(declaration, fn);
		return fn;
	}

	private registerHoisted(declaration: ts.FunctionDeclaration, name: ts.Identifier): void {
		const fn: HoistedFunction = { declaration, calls: [], escaped: false };
		this.hoisted.set(declaration, fn);
		const symbol = this.checker.getSymbolAtLocation(name);
		if (symbol !== undefined) this.hoistedBySymbol.set(symbol, fn);
	}

	private readonly visit = (node: ts.Node): void => {
		if (isJSDoc(node)) return;
		if (ts.isIdentifier(node)) {
			if (readsValue(node)) {
				this.checkFacadeRead(node, node);
				this.noteNameUse(node);
				// The class of a `new` expression is reported at the whole expression, in checkConstruction.
				if (!(ts.isNewExpression(node.parent) && node.parent.expression === node)) this.checkGlobalReference(node);
			}
		} else if (ts.isPropertyAccessExpression(node)) {
			this.checkFacadeRead(node, node.name);
			this.checkClockMember(node);
		} else if (ts.isElementAccessExpression(node)) {
			this.checkFacadeElement(node);
		} else if (ts.isSpreadAssignment(node)) {
			this.checkFacadeSpread(node);
		} else if (ts.isBinaryExpression(node) && isDestructuringTarget(node.left)) {
			this.checkFacadeDestructuringAssignment(node);
		} else if (ts.isCallExpression(node)) {
			this.recordCall(node);
			this.checkReflectGet(node);
			this.checkFacadeHandover(node);
		} else if (ts.isNewExpression(node)) {
			this.checkConstruction(node);
		} else if (
			ts.isForOfStatement(node) &&
			node.awaitModifier !== undefined &&
			isFacadeChannel(this.checker, node.expression, this.facadePath)
		) {
			// The loop makes a receiver of the channel without a call the script wrote, so the loop stands for it.
			this.receivers.push(node);
		} else if (ts.isObjectBindingPattern(node)) {
			this.checkFacadeDestructuring(node);
		} else if (ts.isDecorator(node)) {
			this.report("9017", node, `A decorator cannot be used, as the one on ${named(node.parent)} is: ${WITHOUT_HELPERS}`);
		} else if (ts.isPropertyDeclaration(node) && isAutoAccessor(node)) {
			this.report(
				"9017",
				node,
				`A property cannot be declared "accessor", as ${named(node)} is: ${WITHOUT_HELPERS} Declare a field instead.`,
			);
		} else if (isClassMember(node) && ts.isPrivateIdentifier(node.name)) {
			this.report(
				"9017",
				node.name,
				`A class member cannot be #private, as ${named(node)} is: ${WITHOUT_HELPERS} Declare it "private" instead.`,
			);
		} else if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
			ts.isPrivateIdentifier(node.left)
		) {
			this.report(
				"9017",
				node.left,
				`A "${node.left.text} in …" check cannot be used: ${WITHOUT_HELPERS} Check a property the class declares instead.`,
			);
		} else if (ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Using) !== 0) {
			// `await using` carries the same flag, beside the one of `const`.
			this.report(
				"9017",
				node,
				`A "using" declaration cannot be used: ${WITHOUT_HELPERS} Release what it holds where the block ends.`,
			);
		} else if (node.kind === ts.SyntaxKind.ImportKeyword && ts.isCallExpression(node.parent) && node.parent.expression === node) {
			this.report("9009", node.parent, "import() is not available in a workflow script.");
		}
		ts.forEachChild(node, this.visit);
	};

	private recordCall(call: ts.CallExpression): void {
		const kind = classifyFacadeCall(call, this.checker, this.facadePath);
		if (kind !== undefined) this.calls.push({ call, kind });
		const name = namedBy(call.expression);
		const fn = name === undefined ? undefined : this.functionOf(this.checker.getSymbolAtLocation(name));
		if (fn === undefined) return;
		this.callsTo.set(call, fn);
		if (fn.named) this.namedCalls.set(call, fn);
	}

	/**
	 * The script function a symbol names, or that an alias of one names: a `const` whose initializer
	 * is the name of the function, as `const task = go` is, or that of another such alias.
	 */
	private functionOf(symbol: ts.Symbol | undefined): ScriptFunction | undefined {
		const seen = new Set<ts.Symbol>();
		for (let current = symbol; current !== undefined && !seen.has(current); ) {
			seen.add(current);
			const declarations = current.getDeclarations() ?? [];
			for (const declaration of declarations) {
				const fn = this.functionByDeclaration.get(declaration);
				if (fn !== undefined) return fn;
			}
			const initializer = declarations.find(ts.isVariableDeclaration)?.initializer;
			const name = initializer === undefined ? undefined : namedBy(initializer);
			current = name === undefined ? undefined : this.checker.getSymbolAtLocation(name);
		}
		return undefined;
	}

	/**
	 * Follows a hoisted `function` by its name. A call of it is a call site; a `const` that holds it
	 * is an alias, whose calls are call sites too; and any other use of its value makes where it runs
	 * from unknown, so that no binding it did not declare itself is handed to a hole inside it.
	 */
	private noteNameUse(identifier: ts.Identifier): void {
		const symbol = this.checker.getSymbolAtLocation(identifier);
		if (symbol === undefined) return;
		const target = this.hoistedBySymbol.get(symbol) ?? this.aliases.get(symbol);
		if (target === undefined) return;
		const { child, parent } = beyondWrappers(identifier);
		if (ts.isCallExpression(parent) && parent.expression === child) {
			target.calls.push(parent);
			return;
		}
		const alias = ts.isVariableDeclaration(parent) && parent.initializer === child ? parent : undefined;
		if (alias !== undefined && ts.isIdentifier(alias.name) && (alias.parent.flags & ts.NodeFlags.Const) !== 0) {
			const bound = this.checker.getSymbolAtLocation(alias.name);
			if (bound !== undefined && !this.aliases.has(bound)) this.aliases.set(bound, target);
			return;
		}
		target.escaped = true;
	}

	/** The value symbol a name denotes. A shorthand property denotes the variable it names. */
	private valueSymbol(name: ts.Identifier | ts.PrivateIdentifier): ts.Symbol | undefined {
		return ts.isShorthandPropertyAssignment(name.parent)
			? this.checker.getShorthandAssignmentValueSymbol(name.parent)
			: this.checker.getSymbolAtLocation(name);
	}

	private isScriptSymbol(symbol: ts.Symbol | undefined): boolean {
		return (
			symbol !== undefined &&
			(symbol.getDeclarations() ?? []).some((declaration) => declaration.getSourceFile() === this.sourceFile)
		);
	}

	/** The kind of a member the facade declares, such as `files` for the `read` of `files.read`; undefined for any other member. */
	private facadeMember(symbol: ts.Symbol, member: string): FacadeCallKind | undefined {
		const method = FACADE_METHODS.get(member);
		if (method !== undefined) return method;
		const holder = facadeHolder(symbol, this.facadePath);
		return holder === undefined ? undefined : FACADE_MEMBERS.get(holder)?.get(member);
	}

	/**
	 * 9001: `node` is what the script reads and `name` the identifier that resolves it. A facade
	 * callable counts as read wherever it stands but as the callee of its own call, so binding it
	 * under another name, handing it to a function, or calling it through `call`, `apply`, or `bind`
	 * is refused: none of those the transform can tell apart from any other call, so the call would
	 * carry no site, no schema reference, and no place in the list of commands.
	 *
	 * A facade object, such as `files` or `world`, may stand as the object of a member access and
	 * wherever a destructuring reports the members it takes. Anywhere else it would hand out its
	 * members: `Reflect.get(world, "run")` and `{ ...world }` read them as well as `const w = world`
	 * does, and a call through what they make resolves to the script's own symbol.
	 */
	private checkFacadeRead(node: ts.Identifier | ts.PropertyAccessExpression, name: ts.Identifier | ts.PrivateIdentifier): void {
		const symbol = this.valueSymbol(name);
		if (symbol === undefined || !declaredIn(symbol, this.facadePath)) return;
		if (ts.isIdentifier(node) && this.isFacadeObject(symbol, node)) {
			if (isMemberObject(node) || isDestructuredFrom(node) || isReflectTarget(node)) return;
			this.report(
				"9001",
				node,
				`${node.text} is a facade object: call its members where the script needs them, ` +
					`as ${node.text}.…(…), instead of reading it as a value.`,
			);
			return;
		}
		const callable = ts.isIdentifier(node) ? FACADE_FUNCTIONS.has(node.text) : this.isFacadeCallable(symbol, name.text);
		if (!callable || isCalledDirectly(node)) return;
		this.report(
			"9001",
			node,
			`${node.getText(this.sourceFile)} is a facade callable: call it directly instead of reading it as a value.`,
		);
	}

	/** Whether a symbol is a facade object, one of the variables of the facade whose members are all callables. */
	private isFacadeObject(symbol: ts.Symbol, identifier: ts.Identifier): boolean {
		if (!FACADE_MEMBERS.has(identifier.text)) return false;
		return (symbol.getDeclarations() ?? []).some(
			(declaration) =>
				ts.isVariableDeclaration(declaration) &&
				ts.isIdentifier(declaration.name) &&
				declaration.name.text === identifier.text &&
				isFacadeFile(declaration.getSourceFile(), this.facadePath),
		);
	}

	/**
	 * 9001: a computed access reaches a facade callable, as `world["run"]` and `dev["ask"]` do. The
	 * transform tells a facade call by the member it names, which a computed access does not name.
	 * A key that is no literal may name any callable the object has.
	 */
	private checkFacadeElement(access: ts.ElementAccessExpression): void {
		const key = literalText(unwrap(access.argumentExpression));
		const taken = this.facadeCallablesIn(this.checker.getTypeAtLocation(access.expression), key);
		if (taken.length === 0) return;
		this.report("9001", access, this.readMessage(access, access.expression, taken, key));
	}

	/** 9001: `Reflect.get(object, name)` is a computed access in another form. */
	private checkReflectGet(call: ts.CallExpression): void {
		const reflect = reflectGetOf(call);
		if (reflect === undefined || this.isScriptSymbol(this.valueSymbol(reflect))) return;
		const [target, key] = call.arguments;
		if (target === undefined) return;
		const name = key === undefined ? undefined : literalText(unwrap(key));
		const taken = this.facadeCallablesIn(this.checker.getTypeAtLocation(target), name);
		if (taken.length === 0) return;
		this.report("9001", call, this.readMessage(call, target, taken, name));
	}

	/** 9001: spreading a value hands out its facade callables under their names, as `{ ...agent("x") }` does. */
	private checkFacadeSpread(spread: ts.SpreadAssignment): void {
		const taken = this.facadeCallablesIn(this.checker.getTypeAtLocation(spread.expression), undefined);
		if (taken.length === 0) return;
		this.report(
			"9001",
			spread,
			`${spread.getText(this.sourceFile)} hands out the facade callable ${listing(taken)}: ` +
				`call ${taken.length === 1 ? "it" : "them"} directly instead.`,
		);
	}

	/**
	 * 9001: a function of a global object, as `Object.values(…)` and `Reflect.ownKeys(…)` are, is
	 * given a value that holds facade callables. What it hands back has those under names of its
	 * own, which the transform cannot resolve to the facade, so a call through the result would
	 * carry no site. A function of the script keeps them as they are, so it may take such a value.
	 */
	private checkFacadeHandover(call: ts.CallExpression): void {
		if (reflectGetOf(call) !== undefined) return;
		const callee = unwrap(call.expression);
		if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return;
		if (this.isScriptSymbol(this.valueSymbol(callee.expression))) return;
		for (const argument of call.arguments) {
			if (ts.isSpreadElement(argument)) continue;
			const taken = this.facadeCallablesIn(this.checker.getTypeAtLocation(argument), undefined);
			if (taken.length === 0) continue;
			this.report(
				"9001",
				argument,
				`${argument.getText(this.sourceFile)} hands out the facade callable ${listing(taken)} to ` +
					`${callee.expression.text}.${callee.name.text}: call ${taken.length === 1 ? "it" : "them"} directly instead.`,
			);
		}
	}

	/**
	 * 9001: a destructuring assignment reads facade callables as values, as `({ read } = files)` and
	 * `({ nested: { read } } = box)` do. Its left side is written as an object literal, so the check
	 * of binding patterns does not see it.
	 */
	private checkFacadeDestructuringAssignment(assignment: ts.BinaryExpression): void {
		if (assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isObjectLiteralExpression(assignment.left)) return;
		this.checkFacadeTarget(assignment.left, this.checker.getTypeAtLocation(assignment.right));
	}

	/** The members of `type` that the object literal a destructuring assigns to reads. */
	private checkFacadeTarget(target: ts.ObjectLiteralExpression, type: ts.Type): void {
		for (const property of target.properties) {
			if (ts.isSpreadAssignment(property)) {
				const spread = this.facadeCallablesIn(type, undefined);
				if (spread.length > 0) {
					this.report(
						"9001",
						property,
						`${property.getText(this.sourceFile)} takes the facade callable ${listing(spread)}: ` +
							`call ${spread.length === 1 ? "it" : "them"} directly instead.`,
					);
				}
				continue;
			}
			const assigned = ts.isPropertyAssignment(property)
				? property.initializer
				: ts.isShorthandPropertyAssignment(property)
					? property
					: undefined;
			const key = propertyKey(property.name);
			if (assigned === undefined || key === undefined) continue;
			if (ts.isObjectLiteralExpression(assigned)) {
				const nested = this.checker.getPropertyOfType(type, key);
				if (nested !== undefined) this.checkFacadeTarget(assigned, this.checker.getTypeOfSymbol(nested));
			} else if (this.isFacadeCallableIn(type, key)) {
				this.report("9001", property, `${key} is a facade callable: call it directly instead of reading it as a value.`);
			}
		}
	}

	/**
	 * What the report of a computed access says: which callable it reads when its key names one, or
	 * which it can read when the key is computed, and how the script writes the call instead.
	 */
	private readMessage(node: ts.Node, holder: ts.Expression, taken: readonly string[], key: string | undefined): string {
		const text = node.getText(this.sourceFile);
		if (key !== undefined) return `${text} is a facade callable: call it directly instead of reading it as a value.`;
		return (
			`${text} can read the facade callable ${listing(taken)}: ` +
			`call ${taken.length === 1 ? "it" : "them"} directly instead, as ${holder.getText(this.sourceFile)}.${taken[0]}(…).`
		);
	}

	/**
	 * 9001: destructuring reads a facade callable as a value, as `const { read } = files` does. The
	 * calls of the binding resolve to the script's own symbol, so the transform would append no site
	 * to them. The members are read off the type the checker gives the pattern, whatever declares the
	 * pattern: a variable, a parameter of a function, a method, or a callback, a catch clause, or a
	 * binding element inside another pattern. A member of a type the script declares itself is left
	 * alone.
	 */
	private checkFacadeDestructuring(pattern: ts.ObjectBindingPattern): void {
		const type = this.checker.getTypeAtLocation(pattern);
		for (const element of pattern.elements) {
			if (element.dotDotDotToken !== undefined) {
				// A rest element takes every member, so it holds each callable the object has.
				const taken = this.facadeCallablesIn(type, undefined);
				if (taken.length > 0) {
					this.report(
						"9001",
						element,
						`${element.getText(this.sourceFile)} takes the facade callable ${listing(taken)}: ` +
							`call ${taken.length === 1 ? "it" : "them"} directly instead.`,
					);
				}
				continue;
			}
			const key = propertyKey(element.propertyName ?? element.name);
			if (key === undefined || !this.isFacadeCallableIn(type, key)) continue;
			this.report("9001", element, `${key} is a facade callable: call it directly instead of reading it as a value.`);
		}
	}

	/**
	 * The names of the facade callables that `type` holds under `key`, or under any of its members
	 * when `key` is undefined: a member that the facade declares, read wherever the object comes
	 * from, since a call through such a member resolves to the declaration of the facade.
	 */
	private facadeCallablesIn(type: ts.Type, key: string | undefined): string[] {
		const names = key === undefined ? this.checker.getPropertiesOfType(type).map((property) => property.name) : [key];
		return names.filter((name) => {
			const property = this.checker.getPropertyOfType(type, name);
			return property !== undefined && declaredIn(property, this.facadePath) && this.isFacadeCallable(property, name);
		});
	}

	/** Whether a facade callable is held under `key` of `type`. */
	private isFacadeCallableIn(type: ts.Type, key: string): boolean {
		return this.facadeCallablesIn(type, key).length > 0;
	}

	/**
	 * Whether a member the facade declares is one the script has to call directly: a callable,
	 * which the transform gives the phase of the call.
	 */
	private isFacadeCallable(property: ts.Symbol, member: string): boolean {
		return this.facadeMember(property, member) !== undefined;
	}

	/** 9009: a reference to a global the sandbox does not have or that breaks determinism. */
	private checkGlobalReference(identifier: ts.Identifier): void {
		if (!FORBIDDEN_GLOBALS.has(identifier.text) || this.isScriptSymbol(this.valueSymbol(identifier))) return;
		this.report("9009", identifier, `${identifier.text} is not available in a workflow script.`);
	}

	private checkClockMember(access: ts.PropertyAccessExpression): void {
		const object = access.expression;
		if (!ts.isIdentifier(object)) return;
		if (CLOCK_MEMBERS.get(object.text)?.has(access.name.text) !== true) return;
		if (this.isScriptSymbol(this.valueSymbol(object))) return;
		this.report("9009", access, `${access.getText(this.sourceFile)} is not deterministic, so a workflow script cannot use it.`);
	}

	/** 9009: a forbidden global is no more available as a constructor, and `new Date()` without arguments reads the clock. */
	private checkConstruction(creation: ts.NewExpression): void {
		const expression = creation.expression;
		if (!ts.isIdentifier(expression) || this.isScriptSymbol(this.valueSymbol(expression))) return;
		if (FORBIDDEN_GLOBALS.has(expression.text)) {
			this.report("9009", creation, `${expression.text} is not available in a workflow script.`);
		} else if (expression.text === "Date" && (creation.arguments === undefined || creation.arguments.length === 0)) {
			this.report("9009", creation, "new Date() without arguments reads the clock, so a workflow script cannot use it.");
		}
	}

	/** Gives every marker with a literal name its phase, indexed in order of first appearance. */
	private indexMarkers(): void {
		for (const { call, kind } of this.calls) {
			if (kind !== "phase") continue;
			const name = literalText(call.arguments[0]);
			if (name === undefined) continue;
			let index = this.phaseNames.indexOf(name);
			if (index < 0) {
				index = this.phaseNames.length;
				this.phaseNames.push(name);
			}
			const marker: Marker = { index, call };
			this.markers.push(marker);
			this.markerByCall.set(call, marker);
			const statement = call.parent;
			if (ts.isExpressionStatement(statement)) {
				let container = statement.parent;
				while (ts.isLabeledStatement(container)) container = container.parent;
				if (isStatementContainer(container)) {
					const siblings = this.markersIn.get(container) ?? [];
					siblings.push(marker);
					this.markersIn.set(container, siblings);
				}
			}
			const fn = this.ownerOf(call);
			if (fn !== undefined) fn.ownMarkers.push(index);
		}
	}

	/** 9002 and 9003. */
	private checkPhases(): void {
		if (this.mode !== "run") return;
		const phaseCalls = this.calls.filter((entry) => entry.kind === "phase");
		if (phaseCalls.length === 0) {
			this.diagnostics.push({ line: 1, column: 1, code: "9002", message: 'The script has no phase("…") marker.' });
			return;
		}
		for (const { call } of phaseCalls) {
			let message: string | undefined;
			if (literalText(call.arguments[0]) === undefined) message = "The name of a phase must be a string literal.";
			else if (insideArrayCallback(call)) message = "A phase marker must not sit inside an array-method callback.";
			else if (!isStandaloneStatement(call)) message = "A phase marker must be a statement of its own.";
			if (message !== undefined) this.report("9003", call, message);
		}
	}

	/**
	 * Counts the asks and the commands every phase owns, and reports 9004 for a phase that owns
	 * neither. A phase owns the steps after its marker in the chain of statement lists around
	 * them. A step inside a function the analyzer follows belongs to every phase whose range calls
	 * that function, by its name, by the member it is, or through an alias, following such calls
	 * through the functions they lead to. A function that nothing calls that way still belongs to the
	 * phase whose marker precedes its declaration.
	 *
	 * The phases a function is given that way are recorded, since they are the ones the plan gives
	 * every call site inside it (see `assignPhases`).
	 */
	private countSteps(): { asks: number[]; commands: number[] } {
		const count = this.phaseNames.length;
		const asks: number[] = Array.from({ length: count }, () => 0);
		const commands: number[] = Array.from({ length: count }, () => 0);
		const tally = (index: number, kind: FacadeCallKind): void => {
			if (kind === "ask") asks[index] += 1;
			else commands[index] += 1;
		};
		const rangeCalls: Set<ScriptFunction>[] = Array.from({ length: count }, () => new Set<ScriptFunction>());
		for (const entry of this.calls) {
			if (entry.kind !== "ask" && entry.kind !== "world.run") continue;
			const context = this.contextOf(entry.call);
			if (context === undefined) continue;
			if ("phase" in context) tally(context.phase.index, entry.kind);
			else context.function.steps.push(entry);
		}
		for (const [call, fn] of this.callsTo) {
			const context = this.contextOf(call);
			if (context === undefined) continue;
			if ("phase" in context) rangeCalls[context.phase.index].add(fn);
			else context.function.bodyCalls.add(fn);
		}
		// A function nothing calls still stands in the range of the marker before its declaration.
		for (const fn of this.functions) {
			const referenced = rangeCalls.some((range) => range.has(fn)) || this.functions.some((other) => other.bodyCalls.has(fn));
			const marker = referenced ? undefined : this.markerBefore(this.root, fn.declaration);
			if (marker !== undefined) rangeCalls[marker.index].add(fn);
		}
		for (const fn of this.functions) fn.reachableMarkers = reachableMarkers(fn);
		for (let index = 0; index < count; index++) {
			for (const fn of closure(rangeCalls[index])) {
				const phases = this.functionPhases.get(fn) ?? [];
				phases.push(index);
				this.functionPhases.set(fn, phases);
				for (const step of fn.steps) tally(index, step.kind);
			}
			if (asks[index] === 0 && commands[index] === 0) {
				this.report("9004", this.firstMarker(index), `Phase "${this.phaseNames[index]}" contains no ask and no world.run.`);
			}
		}
		return { asks, commands };
	}

	/**
	 * The phase the plan gives a call site: the marker that covers it, or the phases of the function
	 * it stands in. A site in such a function reads what the function was handed when the function
	 * takes the phase of its caller, and a name otherwise: when it stands outside the body, as a
	 * default value of a parameter does, or when the function cannot take it.
	 */
	private callPhaseOf(site: ts.Node): CallPhase {
		const context = this.contextOf(site);
		if (context === undefined) return { names: [], inherited: false };
		if ("phase" in context) return { names: [this.phaseNames[context.phase.index]], inherited: false };
		const { function: fn } = context;
		const names = (this.functionPhases.get(fn) ?? []).map((index) => this.phaseNames[index] as string);
		const node = phaseFunctionOf(fn.declaration);
		const taken = node === undefined ? undefined : this.phaseFunctions.get(node);
		return { names, inherited: taken !== undefined && liesWithin(site, fn.body) };
	}

	/**
	 * Gives every call site the phase the plan gives it, and says which functions take the phase of
	 * their caller.
	 *
	 * A request carries the phase of the place it was made from. Where that is a function that
	 * several phases call, which one it is depends on the caller, so the function takes the phase of
	 * its caller for a parameter and its call sites read it: one variable for the whole script
	 * cannot tell two branches apart once they interleave across an `await`. A function the plan
	 * gives one phase takes the parameter too, since a fill compiled later can call it from a phase
	 * the script does not know yet; it keeps that phase when no caller hands it one.
	 *
	 * A function takes the parameter when a facade call of its own needs a phase, or when it calls
	 * a function that does from a place no marker covers. A function that only calls one after its
	 * own marker, or that makes no request, is left as the script wrote it.
	 */
	private assignPhases(): void {
		/** The function whose body a site stands in, with no marker of that body before it. */
		const holderOf = (site: ts.Node): ScriptFunction | undefined => {
			const context = this.contextOf(site);
			return context !== undefined && "function" in context ? context.function : undefined;
		};
		/** The functions with a call of their own that needs a phase, a receiver loop included. */
		const needing = new Set<ScriptFunction>();
		for (const { call, kind } of this.calls) {
			if (PHASELESS.has(kind)) continue;
			const holder = holderOf(call);
			if (holder !== undefined) needing.add(holder);
		}
		for (const loop of this.receivers) {
			const holder = holderOf(loop);
			if (holder !== undefined) needing.add(holder);
		}
		/** What function each function hands the phase on to, where no marker of its body comes before the call. */
		const handsOn = new Map<ScriptFunction, Set<ScriptFunction>>();
		for (const [call, callee] of this.callsTo) {
			const holder = holderOf(call);
			if (holder === undefined) continue;
			const callees = handsOn.get(holder) ?? new Set<ScriptFunction>();
			callees.add(callee);
			handsOn.set(holder, callees);
		}
		/** The functions that take the phase, each with the function the transform changes and how it takes it. */
		const taking = new Map<ScriptFunction, { node: PhaseFunction; how: PhaseParameter }>();
		// A function takes the phase when its own calls need it or when it hands the phase to a function that
		// does, and only when it can: nothing is handed on through one that cannot, so a call of it is left
		// as the script wrote it. Nothing changes after the last round: two functions can call each other.
		for (let changed = true; changed; ) {
			changed = false;
			for (const fn of this.functions) {
				if (taking.has(fn)) continue;
				const node = phaseFunctionOf(fn.declaration);
				const how = node === undefined ? undefined : phaseParameterOf(node);
				if (node === undefined || how === undefined) continue;
				const forwards = [...(handsOn.get(fn) ?? [])].some((callee) => taking.has(callee));
				if (!needing.has(fn) && !forwards) continue;
				taking.set(fn, { node, how });
				changed = true;
			}
		}
		for (const [fn, { node, how }] of taking) {
			const phases = this.functionPhases.get(fn) ?? [];
			const fallback = phases.length === 1 ? (this.phaseNames[phases[0]] ?? "") : "";
			const parameters = node.parameters.filter((parameter) => parameter.dotDotDotToken === undefined).length;
			this.phaseFunctions.set(node, { how, parameters, fallback });
		}

		// A marker is a request of its own, which carries the phase it opens.
		for (const { call, kind } of this.calls) {
			if (kind === "phase") this.callPhases.set(call, { names: [literalText(call.arguments[0]) ?? ""], inherited: false });
			else this.callPhases.set(call, this.callPhaseOf(call));
		}
		for (const loop of this.receivers) this.callPhases.set(loop, this.callPhaseOf(loop));
		for (const [call, callee] of this.callsTo) {
			const node = phaseFunctionOf(callee.declaration);
			if (node !== undefined && this.phaseFunctions.has(node))
				this.callPhases.set(call, { ...this.callPhaseOf(call), callee: node });
		}
	}

	/** 9005. */
	private checkWorldRuns(): void {
		for (const { call, kind } of this.calls) {
			if (kind === "world.run" && literalText(call.arguments[0]) === undefined) {
				this.report("9005", call, "The command of world.run must be a string literal.");
			}
		}
	}

	/** 9006, the names of the agents, and the calls that read a definition file. */
	private checkAgents(): void {
		if (this.mode !== "run") return;
		for (const { call, kind } of this.calls) {
			if (kind !== "agent") continue;
			const name = literalText(call.arguments[0]);
			if (name === undefined || name.length === 0) continue;
			if (this.agentNames.includes(name)) {
				this.report("9006", call, `Another agent() call is already named "${name}"; give this agent a name of its own.`);
			} else {
				this.agentNames.push(name);
			}
			if (this.readsDefinition(call) && !this.agentRefs.some((reference) => reference.name === name)) {
				const { line, column } = this.position(call.getStart(this.sourceFile));
				this.agentRefs.push({ name, line, column });
			}
		}
	}

	/**
	 * Whether an `agent(…)` call whose name the compiler can read refers to the definition file of
	 * that name, which is so when it carries no system prompt of its own: it has no second
	 * argument, or a persona object whose type has no `system` property. A persona string is a
	 * prompt, whether written out or held in a variable.
	 */
	private readsDefinition(call: ts.CallExpression): boolean {
		const persona = call.arguments[1];
		if (persona === undefined) return true;
		const type = this.checker.getTypeAtLocation(persona);
		return !isStringType(type) && this.checker.getPropertyOfType(type, "system") === undefined;
	}

	/** 9007. Presets and report tags are checked against every id the script declares, so reports come last. */
	private checkArtifacts(): void {
		if (this.mode !== "run") return;
		const kinds = new Map<string, string>();
		const primary: string[] = [];
		for (const { call, kind } of this.calls) {
			if (!kind.startsWith("artifact.")) continue;
			const member = kind.slice("artifact.".length);
			const id = literalText(call.arguments[0]);
			if (id === undefined || !ARTIFACT_ID.test(id)) {
				this.report(
					"9007",
					call,
					"The id of an artifact must be a string literal of 1 to 64 characters, each of [A-Za-z0-9_.-].",
				);
			}
			if (id === undefined) continue;
			const known = kinds.get(id);
			if (known === undefined) {
				kinds.set(id, member);
				if (kinds.size > ARTIFACT_LIMIT) this.report("9007", call, `A run declares at most ${ARTIFACT_LIMIT} artifact ids.`);
			} else if (known !== member) {
				this.report("9007", call, `Artifact "${id}" is declared as both ${known} and ${member}; an id belongs to one kind.`);
			}
			if (PRESET_KINDS.has(member) && !this.isAtTopLevel(call)) {
				this.report(
					"9007",
					call,
					`Declare the ${member} "${id}" at the top level of the script, not inside a loop, callback, branch, or function.`,
				);
			}
			if (
				!primary.includes(id) &&
				call.arguments.slice(1).some((argument) => ts.isObjectLiteralExpression(argument) && hasPrimaryTrue(argument))
			) {
				if (primary.length > 0) {
					this.report("9007", call, `Artifact "${id}" is primary besides "${primary[0]}"; a run has one primary artifact.`);
				} else {
					primary.push(id);
				}
			}
		}
		for (const { call, kind } of this.calls) {
			if (kind !== "report" || call.arguments.length < 2) continue;
			const tag = literalText(call.arguments[1]);
			const known = tag === undefined ? undefined : kinds.get(tag);
			if (tag === undefined) this.report("9007", call, "The artifact tag of report() must be a string literal.");
			else if (known === undefined)
				this.report("9007", call, `report() tags "${tag}", which no chart, table, metrics, or board declares.`);
			else if (CONTENT_KINDS.has(known))
				this.report("9007", call, `report() tags "${tag}", a ${known} artifact; a tag names a chart, table, metrics, or board.`);
		}
	}

	/** Whether a node stands in the top-level statement list of the script, outside every block, clause, and function. */
	private isAtTopLevel(node: ts.Node): boolean {
		for (let ancestor = node.parent; ancestor && ancestor !== this.root; ancestor = ancestor.parent) {
			if (isStatementContainer(ancestor) || isAnyFunction(ancestor)) return false;
		}
		return true;
	}

	/** 9008, and the model ids: the argument of `model()` and the `model` of a persona. */
	private checkModels(): void {
		for (const { call, kind } of this.calls) {
			if (kind !== "model") continue;
			const argument = call.arguments[0];
			const id = literalText(argument);
			if (id === undefined) this.report("9008", call, 'The model id must be a string literal, as in model("provider/model").');
			else this.modelUses.push({ text: id, start: argument.getStart(this.sourceFile) });
		}
		if (this.mode !== "run") return;
		for (const { call, kind } of this.calls) {
			if (kind !== "agent") continue;
			for (const property of personaObject(call.arguments[1], this.checker)?.properties ?? []) {
				if (ts.isSpreadAssignment(property) || propertyNameText(property.name) !== "model") continue;
				const value: ts.Node = ts.isPropertyAssignment(property) ? property.initializer : property;
				if (ts.isCallExpression(value) && classifyFacadeCall(value, this.checker, this.facadePath) === "model") continue;
				const id = ts.isStringLiteralLike(value) ? value.text : undefined;
				if (id !== undefined) this.modelUses.push({ text: id, start: value.getStart(this.sourceFile) });
				else {
					this.report(
						"9008",
						value,
						'The model of a persona must be a string literal or a call such as model("provider/model").',
					);
				}
			}
		}
	}

	/** 9010: the type argument of an ask must be in the subset the schema module can describe. */
	private checkAskTypes(): void {
		for (const { call, kind } of this.calls) {
			const typeNode = call.typeArguments?.[0];
			if (kind !== "ask" || typeNode === undefined) continue;
			const result = typeToSchema(this.checker, this.checker.getTypeFromTypeNode(typeNode));
			if (!result.ok) this.report("9010", typeNode, result.message);
		}
	}

	/** 9011 and 9012, and the record of every unfilled hole. */
	private checkHoles(): void {
		if (this.mode !== "run") return;
		const phaseNames = new Set(this.phaseNames);
		const holeNames = new Set<string>();
		for (const { call, kind } of this.calls) {
			if (kind !== "hole") continue;
			const name = literalText(call.arguments[0]);
			const typeNode = call.typeArguments?.[0];
			const problem = this.holeProblem(call, name, typeNode, phaseNames, holeNames);
			if (problem !== undefined) this.report("9011", call, problem);
			if (name !== undefined) holeNames.add(name);
			const around = this.around(call);
			if (call.arguments.length < 3) this.holes.push(this.holeInfo(call, name ?? "", typeNode, around));
			else this.checkHoleBody(around, call, call.arguments[2]);
		}
	}

	/** The first rule a hole call breaks, in the order of the rule codes, or undefined when it breaks none. */
	private holeProblem(
		call: ts.CallExpression,
		name: string | undefined,
		typeNode: ts.TypeNode | undefined,
		phaseNames: ReadonlySet<string>,
		holeNames: ReadonlySet<string>,
	): string | undefined {
		if (typeNode === undefined) return "A hole needs an explicit type argument, as in hole<Answer>(…).";
		if (name === undefined || name.length > HOLE_NAME_LIMIT) {
			return `The name of a hole must be a string literal of at most ${HOLE_NAME_LIMIT} characters.`;
		}
		if (holeNames.has(name)) return `Another hole is already named "${name}"; a hole needs a name of its own.`;
		if (phaseNames.has(name)) return `The phase "${name}" has this name already; a hole needs a name of its own.`;
		if (awaitedHolder(call) === undefined) {
			return "Await a hole inline — `const value = await hole<T>(…)` or `return await hole<T>(…)` — and nowhere else.";
		}
		if (insideArrayCallback(call)) return "A hole must not sit inside an array-method callback.";
		return undefined;
	}

	private holeInfo(call: ts.CallExpression, name: string, typeNode: ts.TypeNode | undefined, around: Bindings): HoleInfo {
		const start = call.getStart(this.sourceFile);
		const { line, column } = this.position(start);
		const site = `L${line}C${column}`;
		return {
			id: `hole#${createHash("sha256").update(site).digest("hex").slice(0, 8)}`,
			name,
			typeName: typeNode === undefined ? "" : typeNode.getText(this.sourceFile),
			line,
			column,
			start: start - this.scriptOffset,
			end: call.getEnd() - this.scriptOffset,
			bindings: around.seen.map(({ symbol }) => ({
				name: symbol.getName(),
				type: this.checker.typeToString(
					this.checker.getTypeOfSymbolAtLocation(symbol, call),
					undefined,
					ts.TypeFormatFlags.NoTruncation,
				),
			})),
		};
	}

	/**
	 * The bindings around a hole call: those its fill sees, and those it does not get, each with
	 * why. A fill sees the script's own value symbols in scope at the call, declared before it, in
	 * order of declaration, as long as the fill can read them.
	 *
	 * It cannot read one that has no value where the hole runs: a binding the script declares after
	 * the hole, one whose own declaration encloses the hole and is still being computed, as the
	 * `chosen` of `const chosen = await hole(…)` is, and one that may still be uninitialized, since
	 * the hoisted function the hole stands in can be called before that binding is declared (see
	 * `findEntries`) or a `switch` can jump past its declaration. Nor one whose name the wrapper of
	 * a fill cannot take as a parameter: the name of a facade global, which the fill would read
	 * instead. Whatever is left out here is left out of the snapshot the transform writes.
	 */
	private around(call: ts.CallExpression): Bindings {
		const start = call.getStart(this.sourceFile);
		const enclosing = this.enclosingHoisted(call);
		const entry = enclosing === undefined ? undefined : this.entries.get(enclosing);
		const pending = this.pendingAt(call);
		const seen: Bindings["seen"] = [];
		const withheld: Bindings["withheld"] = new Map();
		for (const symbol of this.checker.getSymbolsInScope(call, ts.SymbolFlags.Value | ts.SymbolFlags.Alias)) {
			const declarations = symbol.getDeclarations() ?? [];
			let at = -1;
			let why: Withheld | undefined;
			for (const declaration of declarations) {
				if (declaration.getSourceFile() !== this.sourceFile) continue;
				const position = declaration.getStart(this.sourceFile);
				// The wrapper's own function name is not the script's.
				if (position < this.scriptOffset) continue;
				if (liesInsideDeclarator(declaration, call)) why ??= "enclosing";
				else if (position >= start) why ??= "after";
				else if (at < 0 || position < at) at = position;
			}
			if (at < 0) {
				if (why !== undefined) withheld.set(symbol, why);
				continue;
			}
			why = this.withheldReason(symbol, declarations, call, enclosing, entry, pending);
			if (why === undefined) seen.push({ symbol, at });
			else withheld.set(symbol, why);
		}
		return { seen: seen.sort((left, right) => left.at - right.at), withheld };
	}

	/**
	 * The hoisted `function` declaration a node stands in, the nearest one; undefined at the top
	 * level or inside functions that are not hoisted.
	 */
	private enclosingHoisted(node: ts.Node): HoistedFunction | undefined {
		for (let ancestor: ts.Node | undefined = node; ancestor !== undefined && ancestor !== this.root; ancestor = ancestor.parent) {
			const enclosing = this.hoisted.get(ancestor as ts.FunctionDeclaration);
			if (enclosing !== undefined) return enclosing;
		}
		return undefined;
	}

	/**
	 * Finds what may be uninitialized when each hoisted function runs, once the walk has collected
	 * its calls: the bindings that a call of it can be reached before, which are those not yet
	 * declared where the call stands and those that may be uninitialized where the call stands, so
	 * also everything that holds for the hoisted function the call stands in. The calls are followed
	 * until nothing changes, since functions call each other. A function whose value went anywhere
	 * but a call or a plain alias can run from anywhere: everything is unknown for it.
	 */
	private findEntries(): void {
		const entries = new Map<HoistedFunction, Entry>();
		for (const fn of this.hoisted.values()) entries.set(fn, { pending: new Set<ts.Symbol>(), unknown: fn.escaped });
		const atCall = new Map<ts.Node, Set<ts.Symbol>>();
		// Every round follows the calls again; the rounds end with one that changed nothing.
		for (let changed = true; changed; ) {
			changed = false;
			for (const [fn, entry] of entries) {
				if (entry.unknown) continue;
				for (const call of fn.calls) {
					let pending = atCall.get(call);
					if (pending === undefined) {
						pending = this.pendingAt(call);
						atCall.set(call, pending);
					}
					const around = this.enclosingHoisted(call);
					const outer = around === undefined ? undefined : entries.get(around);
					// What may be uninitialized where the call stands, and what may be where the hoisted function around it runs from.
					const may = outer?.unknown ? [] : [...pending, ...(outer?.pending ?? [])];
					for (const symbol of may) {
						if (entry.pending.has(symbol)) continue;
						entry.pending.add(symbol);
						changed = true;
					}
					if (outer?.unknown) {
						entry.unknown = true;
						changed = true;
						break;
					}
				}
			}
		}
		for (const [fn, entry] of entries) this.entries.set(fn, entry);
	}

	/**
	 * The bindings in scope at a node that may not have their value when the code there runs: one
	 * whose declaration the text has not reached, since the node stands before it or in it, and one
	 * a `switch` can jump past. A binding that has its value from the start is left out: a function,
	 * a parameter, or one declared with `var`.
	 */
	private pendingAt(node: ts.Node): Set<ts.Symbol> {
		const start = node.getStart(this.sourceFile);
		const pending = new Set<ts.Symbol>();
		for (const symbol of this.checker.getSymbolsInScope(node, ts.SymbolFlags.Value)) {
			if (
				(symbol.getDeclarations() ?? []).some((declaration) => this.declaredLate(declaration) && start < declaration.getEnd())
			) {
				pending.add(symbol);
			}
		}
		for (const symbol of this.skippedBySwitch(node)) pending.add(symbol);
		return pending;
	}

	/**
	 * Whether a declaration declares a binding that has no value until the text reaches it: a `let`,
	 * a `const`, a class, or an enum of the script.
	 */
	private declaredLate(declaration: ts.Node): boolean {
		if (declaration.getSourceFile() !== this.sourceFile) return false;
		if (ts.isClassDeclaration(declaration) || ts.isEnumDeclaration(declaration)) return true;
		return ts.isVariableDeclaration(declaration) && (declaration.parent.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0;
	}

	/**
	 * Why a binding the text declares before a hole is still not handed to its fill; undefined when
	 * it is. A binding a hoisted function declares outside itself is dropped as soon as one call of
	 * the function can come before its declaration.
	 */
	private withheldReason(
		symbol: ts.Symbol,
		declarations: readonly ts.Node[],
		call: ts.CallExpression,
		enclosing: HoistedFunction | undefined,
		entry: Entry | undefined,
		pending: ReadonlySet<ts.Symbol>,
	): Withheld | undefined {
		const name = symbol.getName();
		if (!FILL_PARAMETER.test(name) || this.reserved.has(name) || TAKEN.has(name)) return "name";
		if (enclosing !== undefined && entry !== undefined) {
			const outside = declarations.some(
				(declaration) => this.declaredLate(declaration) && !liesWithin(declaration, enclosing.declaration),
			);
			if (outside && (entry.unknown || entry.pending.has(symbol))) return "uninitialized";
		}
		if (pending.has(symbol)) return this.skippedBySwitch(call).includes(symbol) ? "switch" : "uninitialized";
		return undefined;
	}

	/**
	 * The bindings that a clause of a `switch` around a node declares before the clause the node
	 * stands in: a `switch` can reach a clause directly, past what an earlier clause declares.
	 */
	private skippedBySwitch(node: ts.Node): ts.Symbol[] {
		const skipped: ts.Symbol[] = [];
		for (let child = node, parent = node.parent; parent !== undefined; child = parent, parent = parent.parent) {
			if (!ts.isCaseBlock(parent)) continue;
			const clause = parent.clauses.indexOf(child as ts.CaseClause | ts.DefaultClause);
			for (const earlier of parent.clauses.slice(0, clause)) {
				for (const statement of earlier.statements) skipped.push(...this.lateSymbolsIn(statement));
			}
		}
		return skipped;
	}

	/**
	 * The symbols a statement declares bindings under that start late, as `const skipped = 1` and
	 * `class Skipped {}` do.
	 */
	private lateSymbolsIn(statement: ts.Statement): ts.Symbol[] {
		const declarations: readonly ts.Node[] = ts.isVariableStatement(statement)
			? statement.declarationList.declarations
			: [statement];
		const found: ts.Symbol[] = [];
		for (const declaration of declarations) {
			const name = (declaration as ts.NamedDeclaration).name;
			if (name === undefined || !this.declaredLate(declaration) || !ts.isIdentifier(name)) continue;
			const symbol = this.checker.getSymbolAtLocation(name);
			if (symbol !== undefined) found.push(symbol);
		}
		return found;
	}

	/**
	 * 9012: the body of a hole reads a binding that the hole does not hand to it, since it has no
	 * value where the hole runs, or since the fill would read something else under that name. The
	 * body is read as the script writes it, so this holds for a fill compiled in place as well.
	 */
	private checkHoleBody(around: Bindings, call: ts.CallExpression, body: ts.Expression): void {
		if (!isAnyFunction(body)) return;
		const handed = new Set(around.seen.map(({ symbol }) => symbol));
		const unread = new Map<Withheld, string[]>();
		// The report stands where the body first reads such a binding, which for a fill is inside the fill.
		let first: ts.Node | undefined;
		const visit = (node: ts.Node): void => {
			if (ts.isIdentifier(node) && readsValue(node)) {
				const symbol = this.valueSymbol(node);
				const own = (symbol?.getDeclarations() ?? []).every((declaration) => liesWithin(declaration, body));
				const why = symbol === undefined ? undefined : around.withheld.get(symbol);
				if (symbol !== undefined && !own && why !== undefined && !handed.has(symbol)) {
					const names = unread.get(why) ?? [];
					if (!names.includes(node.text)) names.push(node.text);
					unread.set(why, names);
					first ??= node;
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(body);
		if (unread.size === 0 || first === undefined) return;

		const enclosing = this.enclosingHoisted(call);
		const holder = enclosing?.declaration.name?.text ?? "";
		const unknown = enclosing !== undefined && this.entries.get(enclosing)?.unknown === true;
		const read = (why: Withheld): string => `The body of the hole reads ${listing(unread.get(why) ?? [])}`;
		const said: string[] = [];
		const gone = [...(unread.get("after") ?? []), ...(unread.get("enclosing") ?? [])];
		if (gone.length > 0) said.push(`The body of the hole reads ${listing(gone)}, which has no value when the hole runs.`);
		const maybe = unread.get("uninitialized") ?? [];
		if (maybe.length > 0 && unknown === true) {
			said.push(
				`${read("uninitialized")}, which may have no value when the hole runs: the function "${holder}" ` +
					"that holds the hole is passed around as a value, so where it runs from cannot be told.",
			);
		} else if (maybe.length > 0) {
			const one = maybe.length === 1;
			said.push(
				`${read("uninitialized")}, which may have no value when the hole runs: ` +
					`the function "${holder}" can run before ${one ? "it is" : "they are"} declared.`,
			);
		}
		const skipped = unread.get("switch") ?? [];
		if (skipped.length > 0) {
			said.push(
				`${read("switch")}, which may have no value when the hole runs: a switch can reach the hole past the declaration.`,
			);
		}
		const named = unread.get("name") ?? [];
		if (named.length > 0) {
			said.push(
				`${read("name")}, which a fill cannot read: the facade has a global of ` +
					`${named.length === 1 ? "that name" : "each of those names"}, which the fill would read instead. ` +
					`Give ${named.length === 1 ? "the binding" : "the bindings"} another name.`,
			);
		}
		this.report("9012", first, said.join(" "));
	}

	/**
	 * Where a node stands: in the range of the nearest marker that precedes it in the chain of
	 * statement lists around it, in the body of a function the analyzer follows, or at the top
	 * level before the first marker.
	 */
	private contextOf(node: ts.Node): Context | undefined {
		const fn = this.ownerOf(node);
		for (
			let container = nearestContainer(node);
			container !== undefined && container !== this.root;
			container = nearestContainer(container)
		) {
			const marker = this.markerBefore(container, node);
			if (marker !== undefined) return { phase: marker };
			if (container === fn?.body) return { function: fn };
		}
		if (fn !== undefined) return { function: fn };
		const marker = this.markerBefore(this.root, node);
		return marker === undefined ? undefined : { phase: marker };
	}

	/**
	 * The function the analyzer follows whose declaration holds a node, the innermost one, when it
	 * stands in one.
	 */
	private ownerOf(node: ts.Node): ScriptFunction | undefined {
		let statement: ts.Node = node;
		while (statement.parent && statement.parent !== this.root) statement = statement.parent;
		let found: ScriptFunction | undefined;
		for (const fn of this.functionsIn.get(statement) ?? []) {
			if (
				fn.declaration.pos <= node.pos &&
				node.end <= fn.declaration.end &&
				(found === undefined || found.declaration.pos < fn.declaration.pos)
			) {
				found = fn;
			}
		}
		return found;
	}

	/**
	 * 9016: a binding of the top level of the script may not have the name of a facade global, nor
	 * one the sandbox keeps for its own, nor one it declares around the script.
	 */
	private checkReservedNames(): void {
		for (const statement of this.root.statements) {
			const names: ts.Identifier[] = [];
			if (ts.isVariableStatement(statement)) {
				for (const declaration of statement.declarationList.declarations) bindingNames(declaration.name, names);
			} else if (
				(ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) &&
				statement.name !== undefined
			) {
				names.push(statement.name);
			}
			for (const name of names) {
				if (name.text.startsWith(PRIVATE_PREFIX)) {
					this.report(
						"9016",
						name,
						`"${name.text}" starts with two underscores, which the sandbox keeps for its own names: ` +
							"give what the script declares here another name.",
					);
				} else if (SANDBOX_NAMES.has(name.text)) {
					this.report(
						"9016",
						name,
						`"${name.text}" is one of the names the sandbox declares around the script ("tools" and "console"), so no binding of the top level can have it: ` +
							"give what the script declares here another name.",
					);
				} else if (this.reserved.has(name.text)) {
					this.report(
						"9016",
						name,
						`"${name.text}" is a name the facade declares, and the script runs in the scope of the facade: ` +
							"give what the script declares here another name.",
					);
				}
			}
		}
	}

	/** The last marker that is a statement of its own in `container` and ends before `node`. */
	private markerBefore(container: ts.Node, node: ts.Node): Marker | undefined {
		const start = node.getStart(this.sourceFile);
		let found: Marker | undefined;
		for (const marker of this.markersIn.get(container) ?? []) {
			if (marker.call.parent.end <= start) found = marker;
		}
		return found;
	}

	private firstMarker(index: number): ts.Node {
		return this.markers.find((marker) => marker.index === index)?.call ?? this.root;
	}

	/** A position in the script, 1-based. The wrapper's 0-based line is the script's 1-based line. */
	private position(offset: number): { line: number; column: number } {
		const { line, character } = ts.getLineAndCharacterOfPosition(this.sourceFile, offset);
		return { line: line + 1 - this.scriptLines, column: character + 1 };
	}

	private report(code: string, node: ts.Node, message: string): void {
		const { line, column } = this.position(node.getStart(this.sourceFile));
		this.diagnostics.push({ code, line, column, message });
	}
}

/**
 * Whether an operator assigns: `=`, or one that combines an assignment with an arithmetic or a
 * bitwise operation, as `+=` does.
 */
function isAssignment(operator: ts.SyntaxKind): boolean {
	return operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
}

/**
 * What a property of a destructuring assignment target stands for: the name of a shorthand
 * property, the value of any other property, or what a spread spreads.
 */
function assignedExpression(property: ts.ObjectLiteralElementLike): ts.Node | undefined {
	if (ts.isPropertyAssignment(property)) return property.initializer;
	if (ts.isShorthandPropertyAssignment(property)) return property.name;
	if (ts.isSpreadAssignment(property)) return property.expression;
	return undefined;
}

/**
 * The identifiers through which a hole body assigns to a binding of the script: one declared outside
 * the body, in a statement the script wrote. They are the targets of an assignment, of `++` and
 * `--`, and of a `for … in` or `for … of` that is no declaration, wherever they stand in the body,
 * nested functions included. A binding the body declares itself and the members of an object the
 * body reaches are left out: the first is the body's own, and the second is the script's object
 * still, which the body changes by reference.
 *
 * A fill compiled in place sees such a write type-check, since it stands where the hole does, but
 * runs as the parameter of a wrapper the prelude gives the bindings around the hole, so the write
 * never reaches the script. Each binding is named once, where the body first assigns to it.
 */
export function assignedOutside(body: ts.ArrowFunction | ts.FunctionExpression, checker: ts.TypeChecker): ts.Identifier[] {
	const file = body.getSourceFile();
	const found = new Map<ts.Symbol, ts.Identifier>();
	const take = (target: ts.Node): void => {
		if (ts.isParenthesizedExpression(target)) {
			take(target.expression);
			return;
		}
		if (ts.isIdentifier(target)) {
			const symbol = checker.getSymbolAtLocation(target);
			const outside =
				symbol !== undefined &&
				(symbol.getDeclarations() ?? []).some(
					(declaration) => declaration.getSourceFile() === file && !liesWithin(declaration, body),
				);
			if (outside && !found.has(symbol)) found.set(symbol, target);
		} else if (ts.isObjectLiteralExpression(target)) {
			for (const property of target.properties) {
				const assigned = assignedExpression(property);
				if (assigned !== undefined) take(assigned);
			}
		} else if (ts.isArrayLiteralExpression(target)) {
			for (const element of target.elements) {
				if (element !== undefined) take(ts.isSpreadElement(element) ? element.expression : element);
			}
		}
	};
	const visit = (node: ts.Node): void => {
		if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) take(node.left);
		else if (
			(ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
			(node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
		) {
			take(node.operand);
		} else if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
			// What the loop assigns to, unless it declares its own variable.
			take(node.initializer);
		}
		ts.forEachChild(node, visit);
	};
	visit(body);
	return [...found.values()];
}

/** Drops the diagnostics a sorted list repeats: two agent calls that share one persona object report its model twice. */
function distinctDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
	const result: Diagnostic[] = [];
	for (const diagnostic of diagnostics) {
		const previous = result.at(-1);
		if (
			previous !== undefined &&
			previous.code === diagnostic.code &&
			previous.line === diagnostic.line &&
			previous.column === diagnostic.column &&
			previous.message === diagnostic.message
		) {
			continue;
		}
		result.push(diagnostic);
	}
	return result;
}

/**
 * Reports the rule diagnostics on a script and returns what its structure is.
 *
 * `sourceFile` is the wrapper (`async function __workflow() {\n<script>\n}`), `checker` the checker
 * of the program it belongs to, and `facadePath` the path of the facade declarations the script
 * was compiled against. Mode `eval` leaves out the phase rules and the rules about `agent`,
 * `report`, `artifact`, and `hole`, which that facade does not declare.
 *
 * `reservedNames` are the names the facade declares as globals, whichever facade the mode gave the
 * checker: the script runs in one scope with all of them, so none can be declared at its top level,
 * and no binding of one of them can be handed to the fill of a hole.
 */
export function analyzeScript(
	sourceFile: ts.SourceFile,
	checker: ts.TypeChecker,
	facadePath: string,
	mode: "run" | "eval",
	reservedNames: ReadonlySet<string>,
): Analysis {
	return new Analyzer(sourceFile, checker, facadePath, mode, reservedNames).run();
}
