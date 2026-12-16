import type { LegendListRef } from "@legendapp/list/react";

import type { ThreadRef } from "../../storeState";

export type TranscriptScrollTarget = Pick<LegendListRef, "scrollToEnd">;
export type TranscriptScrollCancellationTarget = Pick<
  LegendListRef,
  "getScrollableNode" | "scrollToOffset"
>;

export function stopTranscriptScrollAtCurrentOffset(
  target: TranscriptScrollCancellationTarget,
): Promise<void> {
  const scrollNode = target.getScrollableNode();
  const offset = scrollNode.scrollTop;
  scrollNode.scrollTo({ top: offset, behavior: "auto" });
  return target.scrollToOffset({
    offset,
    animated: false,
  });
}

export const ANCHOR_SLIDE_DURATION_MS = 320;

export function anchorSlideOffsetPx(input: {
  readonly fromPx: number;
  readonly toPx: number;
  readonly elapsedMs: number;
  readonly durationMs?: number;
}): number {
  const durationMs = input.durationMs ?? ANCHOR_SLIDE_DURATION_MS;
  if (!(durationMs > 0) || input.elapsedMs >= durationMs) {
    return input.toPx;
  }
  const progress = Math.max(0, input.elapsedMs) / durationMs;
  const eased = 1 - (1 - progress) ** 3;
  return input.fromPx + (input.toPx - input.fromPx) * eased;
}

/** A smooth jump can finish on estimated row sizes; re-issuing it without animation after measurement lands on the real end. */
export async function scrollTranscriptToSettledEnd(input: {
  readonly target: TranscriptScrollTarget;
  readonly isCurrent: () => boolean;
  readonly beforeFinalScroll?: () => void;
}): Promise<boolean> {
  await input.target.scrollToEnd({ animated: true });
  if (!input.isCurrent()) {
    return false;
  }

  input.beforeFinalScroll?.();
  await input.target.scrollToEnd({ animated: false });
  return input.isCurrent();
}

/**
 * Identifies whose scroll state a transcript holds. Thread ids from different
 * computers can collide, so follow, detach and pending-send ownership are keyed
 * by the thread's environment too: switching between a local thread and a
 * remote one never inherits the other's scroll. A missing environment is local.
 */
export function transcriptScrollKey(ref: ThreadRef | null): string | null {
  if (ref === null) return null;
  return JSON.stringify([ref.environmentId ?? null, ref.threadId]);
}
