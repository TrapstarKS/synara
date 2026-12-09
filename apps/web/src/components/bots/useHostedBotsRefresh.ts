import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { subscribeToWindowReturn } from "~/hooks/useRefreshOnWindowReturn";
import { startVisibleInterval } from "~/lib/visibleInterval";
import { HOSTED_BOTS_STALE_TIME_MS, hostedBotsQueryKeys } from "~/lib/serverReactQuery";

/** Overview poll cadence; well above the server cache TTL so each tick can reach the workspace. */
export const HOSTED_BOTS_REFRESH_INTERVAL_MS = 30_000;

/**
 * Refreshes the hosted Bots overview while the page is visible and when the
 * window comes back. Hidden pages never tick. A refresh is skipped while the
 * cached overview is still fresh, so the resume tick and the window-return
 * signal (which both fire on `visibilitychange`) cost one read at most.
 */
export function startHostedBotsRefresh(
  queryClient: QueryClient,
  connectorId: string,
  intervalMs: number = HOSTED_BOTS_REFRESH_INTERVAL_MS,
): () => void {
  const queryKey = hostedBotsQueryKeys.overview(connectorId);
  const refresh = () => {
    const updatedAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
    if (updatedAt > 0 && Date.now() - updatedAt < HOSTED_BOTS_STALE_TIME_MS) return;
    return queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
  };
  const stopInterval = startVisibleInterval(() => void refresh(), intervalMs);
  const stopWindowReturn = subscribeToWindowReturn(refresh);
  return () => {
    stopInterval();
    stopWindowReturn();
  };
}

/** Runs {@link startHostedBotsRefresh} while `active` and a connector exist; cleans up on unmount. */
export function useHostedBotsRefresh(connectorId: string | null, active: boolean): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!active || !connectorId) return;
    return startHostedBotsRefresh(queryClient, connectorId);
  }, [active, connectorId, queryClient]);
}
