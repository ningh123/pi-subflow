/**
 * Keys: how the host names an agent, and how it names a request so that the same call is
 * recognized when a run is replayed or an amend reuses the results of its predecessor.
 *
 * A key has to come out the same in every process that computes it, so each one is derived from
 * text with sha256 and never from time, randomness, or the order in which requests arrive. Free
 * text is hashed before it enters a key and the other fields are operations, ids, and call sites,
 * so no field can contain the separator and two different requests never read as the same key.
 */

import { createHash, randomUUID } from "node:crypto";

/** The field separator of a key, U+001F. */
const SEPARATOR = "\x1f";

/** Hex characters of a hash that a key carries: 32 bits, short enough to read and long enough to tell names apart. */
const HASH_LENGTH = 8;

/** The longest slug of a named agent. */
const SLUG_MAX_LENGTH = 40;

/** Hex characters of a run or question id: 48 random bits. */
const ID_HEX_LENGTH = 12;

const CHARACTER_OUTSIDE_SLUG = /[^A-Za-z0-9._-]/g;
/** Two dots in a row, which git refuses in a branch name: each second dot becomes a hyphen. */
const SECOND_DOT = /\.\./g;
const CALL_SITE = /^L(\d+)C(\d+)$/;

/** The lowercase hex sha256 of a UTF-8 text. */
export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The key of an agent: a slug that is valid as a git branch component, a
 * directory name, and a pi session id.
 *
 * A named agent is `n-<slug>-<hash>`. The slug keeps `[A-Za-z0-9._-]`, turns every other character
 * into `-`, never holds two dots in a row, and stops at 40 characters. The hash is the first eight
 * hex characters of the sha256 of the full name, so two names that sanitize alike never share a
 * key. An unnamed agent is `a-<line>-<column>-<count>`, counted per call site.
 */
export function agentKey(agent: { name: string } | { anon: { site: string; count: number } }): string {
	if ("anon" in agent) {
		const { line, column } = parseSite(agent.anon.site);
		return `a-${line}-${column}-${agent.anon.count}`;
	}
	const slug = agent.name.replace(CHARACTER_OUTSIDE_SLUG, "-").replace(SECOND_DOT, ".-").slice(0, SLUG_MAX_LENGTH);
	return `n-${slug}-${sha256Hex(agent.name).slice(0, HASH_LENGTH)}`;
}

/**
 * The key of an ask: its agent, its position in the agent's queue, the hash of its instructions, and
 * the hash of its context.
 *
 * The `context` is the deterministic description of everything else that changes what the answer
 * means: the persona and its budgets, the model, the result schema, the working directory, and the
 * worktree. It is hashed as one field, so an amend that changes any of them cannot pick up the
 * answer of an ask that ran under different circumstances.
 */
export function askKey(agentKey: string, ordinal: number, instructions: string, context: string): string {
	return ["ask", agentKey, ordinal, sha256Hex(instructions), sha256Hex(context)].join(SEPARATOR);
}

/** The key of a steering message: its agent and the hash of the message followed by the mode. */
export function steerKey(agentKey: string, message: string, mode: "steer" | "follow_up"): string {
	return ["steer", agentKey, sha256Hex(message + mode)].join(SEPARATOR);
}

/** The key of a `world.run` call: the command, its arguments, and its options, hashed as one JSON array. */
export function runKey(cmd: string, args: unknown, opts: unknown): string {
	return ["run", argumentsHash([cmd, args, opts])].join(SEPARATOR);
}

/**
 * The key of a request that is named by its operation and the hash of its arguments as JSON: the
 * reads (`glob`, `read`, `grep`) and `git`. A `git` request has to make its function part of the
 * operation or of the arguments, or two functions called without arguments share a key.
 */
export function argsKey(op: string, args: unknown): string {
	return [op, argumentsHash(args)].join(SEPARATOR);
}

/** The key of an artifact publication: the id and `n`, which counts the publications of that id. */
export function artifactKey(id: string, n: number): string {
	return ["artifact", id, n].join(SEPARATOR);
}

/**
 * The key of every other request (`log`, `report`, `phase`, `hole`, `chan`): the operation, the
 * call site, and `n`, which counts the requests made at that site. A resume executes the script
 * the run started with, whose call sites never move, so these keys survive every hole fill.
 */
export function siteKey(op: string, site: string, n: number): string {
	return [op, site, n].join(SEPARATOR);
}

/**
 * The id of the hole at a call site: `hole#` and the first eight hex characters of the sha256 of
 * the site. There is one hole record per site, however often the site is reached.
 */
export function holeIdOf(site: string): string {
	return `hole#${sha256Hex(site).slice(0, HASH_LENGTH)}`;
}

/** A new run id: `wf-` and 12 hex characters. */
export function newRunId(): string {
	return hexId("wf-");
}

/** A new question id: `q-` and 12 hex characters. */
export function newQuestionId(): string {
	return hexId("q-");
}

/**
 * The line and the column of a call site, `"L<line>C<column>"` in script coordinates. Throws an
 * `Error` on text that is not a call site, because a guess would give two sites the same key.
 */
export function parseSite(site: string): { line: number; column: number } {
	const match = CALL_SITE.exec(site);
	if (!match) {
		throw new Error(`Not a call site: ${JSON.stringify(site)}`);
	}
	return { line: Number(match[1]), column: Number(match[2]) };
}

/** The sha256 of the JSON of a value. JSON has no text for `undefined` at the top level, so it reads as `null`. */
function argumentsHash(value: unknown): string {
	return sha256Hex(JSON.stringify(value) ?? "null");
}

/** `prefix` and the first hex characters of a random UUID, which are random in a version 4 UUID. */
function hexId(prefix: string): string {
	return prefix + randomUUID().replaceAll("-", "").slice(0, ID_HEX_LENGTH);
}
