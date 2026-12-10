// FILE: chatEnvironmentScope.ts
// Purpose: Lets chat side surfaces (Environment panel sections, subagent and background-task
//          lists, the image gallery) read the environment of the chat they sit in. A thread
//          opened from a paired computer ("peer") lives in that peer's store partition and is
//          streamed through the peer subscription manager, while a local thread stays on this
//          window's store and its own detail subscriptions.
// Layer: Chat hooks
// Exports: useChatPeerEnvironmentId, useChatScopedStore, retainChatThreadDetail

import type { EnvironmentId, ThreadId } from "@synara/contracts";
import { useMemo } from "react";

import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import { getPeerSubscriptionManager } from "~/lib/peers/PeerEnvironmentSubscriptions";
import { useStore } from "../../store";
import type { AppState } from "../../storeState";
import { retainThreadDetailSubscription } from "../../threadDetailSubscriptionRetention";
import { resolveChatPeerEnvironmentId, scopeChatStoreSelector } from "../ChatView.logic";

/** The peer partition the surrounding chat reads, or null for this window's own environment. */
export function useChatPeerEnvironmentId(): EnvironmentId | null {
  return resolveChatPeerEnvironmentId(useEnvironmentApi());
}

/**
 * `useStore` over the chat's own environment. Pass a memoized selector, like `useStore`; the
 * scoped wrapper is rebuilt only when the environment changes, and a local chat gets the
 * selector itself back so its memoization is untouched.
 */
export function useChatScopedStore<T>(selector: (state: AppState) => T): T {
  const peerEnvironmentId = useChatPeerEnvironmentId();
  const scoped = useMemo(
    () => scopeChatStoreSelector(selector, peerEnvironmentId),
    [peerEnvironmentId, selector],
  );
  return useStore(scoped);
}

/**
 * Keeps a thread's detail stream open for the chat's environment: the peer stream for a peer
 * thread, this window's retained subscription otherwise. Returns the release.
 */
export function retainChatThreadDetail(
  peerEnvironmentId: EnvironmentId | null,
  threadId: ThreadId,
): () => void {
  return peerEnvironmentId
    ? getPeerSubscriptionManager().openThread(peerEnvironmentId, threadId)
    : retainThreadDetailSubscription(threadId);
}
