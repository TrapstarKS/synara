// FILE: peerThreadActions.ts
// Purpose: What the sidebar's thread actions do to a thread that lives on a paired computer:
//          every change is an orchestration command sent to that computer through the relay,
//          so the thread changes for everyone looking at it. Reads (seen, unread) also update
//          this window's copy of the peer's thread so the row reacts at once.
// Layer: Peer thread actions (renderer, no React)

import { ORCHESTRATION_WS_METHODS, type EnvironmentId, type ThreadId } from "@synara/contracts";

import { showConfirmDialogFallback } from "../../confirmDialogFallback";
import { readNativeApi } from "../../nativeApi";
import { markThreadUnread, resolvePeerEnvironmentId, useStore } from "../../store";
import { selectEnvironmentState, updateEnvironmentState, type AppState } from "../../storeState";
import { getThreadFromState } from "../../threadDerivation";
import { newCommandId } from "../utils";
import {
  getSharedPeerEnvironmentApi,
  readEnvironmentDispatchCommand,
  type EnvironmentDispatchCommand,
} from "./environmentApi";

/** A thread on a paired computer: that computer and the thread's id there. */
export interface PeerThreadTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

type ThreadMetaFields = {
  readonly title?: string;
  readonly isPinned?: boolean;
  readonly isSettled?: boolean;
  readonly isAutoArchiveDisabled?: boolean;
  readonly snoozedUntil?: string | null;
};

function peerDispatch(environmentId: EnvironmentId): EnvironmentDispatchCommand {
  const dispatch = readEnvironmentDispatchCommand(getSharedPeerEnvironmentApi(environmentId));
  if (!dispatch) throw new Error("This computer is not reachable.");
  return dispatch;
}

/** `thread.meta.update` on the owning computer; the server strips what a peer may not set. */
export function updatePeerThreadMeta(target: PeerThreadTarget, fields: ThreadMetaFields) {
  return peerDispatch(target.environmentId)({
    type: "thread.meta.update",
    commandId: newCommandId(),
    threadId: target.threadId,
    ...fields,
  });
}

export function archivePeerThread(target: PeerThreadTarget) {
  return peerDispatch(target.environmentId)({
    type: "thread.archive",
    commandId: newCommandId(),
    threadId: target.threadId,
  });
}

export function unarchivePeerThread(target: PeerThreadTarget) {
  return peerDispatch(target.environmentId)({
    type: "thread.unarchive",
    commandId: newCommandId(),
    threadId: target.threadId,
  });
}

export function deletePeerThread(target: PeerThreadTarget) {
  return peerDispatch(target.environmentId)({
    type: "thread.delete",
    commandId: newCommandId(),
    threadId: target.threadId,
  });
}

/**
 * The read time sent to a paired computer. Its turn times come from that computer's clock, so a
 * read stamped by a clock running behind it would land before the completion it is reading and
 * leave the chat unread there. A read never predates the completion it acknowledges.
 */
export function peerSeenAt(seenAt: string, completedAt: string | null | undefined): string {
  const seenAtMs = Date.parse(seenAt);
  const completedAtMs = completedAt ? Date.parse(completedAt) : NaN;
  if (!Number.isFinite(completedAtMs)) return seenAt;
  if (Number.isFinite(seenAtMs) && seenAtMs >= completedAtMs) return seenAt;
  return new Date(completedAtMs).toISOString();
}

/**
 * Marks a peer thread read here and on the computer that owns it, so its own sidebar and the
 * badge there clear too. `dismissedStatusKey` names a notification cleared with the read. The local copy moves first; the peer call is best effort, since the
 * peer's shell stream restores the true value if it never arrives.
 */
export function markPeerThreadSeen(
  target: PeerThreadTarget,
  seenAt?: string,
  options?: { readonly dismissedStatusKey?: string | undefined },
): void {
  const completedAt = getThreadFromState(
    selectEnvironmentState(useStore.getState(), target.environmentId) as AppState,
    target.threadId,
  )?.latestTurn?.completedAt;
  const at = peerSeenAt(seenAt ?? new Date().toISOString(), completedAt);
  useStore
    .getState()
    .markEnvironmentThreadVisited(
      { environmentId: target.environmentId, threadId: target.threadId },
      at,
    );
  void getSharedPeerEnvironmentApi(target.environmentId)
    .request(ORCHESTRATION_WS_METHODS.markThreadSeen, {
      threadId: target.threadId,
      seenAt: at,
      // A cleared notification (an error or attention badge) is cleared on that computer too.
      ...(options?.dismissedStatusKey ? { dismissedStatusKey: options.dismissedStatusKey } : {}),
    })
    .catch(() => undefined);
}

/**
 * Marks a peer thread unread, in this window only, as for local threads: the peer has no
 * "unread" command, so the thread reads as unseen here until it is opened again.
 */
export function markPeerThreadUnread(target: PeerThreadTarget): void {
  const peerEnvironmentId = resolvePeerEnvironmentId(target.environmentId);
  useStore.setState((state) =>
    updateEnvironmentState(
      state,
      peerEnvironmentId,
      (environmentState) =>
        markThreadUnread(environmentState as AppState, target.threadId) as typeof environmentState,
    ),
  );
}

/** Asks before an irreversible action, with the same dialog the local actions use. */
export async function confirmPeerAction(message: string): Promise<boolean> {
  const api = readNativeApi();
  return api ? api.dialogs.confirm(message) : showConfirmDialogFallback(message);
}
