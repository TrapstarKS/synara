// Whether a paired computer's thread shows as paused (#431, D20). Pure and
// derived on every read: nothing is persisted and nothing is sent. A thread is
// paused while its peer is `offline` (the bridge heartbeat deadline passed) and
// the last state this window saw for the thread was a working one. When the
// peer answers again the peer subscription rebuilds the thread from the peer's
// cursor (DEV-44) and the real state replaces the pause; no turn is resent or
// resumed from here.
import type { ThreadId } from "@synara/contracts";
import type { EnvironmentState } from "../../storeState";
import type { ThreadSession } from "../../types";
import type { PeerConnectionState } from "./peerConnectionState";

/** True when the session was doing work the last time this window heard from the peer. */
export function isPeerSessionWorking(session: ThreadSession | null | undefined): boolean {
  if (!session) return false;
  if (session.status === "running" || session.status === "connecting") return true;
  return session.orchestrationStatus === "running" || session.orchestrationStatus === "starting";
}

/** The last session this window has for `threadId` in a peer's partition. */
export function selectPeerThreadSession(
  environmentState: EnvironmentState,
  threadId: ThreadId,
): ThreadSession | null {
  return (
    environmentState.threadSessionById?.[threadId] ??
    environmentState.sidebarThreadSummaryById[threadId]?.session ??
    null
  );
}

export function isPeerThreadPaused(
  peerState: PeerConnectionState | undefined,
  session: ThreadSession | null | undefined,
): boolean {
  return peerState === "offline" && isPeerSessionWorking(session);
}

/** Ids of the peer's threads that show as paused, in the partition's thread order. */
export function selectPausedPeerThreadIds(
  environmentState: EnvironmentState,
  peerState: PeerConnectionState | undefined,
): ThreadId[] {
  if (peerState !== "offline") return [];
  const ids = new Set<ThreadId>([
    ...(environmentState.threadIds ?? []),
    ...(Object.keys(environmentState.sidebarThreadSummaryById) as ThreadId[]),
  ]);
  return [...ids].filter((threadId) =>
    isPeerSessionWorking(selectPeerThreadSession(environmentState, threadId)),
  );
}
