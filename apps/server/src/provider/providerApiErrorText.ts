/**
 * Claude Code writes refused and failed requests into the conversation as text, for example
 * "API Error: Opus 5.5's safeguards flagged this session ... Details: `[cyber]`". That text is
 * useless to any agent, so Synara keeps it out of transcripts, replays, memory, and thread reads.
 */
// ponytail: matches the CLI's fixed wording; switch to a stored flag if the wording changes.
export function isProviderApiErrorText(text: string): boolean {
  return text.trimStart().startsWith("API Error:") || /safeguards flagged this session/i.test(text);
}
