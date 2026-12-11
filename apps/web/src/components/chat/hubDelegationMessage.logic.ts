// FILE: hubDelegationMessage.logic.ts
// Purpose: Recognizes the user turn a Hub worker receives from Synara (the server's
//          renderHubWorkPrompt: protocol lines, the coordinator brief, the source messages
//          as JSON) so the transcript can show it as one compact row. Display only: the
//          agent always got the full text.
// Layer: Web chat presentation logic (pure)
// Exports: hubDelegationBrief, hubDelegationTitle

import type { ChatMessage } from "~/types";
import { hubWorkBriefFromPrompt } from "~/mates/mateThread.logic";

/**
 * The coordinator brief of a Hub delegation turn, or null for any other message. Only an
 * agent-dispatched user turn in the server's exact prompt shape counts, never text a person
 * typed.
 */
export function hubDelegationBrief(
  message: Pick<ChatMessage, "role" | "text" | "dispatchOrigin">,
): string | null {
  if (message.role !== "user" || message.dispatchOrigin !== "agent") return null;
  return hubWorkBriefFromPrompt(message.text);
}

const TITLE_MAX_CHARS = 160;
// Markdown that opens a line: a heading, a list or quote mark, a numbered item.
const LINE_MARKUP = /^(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)+/u;
const EMPHASIS = /^(\*\*|__)(.+)\1$/u;

/** The brief's first meaningful line, without its markdown, for the collapsed row. */
export function hubDelegationTitle(brief: string): string | null {
  for (const rawLine of brief.split("\n")) {
    let line = rawLine.trim().replace(LINE_MARKUP, "").trim();
    line = line.replace(EMPHASIS, "$2").trim();
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 1)}…` : line;
  }
  return null;
}
