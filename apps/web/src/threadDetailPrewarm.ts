// FILE: threadDetailPrewarm.ts
// Purpose: Short-lived thread-detail subscription prewarm controller for navigation intent.
// Layer: Web subscription utility
// Exports: Pure controller factory plus a React hook backed by thread-detail retention.

import type { EnvironmentId, ThreadId } from "@synara/contracts";
import { useEffect, useRef } from "react";
import { resolvePeerEnvironmentId } from "./store";
import { threadRefStorageKey, type ThreadRef } from "./storeState";
import { hasThreadDetailResumeCursor } from "./threadDetailResumeCursors";
import { retainThreadDetailSubscription } from "./threadDetailSubscriptionRetention";

export const THREAD_DETAIL_PREWARM_RELEASE_MS = 10_000;
export const THREAD_DETAIL_PREWARM_LIMIT = 5;

type TimeoutHandle = ReturnType<typeof setTimeout>;
type RetainThreadDetailSubscription = typeof retainThreadDetailSubscription;
type RetainThreadDetailOptions = Parameters<RetainThreadDetailSubscription>[1];
/** A thread on a peer computer: `environmentId` is always the peer's. */
export interface PeerThreadRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}
/** A bare thread id addresses the local environment, as before. */
export type ThreadDetailPrewarmTarget = ThreadId | ThreadRef;

interface ThreadDetailPrewarmClock {
  setTimeout(callback: () => void, delayMs: number): TimeoutHandle;
  clearTimeout(timeoutId: TimeoutHandle): void;
}

interface RetainedThreadPrewarmEntry {
  release: () => void;
  timeoutId: TimeoutHandle;
}

/** A prewarm target resolved to its environment and its per-environment key. */
interface ResolvedPrewarmTarget {
  key: ThreadId;
  threadId: ThreadId;
  peerEnvironmentId: EnvironmentId | null;
}

export interface ThreadDetailPrewarmController {
  prewarmThreadDetail(target: ThreadDetailPrewarmTarget): void;
  /**
   * A press that is about to open `threadId` (primary pointerdown on its row). Unlike
   * hover intent, navigation is all but certain, so a thread without cached detail is
   * subscribed now instead of after the route renders. At most one such cold retain is
   * held; it is released by the usual timeout if the press never navigates (a drag).
   */
  prewarmThreadDetailForActivation(target: ThreadDetailPrewarmTarget): void;
  prewarmThreadDetails(targets: readonly ThreadDetailPrewarmTarget[]): void;
  dispose(): void;
}

export interface ThreadDetailPrewarmControllerOptions {
  retainThreadDetailSubscription?: RetainThreadDetailSubscription | undefined;
  canPrewarmThreadDetail?: ((threadId: ThreadId) => boolean) | undefined;
  /**
   * Peer threads use their own subscription path (the peer relay). Without these
   * options a peer thread is never prewarmed, and local retains are never used for it.
   */
  retainPeerThreadDetailSubscription?: ((ref: PeerThreadRef) => () => void) | undefined;
  canPrewarmPeerThreadDetail?: ((ref: PeerThreadRef) => boolean) | undefined;
  /** Maps an environment id to its peer id, or `null` for the local environment. */
  resolvePeerEnvironmentId?:
    | ((environmentId: EnvironmentId | null | undefined) => EnvironmentId | null)
    | undefined;
  releaseMs?: number | undefined;
  maxRetainedThreads?: number | undefined;
  clock?: ThreadDetailPrewarmClock | undefined;
}

const DEFAULT_CLOCK: ThreadDetailPrewarmClock = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timeoutId) => clearTimeout(timeoutId),
};

function uniqueEligibleTargets(
  targets: readonly ResolvedPrewarmTarget[],
  limit: number,
  isEligible: (target: ResolvedPrewarmTarget) => boolean,
): ResolvedPrewarmTarget[] {
  const nextTargets: ResolvedPrewarmTarget[] = [];
  const seenKeys = new Set<ThreadId>();

  for (const target of targets) {
    if (seenKeys.has(target.key)) {
      continue;
    }
    seenKeys.add(target.key);
    // Eligibility filters before the limit: ineligible (cold) threads must not
    // consume prewarm slots that a cached thread later in the list could use.
    if (!isEligible(target)) {
      continue;
    }
    nextTargets.push(target);
    if (nextTargets.length >= limit) {
      break;
    }
  }

  return nextTargets;
}

export function createThreadDetailPrewarmController(
  options: ThreadDetailPrewarmControllerOptions = {},
): ThreadDetailPrewarmController {
  const retainThreadDetail =
    options.retainThreadDetailSubscription ?? retainThreadDetailSubscription;
  // A speculative prewarm subscription is only cheap when it resumes from a
  // cursor: without cached detail it would open a full-history snapshot stream
  // and compete with real navigation for the per-client thread-stream budget.
  const canPrewarmThreadDetail = options.canPrewarmThreadDetail ?? hasThreadDetailResumeCursor;
  const releaseMs = options.releaseMs ?? THREAD_DETAIL_PREWARM_RELEASE_MS;
  const maxRetainedThreads = options.maxRetainedThreads ?? THREAD_DETAIL_PREWARM_LIMIT;
  const clock = options.clock ?? DEFAULT_CLOCK;
  const resolvePeer = options.resolvePeerEnvironmentId ?? resolvePeerEnvironmentId;
  const retainPeerThreadDetail = options.retainPeerThreadDetailSubscription;
  const canPrewarmPeerThreadDetail = options.canPrewarmPeerThreadDetail ?? (() => false);
  // Keyed by `threadRefStorageKey`: local threads by their bare id, peer threads by an
  // environment-prefixed key, so equal ids on two computers never share a retain.
  const retainedThreadById = new Map<ThreadId, RetainedThreadPrewarmEntry>();
  let coldActivationThreadId: ThreadId | null = null;

  const resolveTarget = (target: ThreadDetailPrewarmTarget): ResolvedPrewarmTarget => {
    if (typeof target === "string") {
      return { key: target, threadId: target, peerEnvironmentId: null };
    }
    const peerEnvironmentId = resolvePeer(target.environmentId);
    return {
      key: threadRefStorageKey(peerEnvironmentId, target.threadId),
      threadId: target.threadId,
      peerEnvironmentId,
    };
  };

  const canPrewarm = (target: ResolvedPrewarmTarget): boolean =>
    target.peerEnvironmentId === null
      ? canPrewarmThreadDetail(target.threadId)
      : retainPeerThreadDetail !== undefined &&
        canPrewarmPeerThreadDetail({
          environmentId: target.peerEnvironmentId,
          threadId: target.threadId,
        });

  // Peer activation needs a peer retain; without one there is nothing to subscribe.
  const canRetain = (target: ResolvedPrewarmTarget): boolean =>
    target.peerEnvironmentId === null || retainPeerThreadDetail !== undefined;

  const retainTarget = (
    target: ResolvedPrewarmTarget,
    options?: RetainThreadDetailOptions,
  ): (() => void) => {
    if (target.peerEnvironmentId === null) return retainThreadDetail(target.threadId, options);
    // `canRetain`/`canPrewarm` keep peer targets out when no peer retain exists.
    if (!retainPeerThreadDetail) return () => {};
    return retainPeerThreadDetail({
      environmentId: target.peerEnvironmentId,
      threadId: target.threadId,
    });
  };

  const releaseThread = (threadId: ThreadId) => {
    const entry = retainedThreadById.get(threadId);
    if (!entry) {
      return;
    }
    clock.clearTimeout(entry.timeoutId);
    entry.release();
    retainedThreadById.delete(threadId);
    if (coldActivationThreadId === threadId) coldActivationThreadId = null;
  };

  const prewarmResolvedTarget = (target: ResolvedPrewarmTarget) => {
    const existing = retainedThreadById.get(target.key);
    if (!existing && !canPrewarm(target)) {
      return;
    }
    retainThread(target, existing);
  };

  const prewarmThreadDetail = (target: ThreadDetailPrewarmTarget) => {
    prewarmResolvedTarget(resolveTarget(target));
  };

  const prewarmThreadDetailForActivation = (rawTarget: ThreadDetailPrewarmTarget) => {
    const target = resolveTarget(rawTarget);
    const existing = retainedThreadById.get(target.key);
    if (existing || canPrewarm(target)) {
      retainThread(target, existing);
      return;
    }
    if (!canRetain(target)) return;
    // Cold: one speculative full-snapshot subscription at a time, so a burst of
    // presses (or presses that turn into drags) cannot fan out snapshot streams.
    if (coldActivationThreadId !== null) releaseThread(coldActivationThreadId);
    retainThread(target, undefined, { speculative: true });
    coldActivationThreadId = target.key;
  };

  const retainThread = (
    target: ResolvedPrewarmTarget,
    existing: RetainedThreadPrewarmEntry | undefined,
    options?: RetainThreadDetailOptions,
  ) => {
    const threadId = target.key;
    if (existing) {
      clock.clearTimeout(existing.timeoutId);
    }

    const release = existing?.release ?? retainTarget(target, options);
    const timeoutId = clock.setTimeout(() => {
      const current = retainedThreadById.get(threadId);
      if (!current || current.release !== release) {
        return;
      }
      current.release();
      retainedThreadById.delete(threadId);
      if (coldActivationThreadId === threadId) coldActivationThreadId = null;
    }, releaseMs);

    retainedThreadById.set(threadId, { release, timeoutId });
  };

  return {
    prewarmThreadDetail,
    prewarmThreadDetailForActivation,
    prewarmThreadDetails(targets) {
      const nextTargets = uniqueEligibleTargets(
        targets.map(resolveTarget),
        maxRetainedThreads,
        // Already-retained threads stay eligible: their prewarm retain is live
        // even if the cursor moved underneath, matching prewarmThreadDetail.
        (target) => retainedThreadById.has(target.key) || canPrewarm(target),
      );
      const nextThreadIdSet = new Set(nextTargets.map((target) => target.key));

      for (const target of nextTargets) {
        prewarmResolvedTarget(target);
      }
      for (const threadId of retainedThreadById.keys()) {
        if (!nextThreadIdSet.has(threadId)) {
          releaseThread(threadId);
        }
      }
    },
    dispose() {
      for (const threadId of retainedThreadById.keys()) {
        releaseThread(threadId);
      }
    },
  };
}

export function useThreadDetailPrewarm(): Omit<ThreadDetailPrewarmController, "dispose"> {
  const controllerRef = useRef<ThreadDetailPrewarmController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createThreadDetailPrewarmController();
  }

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
    },
    [],
  );

  const prewarmThreadDetail = (target: ThreadDetailPrewarmTarget) => {
    controllerRef.current?.prewarmThreadDetail(target);
  };

  const prewarmThreadDetailForActivation = (target: ThreadDetailPrewarmTarget) => {
    controllerRef.current?.prewarmThreadDetailForActivation(target);
  };

  const prewarmThreadDetails = (targets: readonly ThreadDetailPrewarmTarget[]) => {
    controllerRef.current?.prewarmThreadDetails(targets);
  };

  return {
    prewarmThreadDetail,
    prewarmThreadDetailForActivation,
    prewarmThreadDetails,
  };
}
