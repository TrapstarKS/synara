// Streaming highlights must converge to exactly what whole-block highlighting renders.
import { getSharedHighlighter, type DiffsHighlighter } from "@pierre/diffs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createIncrementalHighlighter } from "./incrementalHighlighting";
import { PREFERRED_HIGHLIGHTER } from "./syntaxHighlighting";

let highlighter: DiffsHighlighter;

beforeAll(async () => {
  highlighter = await getSharedHighlighter({
    themes: ["github-dark"],
    langs: ["typescript"],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const whole = (code: string) =>
  highlighter.codeToHtml(code, { lang: "typescript", theme: "github-dark" });

describe("createIncrementalHighlighter", () => {
  it("matches whole-block highlighting after every streamed chunk", () => {
    const code = "const a = `x\n${b}`;\n/* c\n d */ let q = 1;\n\nfoo(<T,>() => 'é');\n";
    const prefixes = Array.from({ length: code.length + 1 }, (_, end) => code.slice(0, end));
    const highlight = createIncrementalHighlighter(highlighter, "typescript", "github-dark");
    const tokenize = vi.spyOn(highlighter, "codeToTokens");
    // Each prefix twice: a repeated render must not feed the tokenizer again.
    const streamed = prefixes.map((prefix) => (highlight(prefix), highlight(prefix)));
    // Only the empty shell is tokenized whole; the text goes through the stream.
    expect(tokenize).toHaveBeenCalledTimes(1);
    tokenize.mockRestore();
    prefixes.forEach((prefix, index) => {
      expect(streamed[index], JSON.stringify(prefix)).toBe(whole(prefix));
    });
    highlight.dispose();
  });

  it("starts over when the block is rewritten or carries carriage returns", () => {
    const highlight = createIncrementalHighlighter(highlighter, "typescript", "github-dark");
    highlight("let first = 1;\nlet sec");
    expect(highlight("const other = 2;\n")).toBe(whole("const other = 2;\n"));
    expect(highlight("const other = 2;\r\nx")).toBe(whole("const other = 2;\r\nx"));
    expect(highlight("const other = 2;\nx")).toBe(whole("const other = 2;\nx"));
    highlight.dispose();
  });
});
