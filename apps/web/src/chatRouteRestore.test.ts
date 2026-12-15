import { beforeEach, describe, expect, it } from "vitest";

import {
  isRouteEnvironmentUnavailable,
  markRouteEnvironmentUnavailable,
  resetUnavailableRouteEnvironments,
  resolveComputerThreadRouteTarget,
  resolveStartupThreadPresence,
  resolveRemoteThreadRestore,
  resolveRestorableThreadRoute,
  resolveThreadRouteRecoveryState,
  shouldHoldMissingThreadRouteFallback,
  shouldHoldRememberedRouteFallback,
  shouldStartMissingThreadRouteRecovery,
  shouldStartRememberedRouteRecovery,
} from "./chatRouteRestore";

describe("resolveRestorableThreadRoute", () => {
  it("returns the last thread route when the thread still exists", () => {
    expect(
      resolveRestorableThreadRoute({
        lastThreadRoute: {
          threadId: "thread-123",
          splitViewId: "split-456",
        },
        availableThreadIds: new Set(["thread-123", "thread-789"]),
      }),
    ).toEqual({
      threadId: "thread-123",
      splitViewId: "split-456",
    });
  });

  it("returns null when the remembered thread no longer exists", () => {
    expect(
      resolveRestorableThreadRoute({
        lastThreadRoute: {
          threadId: "thread-123",
        },
        availableThreadIds: new Set(["thread-789"]),
      }),
    ).toBeNull();
  });

  it("drops a stale split id while preserving the remembered thread", () => {
    expect(
      resolveRestorableThreadRoute({
        lastThreadRoute: {
          threadId: "thread-123",
          splitViewId: "split-missing",
        },
        availableThreadIds: new Set(["thread-123"]),
        availableSplitViewIds: new Set(["split-live"]),
      }),
    ).toEqual({
      threadId: "thread-123",
    });
  });

  it("recovers a remembered route before falling back when startup has no threads yet", () => {
    expect(
      shouldStartRememberedRouteRecovery({
        lastThreadRoute: { threadId: "thread-123" },
        availableThreadCount: 0,
        recoveryState: "idle",
      }),
    ).toBe(true);
    expect(
      shouldHoldRememberedRouteFallback({
        lastThreadRoute: { threadId: "thread-123" },
        availableThreadCount: 0,
        recoveryState: "pending",
      }),
    ).toBe(true);
  });

  it("allows remembered route fallback after recovery is exhausted", () => {
    expect(
      shouldStartRememberedRouteRecovery({
        lastThreadRoute: { threadId: "thread-123" },
        availableThreadCount: 0,
        recoveryState: "done",
      }),
    ).toBe(false);
    expect(
      shouldHoldRememberedRouteFallback({
        lastThreadRoute: { threadId: "thread-123" },
        availableThreadCount: 0,
        recoveryState: "done",
      }),
    ).toBe(false);
  });

  it("recovers a missing thread route only while no server threads are known", () => {
    expect(
      shouldStartMissingThreadRouteRecovery({
        hasKnownServerThreads: false,
        recoveryState: "idle",
        routeThreadExists: false,
      }),
    ).toBe(true);
    expect(
      shouldHoldMissingThreadRouteFallback({
        hasKnownServerThreads: false,
        recoveryState: "pending",
        routeThreadExists: false,
      }),
    ).toBe(true);
    expect(
      shouldStartMissingThreadRouteRecovery({
        hasKnownServerThreads: true,
        recoveryState: "idle",
        routeThreadExists: false,
      }),
    ).toBe(false);
  });

  it("reads recovery recorded for another thread route as idle", () => {
    const previousThreadDone = { threadId: "thread-a", state: "done" } as const;
    expect(resolveThreadRouteRecoveryState(previousThreadDone, "thread-a")).toBe("done");
    expect(resolveThreadRouteRecoveryState(null, "thread-b")).toBe("idle");

    // The next route sees "idle" in the same commit, so a missing thread still recovers
    // instead of falling straight back to the home route.
    const recoveryState = resolveThreadRouteRecoveryState(previousThreadDone, "thread-b");
    expect(recoveryState).toBe("idle");
    const missingRoute = { hasKnownServerThreads: false, recoveryState, routeThreadExists: false };
    expect(shouldStartMissingThreadRouteRecovery(missingRoute)).toBe(true);
    expect(shouldHoldMissingThreadRouteFallback(missingRoute)).toBe(true);
  });
});

describe("remote (environment, thread) routes", () => {
  const LOCAL = "env-local";
  const PEER = "env-peer";
  const NO_PEERS: ReadonlySet<string> = new Set();

  beforeEach(() => {
    resetUnavailableRouteEnvironments();
  });

  it("never validates a peer route against local thread ids", () => {
    expect(
      resolveRestorableThreadRoute({
        lastThreadRoute: { threadId: "thread-123", environmentId: PEER },
        availableThreadIds: new Set(["thread-123"]),
      }),
    ).toBeNull();
  });

  it("reopens the remembered peer thread, so a reload returns to it", () => {
    expect(
      resolveRemoteThreadRestore({
        lastThreadRoute: { threadId: "thread-123", environmentId: PEER },
        localEnvironmentId: LOCAL,
        peerEnvironmentIds: new Set([PEER]),
      }),
    ).toEqual({ kind: "remote", route: { threadId: "thread-123", environmentId: PEER } });
  });

  it("reopens a peer the registry has not listed yet; the route waits for it", () => {
    expect(
      resolveRemoteThreadRestore({
        lastThreadRoute: { threadId: "thread-123", environmentId: PEER, splitViewId: "split-1" },
        localEnvironmentId: LOCAL,
        peerEnvironmentIds: NO_PEERS,
      }),
    ).toEqual({ kind: "remote", route: { threadId: "thread-123", environmentId: PEER } });
  });

  it("keeps local routes and drops a local environment id", () => {
    expect(
      resolveRemoteThreadRestore({
        lastThreadRoute: { threadId: "thread-123", splitViewId: "split-1" },
        localEnvironmentId: LOCAL,
        peerEnvironmentIds: NO_PEERS,
      }),
    ).toEqual({
      kind: "local",
      lastThreadRoute: { threadId: "thread-123", splitViewId: "split-1" },
    });
    expect(
      resolveRemoteThreadRestore({
        lastThreadRoute: { threadId: "thread-123", environmentId: LOCAL },
        localEnvironmentId: LOCAL,
        peerEnvironmentIds: NO_PEERS,
      }),
    ).toEqual({ kind: "local", lastThreadRoute: { threadId: "thread-123" } });
    expect(
      resolveRemoteThreadRestore({
        lastThreadRoute: null,
        localEnvironmentId: LOCAL,
        peerEnvironmentIds: NO_PEERS,
      }),
    ).toEqual({ kind: "local", lastThreadRoute: null });
  });

  it("falls back to local without a route once the peer was found absent", () => {
    markRouteEnvironmentUnavailable(PEER);
    expect(isRouteEnvironmentUnavailable(PEER)).toBe(true);
    expect(
      resolveRemoteThreadRestore({
        lastThreadRoute: { threadId: "thread-123", environmentId: PEER },
        localEnvironmentId: LOCAL,
        peerEnvironmentIds: NO_PEERS,
      }),
    ).toEqual({ kind: "local", lastThreadRoute: null });
    // The peer coming back wins over the earlier fallback.
    expect(
      resolveRemoteThreadRestore({
        lastThreadRoute: { threadId: "thread-123", environmentId: PEER },
        localEnvironmentId: LOCAL,
        peerEnvironmentIds: new Set([PEER]),
      }).kind,
    ).toBe("remote");
  });

  it("resets the fallen-back environments", () => {
    markRouteEnvironmentUnavailable(PEER);
    resetUnavailableRouteEnvironments();
    expect(isRouteEnvironmentUnavailable(PEER)).toBe(false);
  });

  it("resolves the computer route target", () => {
    const base = { localEnvironmentId: LOCAL, peerEnvironmentIds: new Set([PEER]) };
    expect(
      resolveComputerThreadRouteTarget({
        ...base,
        environmentId: LOCAL,
        fallbackDelayElapsed: false,
      }),
    ).toBe("local-thread");
    expect(
      resolveComputerThreadRouteTarget({
        ...base,
        environmentId: PEER,
        fallbackDelayElapsed: true,
      }),
    ).toBe("peer");
    expect(
      resolveComputerThreadRouteTarget({
        ...base,
        environmentId: "env-gone",
        fallbackDelayElapsed: false,
      }),
    ).toBe("pending");
    expect(
      resolveComputerThreadRouteTarget({
        ...base,
        environmentId: "env-gone",
        fallbackDelayElapsed: true,
      }),
    ).toBe("fallback-local");
  });

  it("opens an unlisted computer with a cached shell as a peer only after the grace delay", () => {
    const base = {
      localEnvironmentId: LOCAL,
      peerEnvironmentIds: new Set<string>(),
      environmentId: "env-offline",
      hasCachedPeerState: true,
    };
    // Before peers.list had its chance, an online peer must not flash as offline.
    expect(resolveComputerThreadRouteTarget({ ...base, fallbackDelayElapsed: false })).toBe(
      "pending",
    );
    expect(resolveComputerThreadRouteTarget({ ...base, fallbackDelayElapsed: true })).toBe("peer");
  });
});

describe("startup thread presence", () => {
  const base = {
    route: { threadId: "shared" },
    localEnvironmentId: "local",
    threadsHydrated: true,
    threadIds: ["other"],
    hasDraft: false,
    verifiedEmpty: false,
  };
  it("waits for hydration and proof of an empty shell", () => {
    expect(resolveStartupThreadPresence({ ...base, threadsHydrated: false })).toBe("pending");
    expect(resolveStartupThreadPresence({ ...base, threadIds: [] })).toBe("pending");
    expect(resolveStartupThreadPresence({ ...base, threadIds: [], verifiedEmpty: true })).toBe(
      "missing",
    );
    expect(resolveStartupThreadPresence(base)).toBe("missing");
  });
  it("keeps local drafts and existing threads even when their detail has not arrived", () => {
    expect(resolveStartupThreadPresence({ ...base, threadIds: [], hasDraft: true })).toBe(
      "present",
    );
    expect(resolveStartupThreadPresence({ ...base, threadIds: ["shared"] })).toBe("present");
  });
  it("never judges a peer with local data", () => {
    expect(
      resolveStartupThreadPresence({ ...base, route: { ...base.route, environmentId: "peer" } }),
    ).toBe("unrelated");
    expect(
      resolveStartupThreadPresence({ ...base, route: { ...base.route, environmentId: "local" } }),
    ).toBe("missing");
  });
});
