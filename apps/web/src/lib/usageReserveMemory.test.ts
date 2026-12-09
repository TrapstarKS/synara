import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it } from "vitest";

import { getLocalStorageItem, removeLocalStorageItem } from "~/hooks/useLocalStorage";
import {
  peakUsageReserve,
  recordUsageReserve,
  USAGE_RESERVE_MEMORY_MAX_ENTRIES,
  USAGE_RESERVE_MEMORY_STORAGE_KEY,
  usageReserveKey,
} from "./usageReserveMemory";

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const RESET = "2026-12-08T15:00:00.000Z";
const NEXT_RESET = "2026-12-08T20:00:00.000Z";

beforeEach(() => {
  removeLocalStorageItem(USAGE_RESERVE_MEMORY_STORAGE_KEY);
});

describe("usageReserveMemory", () => {
  it("keeps the peak reserve and ignores deficits and smaller reserves", () => {
    const key = usageReserveKey("codex", "5h", RESET);
    expect(peakUsageReserve(key, NOW)).toBeNull();

    recordUsageReserve(key, 4, NOW);
    expect(peakUsageReserve(key, NOW)).toBeNull();

    recordUsageReserve(key, -3.2, NOW);
    recordUsageReserve(key, -1, NOW);
    recordUsageReserve(key, 5, NOW);
    expect(peakUsageReserve(key, NOW)).toBe(3.2);

    recordUsageReserve(key, -7.5, NOW);
    expect(peakUsageReserve(key, NOW)).toBe(7.5);
  });

  it("starts a new window from scratch and forgets expired windows", () => {
    const oldWindow = usageReserveKey("codex", "5h", RESET);
    const newWindow = usageReserveKey("codex", "5h", NEXT_RESET);
    recordUsageReserve(oldWindow, -9, NOW);
    expect(peakUsageReserve(newWindow, NOW)).toBeNull();

    const afterReset = Date.parse(RESET) + 1;
    expect(peakUsageReserve(oldWindow, afterReset)).toBeNull();
    recordUsageReserve(oldWindow, -12, afterReset);
    expect(peakUsageReserve(oldWindow, NOW)).toBe(9);

    recordUsageReserve(newWindow, -2, afterReset);
    expect(peakUsageReserve(newWindow, afterReset)).toBe(2);
    const stored = getLocalStorageItem(USAGE_RESERVE_MEMORY_STORAGE_KEY, Schema.Unknown);
    expect(JSON.stringify(stored)).not.toContain(RESET);
  });

  it(`keeps at most ${USAGE_RESERVE_MEMORY_MAX_ENTRIES} entries, dropping the oldest`, () => {
    const keys = Array.from({ length: USAGE_RESERVE_MEMORY_MAX_ENTRIES + 3 }, (_, index) =>
      usageReserveKey(`instance-${index}`, "Weekly", RESET),
    );
    for (const key of keys) recordUsageReserve(key, -1, NOW);

    expect(keys.slice(0, 3).map((key) => peakUsageReserve(key, NOW))).toEqual([null, null, null]);
    expect(keys.slice(3).every((key) => peakUsageReserve(key, NOW) === 1)).toBe(true);
  });

  it("ignores malformed keys", () => {
    recordUsageReserve("codex|5h|not-a-date", -4, NOW);
    expect(peakUsageReserve("codex|5h|not-a-date", NOW)).toBeNull();
  });
});
