/**
 * Provider error classification: whether starting the ask again can make a failed provider request
 * succeed.
 *
 * All the classification has is the text of the error, so each class is a list of keywords. A
 * deterministic error names something no retry can change: a key, a sign-in, a model, or a plan
 * that is out of credit. A transient one names load, a limit that lifts by itself, or the network.
 * An error that mentions both classes is deterministic, because asking again for a quota that is
 * spent only waits. An error that matches nothing is transient: a retry costs a delay, while
 * stopping a run for a reason nobody read costs the user.
 */

/**
 * Lower-case text that makes an error deterministic. A keyword of digits stands for that HTTP
 * status and must stand alone as a number, so it is never read off a request id or a token count.
 */
export const DETERMINISTIC_KEYWORDS: readonly string[] = [
	// The request was refused before it was served.
	"401",
	"403",
	"unauthorized",
	"forbidden",
	"authentication",
	"unauthenticated",
	"not authenticated",
	"api key",
	"api_key",
	"x-api-key",
	"sign in",
	"sign-in",
	"signin",
	"log in",
	"login",
	"not logged in",
	// The model does not exist for this account.
	"model not found",
	"model_not_found",
	"not_found_error",
	"does not exist",
	"not a valid model",
	"invalid model",
	"unknown model",
	"no such model",
	// The plan cannot pay for the request.
	"quota",
	"billing",
	"balance",
	"credit",
	"exhausted",
	"usage limit",
];

/**
 * Lower-case text that makes an error transient. `5xx` is every status from 500 to 599. A message
 * that matches none of these is transient as well.
 */
export const TRANSIENT_KEYWORDS: readonly string[] = ["429", "rate limit", "overloaded", "5xx", "timeout", "reset", "network"];

/** A keyword that names HTTP statuses: digits, with an `x` for any one digit, such as `5xx`. */
const STATUS_KEYWORD = /^[0-9x]+$/;

const DETERMINISTIC_MATCHERS: readonly ((text: string) => boolean)[] = DETERMINISTIC_KEYWORDS.map(keywordMatcher);

/**
 * Says whether the lower-cased text contains a keyword. A status keyword must stand alone: the
 * character before and after it must not be a letter or a digit, so `4012` is not `401`.
 */
function keywordMatcher(keyword: string): (text: string) => boolean {
	if (!STATUS_KEYWORD.test(keyword)) {
		return (text) => text.includes(keyword);
	}
	const status = new RegExp(`(?<![a-z0-9])${keyword.replaceAll("x", "[0-9]")}(?![a-z0-9])`);
	return (text) => status.test(text);
}

/**
 * Whether an error message names something a retry cannot fix. Exported for a caller that only
 * needs the answer as a yes or a no.
 */
export function isDeterministicProviderError(message: string): boolean {
	const text = message.toLowerCase();
	return DETERMINISTIC_MATCHERS.some((matches) => matches(text));
}

/**
 * Classifies the text of a provider error: `"deterministic"` when it names a sign-in, a model,
 * a key, or a plan that a retry cannot change, `"transient"` otherwise.
 */
export function classifyProviderError(message: string): "transient" | "deterministic" {
	return isDeterministicProviderError(message) ? "deterministic" : "transient";
}
