import { ThreadId, type NativeApi } from "@synara/contracts";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { LAST_ROUTE_KEY } from "./appNavigation";
import {
  readSidebarUiState,
  persistSidebarUiState,
  subscribeSidebarUiState,
} from "./components/Sidebar.uiState";
import { createMemoryStorage } from "./lib/storage";
import { useRecentViewsStore } from "./recentViewsStore";
import { forgetMissingThreadRoute, refreshEmptyRouteRestoreSnapshot } from "./chatRouteRecovery";
import { registerEmptyRouteRestoreRefresh } from "./routeRestoreRefreshCoordinator";

let unregister: (() => void) | undefined;

afterEach(() => {
  unregister?.();
  unregister = undefined;
});

describe("refreshEmptyRouteRestoreSnapshot", () => {
  it("returns unknown when the backend is unavailable", async () => {
    await expect(refreshEmptyRouteRestoreSnapshot(undefined)).resolves.toBe("unknown");
  });

  it("delegates snapshot recovery to EventRouter's registered coordinator", async () => {
    const refresh = vi.fn().mockResolvedValue("restored");
    unregister = registerEmptyRouteRestoreRefresh(refresh);

    await expect(refreshEmptyRouteRestoreSnapshot({} as NativeApi)).resolves.toBe("restored");

    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("missing route cleanup", () => {
  beforeEach(() => {
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("sessionStorage", createMemoryStorage());
  });
  afterEach(() => {
    useRecentViewsStore.setState(useRecentViewsStore.getInitialState(), true);
    vi.unstubAllGlobals();
  });

  it("clears only the expired thread including split variants, keeping preferences and unrelated views", () => {
    const preferences = {
      ...readSidebarUiState(),
      activityViewEnabled: true,
      chatThreadListExtraPages: 3,
    };
    persistSidebarUiState({
      ...preferences,
      lastThreadRoute: { threadId: "gone id", splitViewId: "split" },
    });
    sessionStorage.setItem(LAST_ROUTE_KEY, "/gone%20id?splitViewId=split");
    const gone = { kind: "thread" as const, threadId: ThreadId.makeUnsafe("gone id") };
    const retained = [
      { kind: "settings" as const },
      { kind: "thread" as const, threadId: ThreadId.makeUnsafe("other") },
    ];
    useRecentViewsStore.setState({
      recentViews: [gone, ...retained, { ...gone, splitViewId: "split" }],
    });
    const notify = vi.fn();
    const unsubscribe = subscribeSidebarUiState(notify);
    try {
      forgetMissingThreadRoute(gone.threadId, "local");
      expect(readSidebarUiState()).toEqual(preferences);
      expect(notify).toHaveBeenCalledWith(preferences);
      expect(useRecentViewsStore.getState().recentViews).toEqual(retained);
      expect(sessionStorage.getItem(LAST_ROUTE_KEY)).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("preserves a matching peer id and a different session route", () => {
    const peer = { threadId: "gone", environmentId: "peer" };
    persistSidebarUiState({ ...readSidebarUiState(), lastThreadRoute: peer });
    for (const href of ["/computers/peer/gone", "/gone-other", "/settings?threadId=gone", "/%ZZ"]) {
      sessionStorage.setItem(LAST_ROUTE_KEY, href);
      forgetMissingThreadRoute("gone", "local");
      expect(readSidebarUiState().lastThreadRoute).toEqual(peer);
      expect(sessionStorage.getItem(LAST_ROUTE_KEY)).toBe(href);
    }
  });
});
