// FILE: claudeForkPromptBlocks.ts
// Purpose: Removes TrapFast prompt blocks from a freshly forked native Claude transcript.
// Layer: Provider native transcript maintenance

import { readFile } from "node:fs/promises";

import { replaceClaudeTranscriptFile } from "./claudeImportedCopyDates.ts";
import { findClaudeSessionTranscriptPath } from "./claudeProjectImport.ts";
import { stripTrapFastBlocks, TRAPFAST_PROMPT_BLOCK_TAG } from "./trapFastMode.ts";

const TRAPFAST_OPEN_TAG = `<${TRAPFAST_PROMPT_BLOCK_TAG}>`;

// Only the user's own text parts carry blocks; tool results stay byte-for-byte.
function stripUserContent(content: unknown): unknown {
  if (typeof content === "string") return stripTrapFastBlocks(content);
  if (!Array.isArray(content)) return content;
  let changed = false;
  const stripped = content.flatMap((part: unknown) => {
    if (!part || typeof part !== "object") return [part];
    const candidate = part as { readonly type?: unknown; readonly text?: unknown };
    if (candidate.type !== "text" || typeof candidate.text !== "string") return [part];
    const text = stripTrapFastBlocks(candidate.text);
    if (text === candidate.text) return [part];
    changed = true;
    // A turn sent with only attachments has a text part made of blocks alone.
    return text.length === 0 ? [] : [{ ...candidate, text }];
  });
  // The API rejects empty content, so a message that was only blocks stays as it was.
  return !changed || stripped.length === 0 ? content : stripped;
}

/**
 * Removes TrapFast blocks from the user messages of a native copy, so a fork
 * starts without the mode's instructions. The fork's own turns add them again
 * when the mode is on. A missing copy is left alone: nothing was written.
 */
export async function stripClaudeCopyPromptBlocks(input: {
  readonly copiedSessionId: string;
  readonly configDir?: string;
}): Promise<void> {
  const file = await findClaudeSessionTranscriptPath({
    sessionId: input.copiedSessionId,
    ...(input.configDir ? { configDir: input.configDir } : {}),
  });
  if (!file) return;
  const text = await readFile(file, "utf8");
  if (!text.includes(TRAPFAST_OPEN_TAG)) return;
  let changed = false;
  const updated = text
    .split("\n")
    .map((line) => {
      if (!line.includes(TRAPFAST_OPEN_TAG)) return line;
      const entry = JSON.parse(line) as Record<string, unknown>;
      const message = entry.message as { readonly content?: unknown } | undefined;
      if (entry.type !== "user" || !message || typeof message !== "object") return line;
      const content = stripUserContent(message.content);
      if (content === message.content) return line;
      changed = true;
      return JSON.stringify({ ...entry, message: { ...message, content } });
    })
    .join("\n");
  if (!changed) return;
  await replaceClaudeTranscriptFile(file, updated);
}
