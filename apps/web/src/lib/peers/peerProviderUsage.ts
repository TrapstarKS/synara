// FILE: peerProviderUsage.ts
// Purpose: The provider-account usage of a thread that lives on a paired computer. The owner's
//          accounts and limits belong to that computer, so the Usage section reads them from it
//          (`server.readProviderUsageSummary`, identity-free) and lists its accounts from its
//          composer catalog, never this window's own accounts.
// Layer: Peer data (renderer, no React except the hook)

import {
  WS_METHODS,
  type EnvironmentId,
  type ProviderKind,
  type ServerGetComposerCatalogResult,
  type ServerProviderUsageSnapshot,
  type ServerProviderUsageSummary,
  type ServerReadProviderUsageSummaryResult,
} from "@synara/contracts";
import { providerUsageDisplayName } from "@synara/shared/providerUsage";
import { queryOptions, useQuery } from "@tanstack/react-query";

import type { EnvironmentUsageInstance } from "../../components/chat/environment/EnvironmentUsageSection.logic";
import { peerComposerCatalogQueryOptions } from "./peerCatalogQueries";
import type { PeerRequest } from "./peerThreadCreate";

const USAGE_REFRESH_MS = 60_000;
const PEER_USAGE_SOURCE = "peer";

/** The owner's summary shaped like a local snapshot, so the same menu model renders it. */
export function peerUsageSnapshot(
  summary: ServerProviderUsageSummary,
): ServerProviderUsageSnapshot {
  return {
    provider: summary.provider,
    instanceId: summary.instanceId,
    updatedAt: summary.updatedAt,
    limits: summary.limits,
    usageLines: summary.usageLines,
    source: PEER_USAGE_SOURCE,
    ...(summary.status ? { status: summary.status } : {}),
    ...(summary.planName ? { planName: summary.planName } : {}),
    ...(summary.detail ? { detail: summary.detail } : {}),
    ...(summary.stale !== undefined ? { stale: summary.stale } : {}),
  };
}

/** The peer's enabled accounts of one provider, from its composer catalog, as usage rows. */
export function peerUsageInstances(
  catalog: ServerGetComposerCatalogResult | undefined,
  provider: ProviderKind,
): EnvironmentUsageInstance[] {
  const providerName = providerUsageDisplayName(provider);
  return (catalog?.providers ?? [])
    .filter((account) => account.enabled && account.driver === provider)
    .map((account) => {
      const displayName = account.displayName ?? providerName;
      return {
        instanceId: account.instanceId,
        driver: provider,
        displayName,
        isDefault: account.instanceId === account.driver,
        // The peer's raw account name is not shared; a name other than the provider's own is custom.
        hasCustomName: displayName !== providerName,
      };
    });
}

export function peerProviderUsageQueryOptions(
  environmentId: EnvironmentId | null,
  provider: ProviderKind,
  readRequest: (environmentId: EnvironmentId) => PeerRequest,
) {
  return queryOptions({
    queryKey: ["peer-provider-usage", environmentId, provider],
    enabled: Boolean(environmentId),
    retry: false,
    staleTime: USAGE_REFRESH_MS,
    refetchInterval: USAGE_REFRESH_MS,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const result = await readRequest(environmentId!)<ServerReadProviderUsageSummaryResult>(
        WS_METHODS.serverReadProviderUsageSummary,
        { provider },
      );
      return result.accounts.map(peerUsageSnapshot);
    },
  });
}

export interface PeerProviderUsage {
  readonly instances: ReadonlyArray<EnvironmentUsageInstance>;
  readonly snapshots: ReadonlyArray<ServerProviderUsageSnapshot>;
}

const NO_INSTANCES: ReadonlyArray<EnvironmentUsageInstance> = [];
const NO_SNAPSHOTS: ReadonlyArray<ServerProviderUsageSnapshot> = [];

/** What the Usage section lists for a thread of a paired computer: its accounts and limits. */
export function usePeerProviderUsage(
  environmentId: EnvironmentId | null,
  provider: ProviderKind,
  readRequest: (environmentId: EnvironmentId) => PeerRequest,
): PeerProviderUsage {
  const catalogQuery = useQuery(peerComposerCatalogQueryOptions(environmentId, true, readRequest));
  const usageQuery = useQuery(peerProviderUsageQueryOptions(environmentId, provider, readRequest));
  return {
    instances: catalogQuery.data ? peerUsageInstances(catalogQuery.data, provider) : NO_INSTANCES,
    snapshots: usageQuery.data ?? NO_SNAPSHOTS,
  };
}
