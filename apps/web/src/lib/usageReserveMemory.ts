// FILE: usageReserveMemory.ts
// Purpose: Remember the largest usage reserve seen in each rate-limit window, so a
// deficit can still say how much reserve the window had (D-130 = B).
// Record from a hook or effect only; `deriveProviderUsageDisplayRow` stays pure.

import * as Schema from "effect/Schema";
import { useEffect } from "react";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "~/hooks/useLocalStorage";

export const USAGE_RESERVE_MEMORY_STORAGE_KEY = "synara:usage-reserve-memory:v1";
export const USAGE_RESERVE_MEMORY_MAX_ENTRIES = 32;

const UsageReserveEntries = Schema.Array(
  Schema.Struct({ key: Schema.String, resetsAtMs: Schema.Finite, peakPercent: Schema.Finite }),
);
type UsageReserveEntry = (typeof UsageReserveEntries.Type)[number];

/** One window of one provider row: `instanceId|label|resetsAt`. */
export function usageReserveKey(instanceId: string, label: string, resetsAt: string): string {
  return `${instanceId}|${label}|${resetsAt}`;
}

/** Memory key for a display row, or null when the row has no window end to scope it to. */
export function usageReserveKeyForRow(
  instanceId: string | null | undefined,
  row: { label: string; resetsAt?: string | undefined },
): string | null {
  return instanceId && row.resetsAt ? usageReserveKey(instanceId, row.label, row.resetsAt) : null;
}

function resetsAtMsFromKey(key: string): number {
  return Date.parse(key.slice(key.lastIndexOf("|") + 1));
}

function readLiveEntries(nowMs: number): UsageReserveEntry[] {
  let entries: readonly UsageReserveEntry[];
  try {
    entries = getLocalStorageItem(USAGE_RESERVE_MEMORY_STORAGE_KEY, UsageReserveEntries) ?? [];
  } catch {
    // Corrupt or old-format data: start over rather than break the usage surfaces.
    removeLocalStorageItem(USAGE_RESERVE_MEMORY_STORAGE_KEY);
    return [];
  }
  return entries.filter((entry) => entry.resetsAtMs > nowMs);
}

/**
 * Record a pace delta (used minus expected; negative is a reserve) for a window.
 * Only reserves inside the current window are kept; storage is written only when
 * the peak grows, so calling it on every render-driven effect stays cheap.
 */
export function recordUsageReserve(key: string, deltaPercent: number, nowMs = Date.now()): void {
  const reservePercent = -deltaPercent;
  const resetsAtMs = resetsAtMsFromKey(key);
  if (!(reservePercent > 0) || !Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) return;

  const entries = readLiveEntries(nowMs);
  const existing = entries.find((entry) => entry.key === key);
  if (existing && existing.peakPercent >= reservePercent) return;

  const next = entries.filter((entry) => entry.key !== key);
  next.push({ key, resetsAtMs, peakPercent: reservePercent });
  // Most recently grown last; drop the oldest past the cap.
  setLocalStorageItem(
    USAGE_RESERVE_MEMORY_STORAGE_KEY,
    next.slice(-USAGE_RESERVE_MEMORY_MAX_ENTRIES),
    UsageReserveEntries,
  );
}

/** Largest reserve (positive percent) seen in this still-open window, or null. */
export function peakUsageReserve(key: string, nowMs = Date.now()): number | null {
  return readLiveEntries(nowMs).find((entry) => entry.key === key)?.peakPercent ?? null;
}

/**
 * Records the current delta after render and returns the window's peak reserve,
 * including the current one. Never sets state, so it cannot cause a render loop.
 */
export function useUsageReserveMemory(
  key: string | null,
  deltaPercent: number | null,
): number | null {
  useEffect(() => {
    if (key !== null && deltaPercent !== null) recordUsageReserve(key, deltaPercent);
  }, [key, deltaPercent]);
  if (key === null) return null;
  const stored = peakUsageReserve(key);
  const current = deltaPercent !== null && deltaPercent < 0 ? -deltaPercent : null;
  if (stored === null) return current;
  return current === null ? stored : Math.max(stored, current);
}
