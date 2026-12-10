// FILE: pinnedThreadsStore.test.ts
// Purpose: Verifies the global pinned-thread store mutates ids predictably.
// Layer: UI state store test

import { beforeEach, describe, expect, it } from "vitest";
import { ThreadId } from "@synara/contracts";
import { usePinnedThreadsStore } from "./pinnedThreadsStore";

describe("usePinnedThreadsStore", () => {
  beforeEach(() => {
    usePinnedThreadsStore.setState({ pinnedThreadIds: [], legacyPinsMigrated: false });
  });

  it("toggles a pinned thread id on and off", () => {
    usePinnedThreadsStore.getState().togglePinnedThread("thread-1" as ThreadId);
    expect(usePinnedThreadsStore.getState().pinnedThreadIds).toEqual(["thread-1"]);

    usePinnedThreadsStore.getState().togglePinnedThread("thread-1" as ThreadId);
    expect(usePinnedThreadsStore.getState().pinnedThreadIds).toEqual([]);
  });

  it("retires the saved list once migrated so a stale device cannot re-pin", () => {
    usePinnedThreadsStore.getState().pinThread("thread-1" as ThreadId);
    usePinnedThreadsStore.getState().completeLegacyMigration();
    expect(usePinnedThreadsStore.getState()).toMatchObject({
      pinnedThreadIds: [],
      legacyPinsMigrated: true,
    });

    usePinnedThreadsStore.getState().pinThread("thread-2" as ThreadId);
    usePinnedThreadsStore.getState().togglePinnedThread("thread-3" as ThreadId);
    expect(usePinnedThreadsStore.getState().pinnedThreadIds).toEqual([]);
  });
});
