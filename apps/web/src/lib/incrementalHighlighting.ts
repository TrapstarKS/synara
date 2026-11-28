// FILE: incrementalHighlighting.ts
// Purpose: Highlight a code block that only grows (a streaming chat code
//          fence) by tokenizing the appended text instead of the whole block.
// Layer: Web UI utility
// Depends on: @pierre/diffs stream tokenizer and token renderers; lives apart
//             from syntaxHighlighting.ts so the diff library stays out of the
//             chunks that import that module statically.

import {
  hastToHtml,
  renderTokenLines,
  tokensToHtml,
  type DiffsHighlighter,
  type DiffsStreamTokenizer,
  type ThemedToken,
} from "@pierre/diffs";

import { highlightCodeToHtmlWithFallback } from "./syntaxHighlighting";
import type { DiffThemeName } from "./diffTheme";

const CLOSING_TAGS = "</code></pre>";

export interface IncrementalHighlighter {
  /** The markup `codeToHtml` would produce for `code`. */
  (code: string): string;
  dispose(): void;
}

export function createIncrementalHighlighter(
  highlighter: DiffsHighlighter,
  language: string,
  themeName: DiffThemeName,
): IncrementalHighlighter {
  const options = { lang: language, theme: themeName };
  let tokenizer: DiffsStreamTokenizer | undefined;
  let opening: string | undefined;
  let previous = "";
  // Finished lines are serialized once, each followed by its separator.
  let completedHtml = "";
  let pendingLine: ThemedToken[] = [];
  // Renders can repeat with the same code (StrictMode, unrelated updates).
  let lastHtml: string | undefined;

  const lineHtml = (tokens: ThemedToken[]) =>
    hastToHtml(renderTokenLines([tokens], { cacheHtmlStyles: true })[0]!);

  function dispose() {
    tokenizer?.dispose();
    tokenizer = undefined;
    previous = "";
    completedHtml = "";
    pendingLine = [];
    lastHtml = undefined;
  }

  function highlight(code: string): string {
    // ANSI and carriage returns need the whole-source normalization path.
    if (language === "ansi" || code.includes("\r")) {
      dispose();
      return highlightCodeToHtmlWithFallback(highlighter, code, language, themeName);
    }
    if (code === previous && lastHtml !== undefined) return lastHtml;
    if (!code.startsWith(previous)) dispose();
    try {
      if (opening === undefined) {
        const empty = { ...highlighter.codeToTokens("", options), tokens: [] };
        const shell = tokensToHtml("", empty, options, true);
        opening = shell.slice(0, shell.length - CLOSING_TAGS.length);
      }
      tokenizer ??= highlighter.createStreamTokenizer(options);
      const update = tokenizer.enqueue(code.slice(previous.length));
      if (update instanceof Promise) {
        // A grammar still loading: highlight this pass whole, retry next time.
        void update.catch(() => undefined);
        dispose();
        return highlightCodeToHtmlWithFallback(highlighter, code, language, themeName);
      }
      previous = code;
      for (const token of update.stable) {
        if (token.content === "\n") {
          completedHtml += `${lineHtml(pendingLine)}\n`;
          pendingLine = [];
        } else {
          pendingLine.push(token);
        }
      }
      lastHtml = `${opening}${completedHtml}${lineHtml([...pendingLine, ...update.unstable])}${CLOSING_TAGS}`;
      return lastHtml;
    } catch {
      dispose();
      return highlightCodeToHtmlWithFallback(highlighter, code, language, themeName);
    }
  }

  return Object.assign(highlight, { dispose });
}
