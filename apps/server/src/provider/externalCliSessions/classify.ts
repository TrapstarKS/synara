import type { ExternalCliSessionState } from "@synara/contracts";

// Live state of an external Claude/Codex CLI session (#101), derived only from the kind and
// time of the transcript's last event. No transcript content reaches this function.

const MINUTE_MS = 60_000;

/** Sessions quiet for longer than this are not listed at all. */
export const LIVE_WINDOW_MS = 30 * MINUTE_MS;
/** A tool call still waiting for its result can run quietly this long (builds, tests). */
export const TOOL_QUIET_MS = 10 * MINUTE_MS;
/** The model may think or stream silently this long before the session counts as done. */
export const THINK_QUIET_MS = 3 * MINUTE_MS;
/** Any other last event turns the session done after this much silence. */
export const DONE_AFTER_MS = 3 * MINUTE_MS;

/**
 * - `tool-pending`: a tool call without its result yet.
 * - `thinking`: model output still in progress (thinking or streaming).
 * - `turn-complete`: the assistant ended its turn.
 * - `other`: anything else (user prompt, tool result, system line).
 */
export type LiveSessionEventKind = "tool-pending" | "thinking" | "turn-complete" | "other";

export interface LiveSessionClassifyInput {
  readonly lastEventKind: LiveSessionEventKind;
  /** Epoch ms of the last event. */
  readonly lastEventAt: number;
  /** Epoch ms of the current clock. */
  readonly now: number;
}

/** Returns the session state, or `null` when the session is outside the live window. */
export function classifyLiveSession(
  input: LiveSessionClassifyInput,
): ExternalCliSessionState | null {
  if (!Number.isFinite(input.lastEventAt) || !Number.isFinite(input.now)) return null;
  // A timestamp slightly ahead of the clock (skew) counts as "just now".
  const quietMs = Math.max(0, input.now - input.lastEventAt);
  if (quietMs > LIVE_WINDOW_MS) return null;
  switch (input.lastEventKind) {
    case "tool-pending":
      return quietMs < TOOL_QUIET_MS ? "working" : "done";
    case "thinking":
      return quietMs < THINK_QUIET_MS ? "working" : "done";
    case "turn-complete":
      return "done";
    case "other":
      return quietMs < DONE_AFTER_MS ? "working" : "done";
  }
}
