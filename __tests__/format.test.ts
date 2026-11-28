import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
	alignRight,
	cleanLine,
	clip,
	clipSpans,
	formatDuration,
	formatTokens,
	formatUsd,
	joinSpans,
	type Painter,
	paintSpans,
	span,
	spanText,
} from "../tui/format.ts";

/** A theme reduced to marks a test can read: one bracket per token, two stars for bold. */
const PAINTER: Painter = {
	fg: (token, text) => `<${token}>${text}</>`,
	bold: (text) => `**${text}**`,
};

describe("span", () => {
	it("carries the token and only says bold when it is", () => {
		assert.deepEqual(span("dim", " → "), { text: " → ", token: "dim" });
		assert.deepEqual(span("text", "name", true), { text: "name", token: "text", bold: true });
		assert.deepEqual(span("text", "name", false), { text: "name", token: "text" });
	});
});

describe("spanText", () => {
	it("is the text of the spans in order, without the tokens", () => {
		assert.equal(spanText([span("accent", "◉"), span("text", " "), span("muted", "name")]), "◉ name");
		assert.equal(spanText([]), "");
	});
});

describe("joinSpans", () => {
	const separator = span("dim", " · ");

	it("puts the separator between two parts and nowhere else", () => {
		assert.deepEqual(joinSpans([[span("text", "a")], [span("text", "b")], [span("text", "c")]], separator), [
			span("text", "a"),
			separator,
			span("text", "b"),
			separator,
			span("text", "c"),
		]);
	});

	it("skips an empty part, so no separator is left hanging", () => {
		assert.deepEqual(joinSpans([[span("text", "a")], [], [span("text", "c")]], separator), [
			span("text", "a"),
			separator,
			span("text", "c"),
		]);
		assert.deepEqual(joinSpans([[], []], separator), []);
		assert.deepEqual(joinSpans([[span("text", "a")]], separator), [span("text", "a")]);
	});
});

describe("cleanLine", () => {
	it("strips escape sequences and turns every other run of control characters into one space", () => {
		assert.equal(cleanLine("\x1b[31mred\x1b[0m"), "red");
		assert.equal(cleanLine("\x1b]8;;https://evil.example\x07click here\x1b]8;;\x1b\\"), "click here");
		assert.equal(cleanLine("\x1b]2;pwned\x07name"), "name");
		assert.equal(cleanLine("line one\n\nline two\ttabbed"), "line one line two tabbed");
		assert.equal(cleanLine("a\x1bP1;2q\x1b\\b"), "a P1;2q \\b");
	});

	it("leaves no escape, no control character, and no line break for a terminal to act on", () => {
		const cleaned = cleanLine("a\x1bb\x00c\x7fd\u0085e\u2028f\u2029g\r\nh");
		assert.equal(cleaned, "a b c d e f g h");
		assert.doesNotMatch(cleaned, /\p{Cc}/u);
	});

	it("collapses whitespace and trims the ends", () => {
		assert.equal(cleanLine("  a   b  "), "a b");
		assert.equal(cleanLine("a\u00a0\u00a0b\u3000c"), "a b c");
		assert.equal(cleanLine(" \n\t "), "");
		assert.equal(cleanLine(""), "");
	});

	it("keeps wide characters and emoji sequences whole", () => {
		assert.equal(cleanLine("修复 checkout 失败的测试"), "修复 checkout 失败的测试");
		assert.equal(cleanLine("读取配置 🔧\n然后跑 👍🏽 测试"), "读取配置 🔧 然后跑 👍🏽 测试");
		assert.equal(visibleWidth(cleanLine("读取配置 🔧")), 11);
	});

	it("drops the characters that override the direction of the text after them", () => {
		assert.equal(cleanLine("npm test\x1b[0m \u202erm -rf /\x1b[0m"), "npm test rm -rf /");
		assert.equal(cleanLine("a\u202ab\u202bc\u202dd\u202ce"), "abcde");
	});
});

describe("clip", () => {
	it("returns text that fits as it is", () => {
		assert.equal(clip("abc", 3), "abc");
		assert.equal(clip("abc", 10), "abc");
		assert.equal(clip("", 3), "");
	});

	it("ends clipped text with an ellipsis, inside the width", () => {
		assert.equal(clip("abcdef", 4), "abc…");
		assert.equal(visibleWidth(clip("abcdef", 4)), 4);
		assert.equal(clip("abcdef", 1), "…");
	});

	it("never splits a wide character: a clipped CJK name ends one column early", () => {
		assert.equal(clip("修复剩余失败 tail", 12), "修复剩余失…");
		assert.equal(visibleWidth(clip("修复剩余失败 tail", 12)), 11);
		assert.equal(clip("调研每个改动文件", 14), "调研每个改动…");
		assert.equal(clip("调研每个改动文件", 15), "调研每个改动文…");
		assert.equal(clip("调研每个改动文件", 16), "调研每个改动文件");
	});

	it("measures an emoji as two columns and keeps it whole, even where that leaves a column empty", () => {
		assert.equal(clip("a🔧bc", 2), "a…");
		assert.equal(clip("a🔧bc", 3), "a…");
		assert.equal(visibleWidth(clip("a🔧bc", 3)), 2);
		assert.equal(clip("a🔧bc", 4), "a🔧…");
		assert.equal(clip("👍🏽", 2), "👍🏽");
		assert.equal(clip("👍🏽x", 2), "…");
		assert.equal(clip("👍🏽x", 3), "👍🏽x");
	});

	it("returns plain text for plain input and nothing for no width", () => {
		assert.equal(clip("abcdef", 4).includes("\x1b"), false);
		assert.equal(clip("abcdef", 0), "");
		assert.equal(clip("abcdef", -3), "");
	});

	it("keeps the codes of styled text", () => {
		assert.equal(clip("\x1b[31mabcdef\x1b[39m", 9), "\x1b[31mabcdef\x1b[39m");
		assert.equal(clip("\x1b[31mabcdef\x1b[39m", 4), "\x1b[31mabc\x1b[0m…\x1b[0m");
	});
});

describe("clipSpans", () => {
	const line = [span("accent", "◉"), span("text", " "), span("muted", "bash npm test"), span("dim", " · 42s")];

	it("keeps a line that fits unchanged", () => {
		assert.deepEqual(clipSpans(line, 22), line);
		assert.deepEqual(clipSpans(line, 1000), line);
	});

	it("keeps whole spans, clips the next one, and drops the rest", () => {
		const head = [span("accent", "◉"), span("text", " ")];
		assert.deepEqual(clipSpans(line, 12), [...head, span("muted", "bash npm …")]);
		assert.deepEqual(clipSpans(line, 13), [...head, span("muted", "bash npm t…")]);
		assert.deepEqual(clipSpans(line, 14), [...head, span("muted", "bash npm te…")]);
		assert.deepEqual(clipSpans(line, 0), []);
		assert.deepEqual(clipSpans([], 10), []);
		assert.deepEqual(clipSpans([span("text", ""), span("muted", "a"), span("text", "")], 1), [span("muted", "a")]);
	});

	it("ends a cut line with the ellipsis, also where the cut falls exactly between two spans", () => {
		// Fifteen columns hold the first three spans exactly; the last one kept gives up its end to the mark.
		assert.deepEqual(clipSpans(line, 15), [span("accent", "◉"), span("text", " "), span("muted", "bash npm te…")]);
		assert.deepEqual(clipSpans(line, 2), [span("accent", "◉"), span("text", "…")]);
		assert.deepEqual(clipSpans(line, 1), [span("accent", "…")]);
		const strip = ["✓", "✓", "◉", "○"].map((glyph) => span(glyph === "◉" ? "accent" : "dim", glyph));
		assert.deepEqual(clipSpans(strip, 3), [strip[0], strip[1], span("accent", "…")]);
		assert.deepEqual(clipSpans(strip, 4), strip);
		assert.deepEqual(clipSpans(strip, 0), []);
	});

	it("is never wider than the width and never splits a wide character", () => {
		const cjk = [span("text", "修复剩余失败"), span("dim", " · 42s")];
		const kept = clipSpans(cjk, 5);
		assert.deepEqual(kept, [span("text", "修复…")]);
		for (let width = 0; width <= 24; width += 1) {
			for (const piece of [line, cjk]) {
				const text = spanText(clipSpans(piece, width));
				assert.ok(visibleWidth(text) <= width, `width ${width}: ${text}`);
				assert.ok(width >= visibleWidth(spanText(piece)) || text === "" || text.endsWith("…"), `width ${width}: ${text}`);
			}
		}
	});
});

describe("alignRight", () => {
	it("pads on the left until the text ends at the width", () => {
		assert.equal(alignRight("abc", 7), "    abc");
		assert.equal(alignRight("abc", 3), "abc");
		assert.equal(alignRight("", 3), "   ");
	});

	it("measures columns, not characters, and never cuts", () => {
		assert.equal(visibleWidth(alignRight("汇总", 6)), 6);
		assert.equal(alignRight("汇总", 6), "  汇总");
		assert.equal(alignRight("abcdef", 3), "abcdef");
	});
});

describe("paintSpans", () => {
	it("draws every span in its token, a bold one bold", () => {
		const painted = paintSpans(
			[span("accent", "◉"), span("text", " "), span("text", "name", true), span("dim", " · 3m12s")],
			PAINTER,
		);
		assert.equal(painted, "<accent>◉</><text> </>**<text>name</>**<dim> · 3m12s</>");
	});

	it("skips an empty span and paints nothing for no span", () => {
		assert.equal(paintSpans([span("text", ""), span("muted", "a"), span("text", "")], PAINTER), "<muted>a</>");
		assert.equal(paintSpans([], PAINTER), "");
	});
});

describe("formatDuration", () => {
	it("prints whole seconds below a minute", () => {
		assert.equal(formatDuration(0), "0s");
		assert.equal(formatDuration(4_000), "4s");
		assert.equal(formatDuration(4_999), "4s");
		assert.equal(formatDuration(42_000), "42s");
		assert.equal(formatDuration(59_999), "59s");
	});

	it("prints minutes and two-digit seconds below an hour, a space between the units", () => {
		assert.equal(formatDuration(60_000), "1m 00s");
		assert.equal(formatDuration(64_000), "1m 04s");
		assert.equal(formatDuration(192_000), "3m 12s");
		assert.equal(formatDuration(242_000), "4m 02s");
		assert.equal(formatDuration(3_599_999), "59m 59s");
	});

	it("prints hours and two-digit minutes from an hour, and no seconds", () => {
		assert.equal(formatDuration(3_600_000), "1h 00m");
		assert.equal(formatDuration(3_720_000), "1h 02m");
		assert.equal(formatDuration(3_723_000), "1h 02m");
		assert.equal(formatDuration(36_000_000), "10h 00m");
	});

	it("never prints a negative or a broken duration", () => {
		assert.equal(formatDuration(-5_000), "0s");
		assert.equal(formatDuration(Number.NaN), "0s");
		assert.equal(formatDuration(Number.POSITIVE_INFINITY), "0s");
	});

	it("is never wider than seven columns below a hundred hours, so a dense panel keeps its line", () => {
		for (const ms of [0, 59_000, 60_000, 3_599_000, 3_600_000, 359_999_000]) {
			assert.ok(formatDuration(ms).length <= 7, `${ms} -> ${formatDuration(ms)}`);
		}
	});
});

describe("formatTokens", () => {
	it("prints a count below a thousand in full", () => {
		assert.equal(formatTokens(0), "0");
		assert.equal(formatTokens(999), "999");
	});

	it("prints one decimal below ten thousand, then none", () => {
		assert.equal(formatTokens(1000), "1.0k");
		assert.equal(formatTokens(9100), "9.1k");
		assert.equal(formatTokens(9_999), "10.0k");
		assert.equal(formatTokens(10_000), "10k");
		assert.equal(formatTokens(86_200), "86k");
		assert.equal(formatTokens(999_999), "1000k");
	});

	it("switches to millions the same way", () => {
		assert.equal(formatTokens(1_000_000), "1.0M");
		assert.equal(formatTokens(1_236_000), "1.2M");
		assert.equal(formatTokens(10_000_000), "10M");
		assert.equal(formatTokens(Number.NaN), "0");
	});
});

describe("formatUsd", () => {
	it("prints cents from one cent up", () => {
		assert.equal(formatUsd(0.01), "$0.01");
		assert.equal(formatUsd(0.42), "$0.42");
		assert.equal(formatUsd(2), "$2.00");
	});

	it("prints a third decimal above zero and below one cent", () => {
		assert.equal(formatUsd(0.004), "$0.004");
		assert.equal(formatUsd(0.009), "$0.009");
	});

	it("prints zero as no cents and never a broken amount", () => {
		assert.equal(formatUsd(0), "$0.00");
		assert.equal(formatUsd(Number.NaN), "$0.00");
	});

	it("decides on the rounded figure, so a sum never reads as ten mils", () => {
		assert.equal(formatUsd(0.1 + 0.2), "$0.30");
		assert.equal(formatUsd(0.0099999), "$0.01");
	});
});
