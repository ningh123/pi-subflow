/**
 * The transforms the compiler applies while it emits a script.
 *
 * The `before` transformer runs on the TypeScript tree, before the types are erased. It appends to
 * every facade call what the sandbox facade expects after the arguments the script wrote: the phase
 * the plan gives the call site, the site of the call, and, for an ask, the schema reference of its
 * type argument. A call of a script function that makes a request hands that function the phase of
 * the call site, and the function reads it where a request of its own is made: the plan gives a
 * function several phases when several call it, and which one a request belongs to depends on who
 * did. `future` and `model` are left as they are, since they send nothing; `agent` and a phase
 * marker take the site alone, since a marker carries the phase it opens.
 *
 * The `after` transformer runs on the type-erased tree. It finds the bodies the `before`
 * transformer marked, hands them over, and puts each back where its marker stood.
 */
import ts from "typescript";

import { type CallPhase, classifyFacadeCall, type FacadeCallKind, type PhaseFunction, type PhaseOfFunction } from "./analyze.ts";

/**
 * The name of the function a captured hole body is wrapped in between the two transformers. The
 * `after` transformer removes it again, and the compiler refuses a script that uses the name itself,
 * so a call of the script can never be taken for the marker.
 */
export const FILL_BODY_MARKER = "__piSubflowFillBody";

/**
 * The name under which a function of the script reads the phase its caller handed it, and under
 * which a call hands it on: the phase the plan gives the call site. The compiler refuses a script
 * that uses the name itself, so nothing the script declares can stand between a call and the
 * parameter it reads.
 */
export const PHASE_VARIABLE = "__phase";

/**
 * The facade calls the transform leaves alone: they send nothing, and the prelude implements them
 * where they stand.
 */
const UNTOUCHED_KINDS: ReadonlySet<FacadeCallKind> = new Set<FacadeCallKind>(["future", "model"]);

/** The facade calls that take the site and no phase: `agent` sends nothing at the call, and a marker carries the phase it opens. */
const SITE_ONLY_KINDS: ReadonlySet<FacadeCallKind> = new Set<FacadeCallKind>(["agent", "phase"]);

/** The facade calls that take the phase and no site: the plan gives a steer none, and an event of a channel is told by the site of the `channel()` call. */
const PHASE_ONLY_KINDS: ReadonlySet<FacadeCallKind> = new Set<FacadeCallKind>(["steer", "send", "close"]);

/** Where the body stands among the arguments of a hole call; a call with fewer arguments has none. */
const HOLE_BODY_INDEX = 2;

/**
 * The site of a call: `"L<line>C<column>"` of the call expression in the script, both 1-based. A
 * run knows a call by it, and nothing the transform appends moves it.
 */
export function siteOf(node: ts.Node, sourceFile: ts.SourceFile): string {
	// The wrapper's 0-based line is the script's 1-based line.
	const { line, character } = ts.getLineAndCharacterOfPosition(sourceFile, node.getStart(sourceFile));
	return `L${line}C${character + 1}`;
}

/** What the `before` transformer needs to know about the script it is run on. */
export interface BeforeTransformerOptions {
	/** The schema reference of every typed ask, by the call of the ask. */
	schemaRefs: ReadonlyMap<ts.CallExpression, string>;
	/** The names of the bindings a fill sees, by the call of each hole that has no body. */
	snapshots: ReadonlyMap<ts.CallExpression, readonly string[]>;
	/** The one hole call whose body is a fill being compiled: its body is wrapped in a marker for the `after` transformer. */
	markBody?: ts.CallExpression;
	/** The phase the plan gives each call site, and each `for await` over a channel, as the analyzer found them. */
	callPhases: ReadonlyMap<ts.Node, CallPhase>;
	/** The functions of the script that take the phase of their caller, each with how it takes it. */
	phaseFunctions: ReadonlyMap<PhaseFunction, PhaseOfFunction>;
	/** Tells a facade call from any other call, as `classifyFacadeCall` needs: the checker, and the path the facade was compiled under. */
	checker: ts.TypeChecker;
	facadePath: string;
}

/**
 * The first statement of the body of a function that takes the phase of its caller as a parameter:
 * it keeps what was handed when that is a name, and takes the phase the plan gives the function
 * otherwise. A caller the analyzer could not follow hands something else, as an array method hands
 * its callback the index.
 */
function keepHandedPhase(factory: ts.NodeFactory, fallback: string): ts.Statement {
	const phase = factory.createIdentifier(PHASE_VARIABLE);
	return factory.createExpressionStatement(
		factory.createBinaryExpression(
			phase,
			factory.createToken(ts.SyntaxKind.EqualsToken),
			factory.createConditionalExpression(
				factory.createBinaryExpression(
					factory.createTypeOfExpression(phase),
					factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
					factory.createStringLiteral("string"),
				),
				factory.createToken(ts.SyntaxKind.QuestionToken),
				phase,
				factory.createToken(ts.SyntaxKind.ColonToken),
				factory.createStringLiteral(fallback),
			),
		),
	);
}

/**
 * The first statement of the body of a function that takes the phase of its caller off its rest
 * array, where the transform ends the arguments with `{ __phase }`. The wrapper is told by the
 * one property it has, so an argument the script wrote stays where it is.
 */
function takeHandedPhase(factory: ts.NodeFactory, rest: string, fallback: string): ts.Statement {
	const items = (): ts.Identifier => factory.createIdentifier(rest);
	const count = (): ts.PropertyAccessExpression => factory.createPropertyAccessExpression(items(), "length");
	const last = (): ts.ElementAccessExpression =>
		factory.createElementAccessExpression(
			items(),
			factory.createBinaryExpression(count(), factory.createToken(ts.SyntaxKind.MinusToken), factory.createNumericLiteral(1)),
		);
	const wrapped = (): ts.PropertyAccessChain =>
		factory.createPropertyAccessChain(
			last(),
			factory.createToken(ts.SyntaxKind.QuestionDotToken),
			factory.createIdentifier(PHASE_VARIABLE),
		);
	const popped = (): ts.PropertyAccessExpression =>
		factory.createPropertyAccessExpression(
			factory.createCallExpression(factory.createPropertyAccessExpression(items(), "pop"), undefined, undefined),
			factory.createIdentifier(PHASE_VARIABLE),
		);
	// rest.length > 0 && typeof rest[rest.length - 1]?.__phase === "string" ? rest.pop().__phase : "<fallback>"
	return factory.createVariableStatement(
		undefined,
		factory.createVariableDeclarationList(
			[
				factory.createVariableDeclaration(
					factory.createIdentifier(PHASE_VARIABLE),
					undefined,
					undefined,
					factory.createConditionalExpression(
						factory.createBinaryExpression(
							factory.createBinaryExpression(
								count(),
								factory.createToken(ts.SyntaxKind.GreaterThanToken),
								factory.createNumericLiteral(0),
							),
							factory.createToken(ts.SyntaxKind.AmpersandAmpersandToken),
							factory.createBinaryExpression(
								factory.createTypeOfExpression(wrapped()),
								factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
								factory.createStringLiteral("string"),
							),
						),
						factory.createToken(ts.SyntaxKind.QuestionToken),
						popped(),
						factory.createToken(ts.SyntaxKind.ColonToken),
						factory.createStringLiteral(fallback),
					),
				),
			],
			ts.NodeFlags.Const,
		),
	);
}

/**
 * Makes the transformer that rewrites the facade calls of a script. The calls in `schemaRefs`,
 * `snapshots`, `callPhases`, `phaseFunctions`, and `markBody` are nodes of the parsed tree this
 * transformer is run on.
 *
 * Every rewritten call gets these arguments:
 *
 * | Call | Arguments after the transform |
 * | --- | --- |
 * | `x.ask(instructions)` | `x.ask(instructions, schemaRef, phase, site)`, where `schemaRef` is `""` for an ask without a type argument |
 * | `world.run`, `files.*`, `git.*`, `log`, `report`, `artifact.*`, `channel` | the arguments written, then `undefined` for each optional one left out, then `phase`, then `site` |
 * | `agent`, `phase` | the arguments written, then `undefined` for each optional one left out, then `site` |
 * | `x.steer`, `x.send`, `x.close` | the arguments written, then `undefined` for each optional one left out, then `phase` |
 * | `hole(name, prompt?)` | `hole(name, prompt, undefined, { …bindings… }, phase, site)` |
 * | `hole(name, prompt, body)` | `hole(name, prompt, body, undefined, phase, site)`, with the body inside the marker when the call is `markBody` |
 *
 * A facade call nested in another one, as an ask inside a report, is rewritten too.
 *
 * `phase` is the phase the plan gives the call site: the name of the marker that covers it, or
 * `__phase` where the call stands in a function that takes the phase of its caller. Every call of
 * such a function ends with the phase of its own call site, in a wrapper when the function has a
 * rest parameter, and a `for await` over a channel of the facade hands the phase of the loop to the
 * receiver it makes. The site is always the last argument, so nothing else has to be written in its
 * place.
 */
export function createBeforeTransformer(options: BeforeTransformerOptions): ts.TransformerFactory<ts.SourceFile> {
	const { schemaRefs, snapshots, markBody, callPhases, phaseFunctions, checker, facadePath } = options;
	return (context) => {
		const { factory } = context;
		let markerCount = 0;
		const undefinedArgument = (): ts.Identifier => factory.createIdentifier("undefined");
		const textArgument = (text: string): ts.StringLiteral => factory.createStringLiteral(text);
		const phase = (): ts.Identifier => factory.createIdentifier(PHASE_VARIABLE);
		const marker = (index: number, body: ts.Expression): ts.CallExpression =>
			factory.createCallExpression(factory.createIdentifier(FILL_BODY_MARKER), undefined, [
				factory.createNumericLiteral(index),
				body,
			]);

		/**
		 * The argument that carries the phase of a call site. Where the call stands in a function
		 * that takes the phase of its caller, it reads what the function was handed. Anywhere else
		 * it is the name the plan gives the site: none when the plan gives it none, and none when
		 * it gives it several and the function cannot take them.
		 */
		const phaseArgument = (site: ts.Node): ts.Expression => {
			const given = callPhases.get(site);
			if (given?.inherited) return phase();
			const name = given?.names.length === 1 ? given.names[0] : "";
			return textArgument(name ?? "");
		};

		/** How many arguments the callee declares, rest parameters left out. */
		const declaredArity = (call: ts.CallExpression): number => {
			const declaration = checker.getResolvedSignature(call)?.getDeclaration();
			return declaration === undefined
				? 0
				: declaration.parameters.filter((parameter) => parameter.dotDotDotToken === undefined).length;
		};

		const rewrite = (call: ts.CallExpression, kind: FacadeCallKind): ts.Node => {
			const sourceFile = call.getSourceFile();
			// The maps and `markBody` hold the calls of the parsed tree, so read them before the children of the call are visited.
			const schemaRef = schemaRefs.get(call);
			const bindings = snapshots.get(call) ?? [];
			const captured = call === markBody;
			const arity = declaredArity(call);
			const argument = phaseArgument(call);
			const site = textArgument(siteOf(call, sourceFile));

			// The children go first, so a facade call nested in the arguments is rewritten before they are used.
			const visited = ts.visitEachChild(call, visit, context) as ts.CallExpression;
			const arguments_ = [...visited.arguments];
			const update = (next: readonly ts.Expression[]) =>
				factory.updateCallExpression(visited, visited.expression, visited.typeArguments, next);
			// An optional argument left out is written as undefined, so that what the transform appends is always where the facade reads it.
			const padded = (): readonly ts.Expression[] => {
				while (arguments_.length < arity) arguments_.push(undefinedArgument());
				return arguments_;
			};

			if (UNTOUCHED_KINDS.has(kind)) return visited;
			if (PHASE_ONLY_KINDS.has(kind)) return update([...padded(), argument]);
			if (SITE_ONLY_KINDS.has(kind)) return update([...padded(), site]);
			switch (kind) {
				case "ask":
					return update([...arguments_, textArgument(schemaRef ?? ""), argument, site]);
				case "hole": {
					const [name, prompt, body] = arguments_;
					// The checker refuses a hole call without a name, so this cannot be reached by one.
					if (name === undefined) return visited;
					if (arguments_.length <= HOLE_BODY_INDEX) {
						const snapshot = factory.createObjectLiteralExpression(
							bindings.map((binding) => factory.createShorthandPropertyAssignment(binding)),
							true,
						);
						return update([name, prompt ?? undefinedArgument(), undefinedArgument(), snapshot, argument, site]);
					}
					return update([
						name,
						prompt ?? undefinedArgument(),
						captured ? marker(markerCount++, body) : body,
						undefinedArgument(),
						argument,
						site,
					]);
				}
				default:
					return update([...padded(), argument, site]);
			}
		};

		/**
		 * Ends a call with the phase of its call site, for the function it calls to read where it
		 * makes a request of its own. An optional parameter the call left out is written as
		 * undefined, so that the phase is never read in its place. A function whose last parameter
		 * is a rest parameter cannot take the phase after its own, so the phase then travels in a
		 * wrapper the function takes off its rest array.
		 */
		const handOn = (call: ts.CallExpression, given: PhaseOfFunction): ts.CallExpression => {
			const argument = phaseArgument(call);
			const visited = ts.visitEachChild(call, visit, context) as ts.CallExpression;
			const arguments_ = [...visited.arguments];
			if (given.how === "rest") {
				const wrapped = factory.createObjectLiteralExpression(
					[factory.createPropertyAssignment(PHASE_VARIABLE, argument)],
					false,
				);
				return factory.updateCallExpression(visited, visited.expression, visited.typeArguments, [...arguments_, wrapped]);
			}
			// An optional parameter the call left out is written as undefined, which is what leaving it out means.
			while (arguments_.length < given.parameters) arguments_.push(undefinedArgument());
			return factory.updateCallExpression(visited, visited.expression, visited.typeArguments, [...arguments_, argument]);
		};

		/**
		 * Gives a function the phase of its caller for a parameter, and a body that starts by
		 * keeping what was handed or the phase the plan gives the function. An arrow function whose
		 * body is one expression gets a block to hold that.
		 */
		const takePhase = (node: PhaseFunction, given: PhaseOfFunction): PhaseFunction => {
			const visited = ts.visitEachChild(node, visit, context) as PhaseFunction;
			const { how, fallback } = given;
			// The rest parameter is an identifier, or the analyzer would not have let the function take a wrapper.
			const rest = node.parameters.at(-1)?.name as ts.Identifier;
			const prologue = how === "parameter" ? keepHandedPhase(factory, fallback) : takeHandedPhase(factory, rest.text, fallback);
			// A function the analyzer follows has a body, as the script wrote it.
			const written = visited.body as ts.Block | ts.Expression;
			const body: ts.Block = ts.isBlock(written)
				? factory.createBlock([prologue, ...written.statements], true)
				: factory.createBlock([prologue, factory.createReturnStatement(written)], true);
			const parameters =
				how === "parameter"
					? factory.createNodeArray([...visited.parameters, factory.createParameterDeclaration(undefined, undefined, phase())])
					: visited.parameters;
			if (ts.isArrowFunction(visited)) {
				return factory.updateArrowFunction(
					visited,
					visited.modifiers,
					visited.typeParameters,
					parameters,
					visited.type,
					visited.equalsGreaterThanToken,
					body,
				);
			}
			if (ts.isFunctionExpression(visited)) {
				return factory.updateFunctionExpression(
					visited,
					visited.modifiers,
					visited.asteriskToken,
					visited.name,
					visited.typeParameters,
					parameters,
					visited.type,
					body,
				);
			}
			if (ts.isFunctionDeclaration(visited)) {
				return factory.updateFunctionDeclaration(
					visited,
					visited.modifiers,
					visited.asteriskToken,
					visited.name,
					visited.typeParameters,
					parameters,
					visited.type,
					body,
				);
			}
			return factory.updateMethodDeclaration(
				visited,
				visited.modifiers,
				visited.asteriskToken,
				visited.name,
				visited.questionToken,
				visited.typeParameters,
				parameters,
				visited.type,
				body,
			);
		};

		/** The receiver a `for await` loop makes of a channel, handed the phase of the loop. */
		const receiver = (channel: ts.Expression, argument: ts.Expression): ts.CallExpression =>
			factory.createCallExpression(
				factory.createElementAccessExpression(
					channel,
					factory.createPropertyAccessExpression(factory.createIdentifier("Symbol"), "asyncIterator"),
				),
				undefined,
				[argument],
			);

		const visit = (node: ts.Node): ts.VisitResult<ts.Node> => {
			if (ts.isCallExpression(node)) {
				const kind = classifyFacadeCall(node, checker, facadePath);
				// A call is either a facade call or a call of a script function, never both.
				if (kind !== undefined) return rewrite(node, kind);
				const callee = callPhases.get(node)?.callee;
				const given = callee === undefined ? undefined : phaseFunctions.get(callee);
				if (given !== undefined) return handOn(node, given);
			}
			if (ts.isForOfStatement(node)) {
				const argument = phaseArgument(node);
				const visited = ts.visitEachChild(node, visit, context) as ts.ForOfStatement;
				return callPhases.has(node)
					? factory.updateForOfStatement(
							visited,
							visited.awaitModifier,
							visited.initializer,
							receiver(visited.expression, argument),
							visited.statement,
						)
					: visited;
			}
			const taken = phaseFunctions.get(node as PhaseFunction);
			return taken !== undefined ? takePhase(node as PhaseFunction, taken) : ts.visitEachChild(node, visit, context);
		};

		return (sourceFile) => visit(sourceFile) as ts.SourceFile;
	};
}

/** The function a marker call holds, once it is found. */
interface MarkerBody {
	readonly index: number;
	readonly body: ts.ArrowFunction | ts.FunctionExpression;
}

/** The marker call `node` is: `__piSubflowFillBody(<index>, <function>)`, or undefined for any other node. */
function markerBodyOf(node: ts.Node): MarkerBody | undefined {
	if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== FILL_BODY_MARKER)
		return undefined;
	if (node.arguments.length !== 2) return undefined;
	const [index, body] = node.arguments;
	if (!ts.isNumericLiteral(index) || (!ts.isArrowFunction(body) && !ts.isFunctionExpression(body))) return undefined;
	return { index: Number(index.text), body };
}

/**
 * What the `after` transformer reports for a marker it finds: the index the `before` transformer
 * gave the marker, the function it held, and the file that function is being emitted in.
 *
 * The file comes as an argument because the function may be a node the compiler made while it
 * erased the types, and such a node has no parent to find its file by.
 */
export type MarkerReporter = (index: number, node: ts.ArrowFunction | ts.FunctionExpression, sourceFile: ts.SourceFile) => void;

/**
 * Makes the transformer for the `after` phase, which sees the tree with its types erased. For every
 * marker the `before` transformer left it reports the function inside, already emitted as
 * JavaScript, and puts the function in the place of the marker, so the output holds no trace of it.
 */
export function createAfterTransformer(onMarker: MarkerReporter): ts.TransformerFactory<ts.SourceFile> {
	return (context) => {
		let sourceFile: ts.SourceFile;
		const visit = (node: ts.Node): ts.VisitResult<ts.Node> => {
			const marker = markerBodyOf(node);
			if (marker !== undefined) {
				onMarker(marker.index, marker.body, sourceFile);
				return marker.body;
			}
			return ts.visitEachChild(node, visit, context);
		};
		return (file) => {
			sourceFile = file;
			return visit(file) as ts.SourceFile;
		};
	};
}
