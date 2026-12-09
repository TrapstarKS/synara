// FILE: threadDetailPrewarm.test.ts
// Purpose: Verifies short-lived prewarming for fast thread-detail navigation.
// Layer: Web subscription utility test

import { EnvironmentId, ThreadId } from "@synara/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createThreadDetailPrewarmController, type PeerThreadRef } from "./threadDetailPrewarm";
import {
  resetThreadDetailResumeCursorsForTests,
  setThreadDetailResumeCursor,
} from "./threadDetailResumeCursors";

function threadId(value: string): ThreadId {
  return ThreadId.makeUnsafe(value);
}

function makeRetainSpy() {
  const retainedThreadIds: ThreadId[] = [];
  const releasedThreadIds: ThreadId[] = [];
  const retainThreadDetailSubscription = vi.fn((threadId: ThreadId) => {
    retainedThreadIds.push(threadId);
    return () => {
      releasedThreadIds.push(threadId);
    };
  });

  return {
    retainThreadDetailSubscription,
    retainedThreadIds,
    releasedThreadIds,
  };
}

describe("thread detail prewarm", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetThreadDetailResumeCursorsForTests();
  });

  it("retains a target thread immediately and releases it after the prewarm window", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const thread = threadId("thread-1");
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      canPrewarmThreadDetail: () => true,
      releaseMs: 1000,
    });

    controller.prewarmThreadDetail(thread);

    expect(retain.retainedThreadIds).toEqual([thread]);
    expect(retain.releasedThreadIds).toEqual([]);

    vi.advanceTimersByTime(999);
    expect(retain.releasedThreadIds).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(retain.releasedThreadIds).toEqual([thread]);
  });

  it("refreshes an existing retain without incrementing the retention count", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const thread = threadId("thread-2");
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      canPrewarmThreadDetail: () => true,
      releaseMs: 1000,
    });

    controller.prewarmThreadDetail(thread);
    vi.advanceTimersByTime(500);
    controller.prewarmThreadDetail(thread);

    expect(retain.retainedThreadIds).toEqual([thread]);

    vi.advanceTimersByTime(999);
    expect(retain.releasedThreadIds).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(retain.releasedThreadIds).toEqual([thread]);
  });

  it("bounds the warm set and releases entries that leave the prewarm list", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const threadOne = threadId("thread-1");
    const threadTwo = threadId("thread-2");
    const threadThree = threadId("thread-3");
    const threadFour = threadId("thread-4");
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      canPrewarmThreadDetail: () => true,
      releaseMs: 1000,
      maxRetainedThreads: 2,
    });

    controller.prewarmThreadDetails([threadOne, threadTwo, threadOne, threadThree]);

    expect(retain.retainedThreadIds).toEqual([threadOne, threadTwo]);
    expect(retain.releasedThreadIds).toEqual([]);

    controller.prewarmThreadDetails([threadTwo, threadFour]);

    expect(retain.retainedThreadIds).toEqual([threadOne, threadTwo, threadFour]);
    expect(retain.releasedThreadIds).toEqual([threadOne]);

    controller.dispose();

    expect(retain.releasedThreadIds).toEqual([threadOne, threadTwo, threadFour]);
  });

  it("does not open a speculative subscription for a thread without cached detail", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const cachedThread = threadId("thread-cached");
    const coldThread = threadId("thread-cold");
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      canPrewarmThreadDetail: (candidate) => candidate === cachedThread,
      releaseMs: 1000,
    });

    controller.prewarmThreadDetails([coldThread, cachedThread]);

    // Cold threads would pay a full-history snapshot stream, so only the
    // cursor-resumable thread is retained.
    expect(retain.retainedThreadIds).toEqual([cachedThread]);

    controller.prewarmThreadDetail(coldThread);
    expect(retain.retainedThreadIds).toEqual([cachedThread]);

    controller.dispose();
    expect(retain.releasedThreadIds).toEqual([cachedThread]);
  });

  it("defaults the prewarm gate to the thread-detail resume cursor", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const cachedThread = threadId("thread-with-cursor");
    const coldThread = threadId("thread-without-cursor");
    setThreadDetailResumeCursor(cachedThread, 7);
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      releaseMs: 1000,
    });

    controller.prewarmThreadDetails([coldThread, cachedThread]);

    expect(retain.retainedThreadIds).toEqual([cachedThread]);
    controller.dispose();
  });

  it("filters ineligible threads before applying the prewarm limit", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const coldThreadIds = Array.from({ length: 6 }, (_, index) => threadId(`cold-${index}`));
    const cachedThread = threadId("cached-after-cold");
    setThreadDetailResumeCursor(cachedThread, 10);
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      releaseMs: 1000,
    });

    // More cold threads than the limit precede the one cached thread. The
    // limit must apply after eligibility filtering, or the cold prefix would
    // consume every slot and the cached thread would never prewarm.
    controller.prewarmThreadDetails([...coldThreadIds, cachedThread]);

    expect(retain.retainedThreadIds).toEqual([cachedThread]);
    controller.dispose();
  });
  it("subscribes a cold thread on activation but keeps a single cold retain", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const first = threadId("cold-1");
    const second = threadId("cold-2");
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      canPrewarmThreadDetail: () => false,
      releaseMs: 1000,
    });

    // Hover intent still skips cold threads.
    controller.prewarmThreadDetail(first);
    expect(retain.retainedThreadIds).toEqual([]);

    controller.prewarmThreadDetailForActivation(first);
    expect(retain.retainedThreadIds).toEqual([first]);

    // A second press replaces the first cold retain instead of adding a stream.
    controller.prewarmThreadDetailForActivation(second);
    expect(retain.retainedThreadIds).toEqual([first, second]);
    expect(retain.releasedThreadIds).toEqual([first]);

    // A press that never navigates (a drag) is released by the prewarm window.
    vi.advanceTimersByTime(1000);
    expect(retain.releasedThreadIds).toEqual([first, second]);
  });

  it("treats activation of a cached thread like intent and leaves other cold retains", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const cold = threadId("cold-3");
    const cached = threadId("cached-1");
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      canPrewarmThreadDetail: (id) => id === cached,
      releaseMs: 1000,
    });

    controller.prewarmThreadDetailForActivation(cold);
    controller.prewarmThreadDetailForActivation(cached);
    controller.prewarmThreadDetailForActivation(cached);

    expect(retain.retainedThreadIds).toEqual([cold, cached]);
    expect(retain.releasedThreadIds).toEqual([]);

    controller.dispose();
    expect(retain.releasedThreadIds.toSorted()).toEqual([cached, cold].toSorted());
  });
});

describe("thread detail prewarm per environment", () => {
  const LOCAL = EnvironmentId.makeUnsafe("env-local");
  const PEER = EnvironmentId.makeUnsafe("env-peer");
  const resolvePeerEnvironmentId = (environmentId: EnvironmentId | null | undefined) =>
    !environmentId || environmentId === LOCAL ? null : environmentId;

  afterEach(() => {
    vi.useRealTimers();
  });

  it("never prewarms a peer thread through the local subscription", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const shared = threadId("thread-shared");
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      canPrewarmThreadDetail: () => true,
      resolvePeerEnvironmentId,
      releaseMs: 1000,
    });

    controller.prewarmThreadDetail({ environmentId: PEER, threadId: shared });
    controller.prewarmThreadDetailForActivation({ environmentId: PEER, threadId: shared });
    controller.prewarmThreadDetails([{ environmentId: PEER, threadId: shared }]);

    expect(retain.retainedThreadIds).toEqual([]);
    controller.dispose();
  });

  it("keeps retains for the same thread id on two computers apart", () => {
    vi.useFakeTimers();
    const retain = makeRetainSpy();
    const peerRetained: PeerThreadRef[] = [];
    const peerReleased: PeerThreadRef[] = [];
    const shared = threadId("thread-shared");
    const controller = createThreadDetailPrewarmController({
      retainThreadDetailSubscription: retain.retainThreadDetailSubscription,
      canPrewarmThreadDetail: () => true,
      retainPeerThreadDetailSubscription: (ref) => {
        peerRetained.push(ref);
        return () => peerReleased.push(ref);
      },
      canPrewarmPeerThreadDetail: () => true,
      resolvePeerEnvironmentId,
      releaseMs: 1000,
    });

    controller.prewarmThreadDetail(shared);
    controller.prewarmThreadDetail({ environmentId: LOCAL, threadId: shared });
    controller.prewarmThreadDetail({ environmentId: PEER, threadId: shared });

    // The local ref and the bare id are the same thread; the peer is a different one.
    expect(retain.retainedThreadIds).toEqual([shared]);
    expect(peerRetained).toEqual([{ environmentId: PEER, threadId: shared }]);

    // Keeping only the local thread releases the peer retain and not the local one.
    controller.prewarmThreadDetails([shared]);
    expect(peerReleased).toEqual([{ environmentId: PEER, threadId: shared }]);
    expect(retain.releasedThreadIds).toEqual([]);

    controller.dispose();
    expect(retain.releasedThreadIds).toEqual([shared]);
  });
});
