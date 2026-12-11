// FILE: peerHubSummaries.ts
// Purpose: Each paired computer's Hub summaries (`projectAgent.listSummaries`): which threads
//          are its Hubs' members and coordinators. Without them a peer's Hub workers look like
//          ordinary chats and flood the Activity list. Polled while the peer is online, kept
//          while it is away.
// Layer: Peer data hook (react-query over the peer relay)

import { useQueries } from "@tanstack/react-query";
import {
  WS_METHODS,
  type EnvironmentId,
  type ProjectAgentListSummariesResult,
  type ProjectAgentSummary,
} from "@synara/contracts";
import { useMemo } from "react";

import type { PeerEnvironment } from "./environmentRegistry";
import { getSharedPeerEnvironmentApi, type EnvironmentApi } from "./environmentApi";
import type { PeerConnectionState } from "./peerConnectionState";

/** Same cadence as this computer's own Hub summaries poll. */
export const PEER_HUB_SUMMARIES_POLL_MS = 30_000;

export function peerHubSummariesQueryKey(environmentId: EnvironmentId) {
  return ["peer-project-agent-summaries", environmentId] as const;
}

export async function fetchPeerHubSummariesFrom(
  api: Pick<EnvironmentApi, "request">,
): Promise<readonly ProjectAgentSummary[]> {
  const result = await api.request<ProjectAgentListSummariesResult>(
    WS_METHODS.projectAgentListSummaries,
    {},
  );
  return result.summaries;
}

export async function fetchPeerHubSummaries(
  environmentId: EnvironmentId,
): Promise<readonly ProjectAgentSummary[]> {
  return fetchPeerHubSummariesFrom(getSharedPeerEnvironmentApi(environmentId));
}

const NO_SUMMARIES: ReadonlyMap<EnvironmentId, readonly ProjectAgentSummary[]> = new Map();

/**
 * The latest summaries of every registered peer. A peer that is not online stops polling but
 * keeps its last answer, so its Hubs stay listed (and its workers stay out of Activity) while
 * it is away. A peer that never answered is absent from the map.
 */
export function usePeerHubSummaries(
  peers: readonly PeerEnvironment[],
  connectionStates: Readonly<Record<string, PeerConnectionState | undefined>>,
): ReadonlyMap<EnvironmentId, readonly ProjectAgentSummary[]> {
  const queries = useQueries({
    queries: peers.map((peer) => {
      const environmentId = peer.ref.environmentId;
      return {
        queryKey: peerHubSummariesQueryKey(environmentId),
        enabled: connectionStates[environmentId] === "online",
        retry: 1,
        staleTime: PEER_HUB_SUMMARIES_POLL_MS / 2,
        refetchInterval: PEER_HUB_SUMMARIES_POLL_MS,
        refetchOnWindowFocus: true,
        queryFn: () => fetchPeerHubSummaries(environmentId),
      };
    }),
  });
  // The results array is new on every render; the update times say when an answer changed.
  const updatedKey = queries.map((query) => query.dataUpdatedAt).join(",");
  const peerKey = peers.map((peer) => peer.ref.environmentId).join(",");
  return useMemo(() => {
    const byEnvironmentId = new Map<EnvironmentId, readonly ProjectAgentSummary[]>();
    peers.forEach((peer, index) => {
      const data = queries[index]?.data;
      if (data) byEnvironmentId.set(peer.ref.environmentId, data);
    });
    return byEnvironmentId.size === 0 ? NO_SUMMARIES : byEnvironmentId;
    // updatedKey and peerKey stand in for the queries and peers arrays.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatedKey, peerKey]);
}
