// FILE: chatRouteRecovery.ts
// Purpose: Gives route restore flows one authoritative backend refresh before falling back.
// Layer: Routing support
// Exports: empty-startup snapshot recovery helper shared by chat index and thread routes.

import type { NativeApi } from "@synara/contracts";

import { LAST_ROUTE_KEY } from "./appNavigation";
import { clearMissingSidebarThreadRoute } from "./components/Sidebar.uiState";
import { executionSessionStorage } from "./lib/hosts/executionStorage";
import { useRecentViewsStore } from "./recentViewsStore";
import { EMPTY_ROUTE_RESTORE_FALLBACK_DELAY_MS } from "./chatRouteRestore";
import {
  requestEmptyRouteRestoreRefresh,
  type EmptyRouteRestoreRefreshResult,
} from "./routeRestoreRefreshCoordinator";

export function waitForEmptyRouteRestoreFallbackDelay(): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, EMPTY_ROUTE_RESTORE_FALLBACK_DELAY_MS);
  });
}

// EventRouter owns the live shell sequence fence. Route restore must request its
// recovery path instead of applying backend snapshots directly to the store.
export async function refreshEmptyRouteRestoreSnapshot(
  api: NativeApi | undefined,
): Promise<EmptyRouteRestoreRefreshResult> {
  if (!api) {
    return "unknown";
  }

  return await requestEmptyRouteRestoreRefresh();
}

/** Only after a hydrated nonempty shell or a verified-empty recovery, and
 * only for the local thread. Preserve every other route and account. */
export function forgetMissingThreadRoute(
  threadId: string,
  localEnvironmentId: string | null,
): void {
  clearMissingSidebarThreadRoute(threadId, localEnvironmentId);
  const { recentViews } = useRecentViewsStore.getState();
  const keep = recentViews.filter((view) => view.kind !== "thread" || view.threadId !== threadId);
  if (keep.length !== recentViews.length) useRecentViewsStore.setState({ recentViews: keep });
  try {
    const href = executionSessionStorage.getItem(LAST_ROUTE_KEY);
    const path = href?.split(/[?#]/, 1)[0];
    const match = path && /^\/([^/]+)\/?$/.exec(path);
    if (match && decodeURIComponent(match[1]!) === threadId) {
      executionSessionStorage.removeItem(LAST_ROUTE_KEY);
    }
  } catch {
    // Malformed URLs and unavailable session storage cannot block a fresh chat.
  }
}
