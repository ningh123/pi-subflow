import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	classifyProviderError,
	DETERMINISTIC_KEYWORDS,
	isDeterministicProviderError,
	TRANSIENT_KEYWORDS,
} from "../subagent/errors.ts";

/** What a keyword stands for in a message: `5xx` is spelled out as one status of that family. */
function sampleOf(keyword: string): string {
	return keyword === "5xx" ? "503" : keyword;
}

describe("classifyProviderError", () => {
	it("classifies a refused sign-in as deterministic", () => {
		const message = '401 Unauthorized: {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';
		assert.equal(classifyProviderError(message), "deterministic");
	});

	it("classifies a rejected key as deterministic whatever the status text around it", () => {
		assert.equal(
			classifyProviderError("401 Incorrect API key provided: sk-abcdef. You can find your API key at example.com."),
			"deterministic",
		);
	});

	it("classifies a session that is not signed in as deterministic without any status", () => {
		assert.equal(classifyProviderError("Not logged in. Please sign in before sending a prompt."), "deterministic");
	});

	it("classifies a model that does not exist as deterministic", () => {
		assert.equal(
			classifyProviderError("404 Not Found: The model `gpt-nope` does not exist or you do not have access to it."),
			"deterministic",
		);
	});

	it("classifies a plan that cannot pay as deterministic for each word a provider uses", () => {
		assert.equal(classifyProviderError("Your credit balance is too low to access the Anthropic API."), "deterministic");
		assert.equal(classifyProviderError("HTTP 402: Insufficient credits"), "deterministic");
		assert.equal(classifyProviderError("We were unable to process your request due to a billing issue."), "deterministic");
		assert.equal(classifyProviderError("Your plan is exhausted for this month."), "deterministic");
	});

	it("classifies quota text as deterministic when it also mentions throttling", () => {
		const message =
			"429 Too Many Requests: You exceeded your current quota, please check your plan and billing details. Requests are being throttled.";
		assert.equal(classifyProviderError(message), "deterministic");
	});

	it("classifies quota text as deterministic when it also names a rate limit and a status that is transient on its own", () => {
		assert.equal(classifyProviderError("429 insufficient_quota: Rate limit reached for this deployment."), "deterministic");
	});

	it("classifies a rate limit as transient", () => {
		assert.equal(
			classifyProviderError("429 Too Many Requests: Rate limit reached for requests in organization org-1."),
			"transient",
		);
	});

	it("classifies an overloaded service as transient", () => {
		assert.equal(
			classifyProviderError('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'),
			"transient",
		);
	});

	it("classifies a server error of the 5xx family as transient", () => {
		assert.equal(classifyProviderError("500 Internal Server Error"), "transient");
		assert.equal(classifyProviderError("HTTP/1.1 502 Bad Gateway"), "transient");
		assert.equal(classifyProviderError("504 Gateway Timeout"), "transient");
	});

	it("classifies a timeout, a reset connection, and a network failure as transient", () => {
		assert.equal(classifyProviderError("Request timed out."), "transient");
		assert.equal(classifyProviderError("read ECONNRESET"), "transient");
		assert.equal(classifyProviderError("fetch failed: network error"), "transient");
	});

	it("classifies an error nobody has words for as transient", () => {
		assert.equal(classifyProviderError("Something went wrong."), "transient");
	});

	it("classifies an empty message as transient", () => {
		assert.equal(classifyProviderError(""), "transient");
		assert.equal(classifyProviderError("   \n\t"), "transient");
	});

	it("ignores the case of the message", () => {
		assert.equal(classifyProviderError("UNAUTHORIZED"), "deterministic");
		assert.equal(classifyProviderError("Quota EXCEEDED"), "deterministic");
		assert.equal(classifyProviderError("RATE LIMIT"), "transient");
	});

	it("does not read a status off a longer number such as a request id or a token count", () => {
		assert.equal(classifyProviderError("Request 1401 failed after 4012 input tokens."), "transient");
		assert.equal(classifyProviderError("req_403abc: connection reset by peer"), "transient");
	});

	it("reads a status that stands between characters that are not letters or digits", () => {
		assert.equal(classifyProviderError("status=401; see the documentation"), "deterministic");
		assert.equal(classifyProviderError("[403] request forbidden by policy"), "deterministic");
	});

	it("is deterministic through isDeterministicProviderError exactly when the class is", () => {
		for (const message of ["quota exceeded", "rate limit exceeded", "", "403 Forbidden", "socket hang up"]) {
			assert.equal(isDeterministicProviderError(message), classifyProviderError(message) === "deterministic", message);
		}
	});
});

describe("provider error keyword lists", () => {
	it("makes a message that mentions a deterministic keyword deterministic", () => {
		for (const keyword of DETERMINISTIC_KEYWORDS) {
			assert.equal(classifyProviderError(`Request failed: ${sampleOf(keyword)} (see the provider).`), "deterministic", keyword);
		}
	});

	it("keeps a message that mentions a transient keyword transient, because no keyword of that list contains a deterministic one", () => {
		for (const keyword of TRANSIENT_KEYWORDS) {
			assert.equal(classifyProviderError(`Request failed: ${sampleOf(keyword)} (see the provider).`), "transient", keyword);
		}
	});

	it("shares no keyword between the two lists", () => {
		const shared = DETERMINISTIC_KEYWORDS.filter((keyword) => TRANSIENT_KEYWORDS.includes(keyword));
		assert.deepEqual(shared, []);
	});

	it("keeps every keyword lower case, so a keyword is compared the way the message is", () => {
		for (const keyword of [...DETERMINISTIC_KEYWORDS, ...TRANSIENT_KEYWORDS]) {
			assert.equal(keyword, keyword.toLowerCase(), keyword);
		}
	});

	it("names the 5xx family as one keyword, which covers the first and the last status of the family", () => {
		assert.equal(TRANSIENT_KEYWORDS.includes("5xx"), true);
		assert.equal(classifyProviderError("500"), "transient");
		assert.equal(classifyProviderError("HTTP 599"), "transient");
	});
});
