/**
 * Claude Code writes refused and failed requests into the conversation as text, for example
 * "API Error: Opus 5.5's safeguards flagged this session ... Details: `[cyber]`". That text is
 * useless to any agent, so Synara keeps it out of transcripts, replays, memory, and thread reads.
 */
// ponytail: matches the CLI's fixed wording; switch to a stored flag if the wording changes.
export function isProviderApiErrorText(text: string): boolean {
  return text.trimStart().startsWith("API Error:") || /safeguards flagged this session/i.test(text);
}

/**
 * Older Synara builds also recorded a safeguard refusal as a failed turn with this notice, so
 * existing threads still carry it in activities and the session error.
 */
// ponytail: also hides genuine invalid_request failures; they are rare and the turn still ends.
export function isProviderRefusalNotice(text: string | null | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  return trimmed === "Claude rejected the request as invalid." || isProviderApiErrorText(trimmed);
}
