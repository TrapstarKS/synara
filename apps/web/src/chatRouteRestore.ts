// FILE: chatRouteRestore.ts
// Purpose: Validates saved chat routes before restoring them from startup or sidebar navigation.
// Layer: Route helper
// Exports: last-thread route resolver, remote (environment, thread) route restore policy, plus
//          empty-startup fallback policy helpers.

export type LastThreadRoute = {
  threadId: string;
  splitViewId?: string | undefined;
  /**
   * Set only for a thread on a peer computer (route `/computers/$environmentId/$threadId`).
   * Absent means the local environment, so routes saved before this field keep their meaning.
   */
  environmentId?: string | undefined;
};

export type EmptyRouteRestoreRecoveryState = "idle" | "pending" | "done";

// Missing-thread recovery belongs to one thread route. Keeping the thread id with the state
// means a value left by the previous route is never observed for the next one.
export type ThreadRouteRecoveryState = {
  readonly threadId: string;
  readonly state: EmptyRouteRestoreRecoveryState;
};

export function resolveThreadRouteRecoveryState(
  recovery: ThreadRouteRecoveryState | null,
  threadId: string,
): EmptyRouteRestoreRecoveryState {
  return recovery !== null && recovery.threadId === threadId ? recovery.state : "idle";
}

export const EMPTY_ROUTE_RESTORE_FALLBACK_DELAY_MS = 1_800;

export function resolveRestorableThreadRoute(input: {
  lastThreadRoute: LastThreadRoute | null;
  availableThreadIds: ReadonlySet<string>;
  availableSplitViewIds?: ReadonlySet<string>;
}): LastThreadRoute | null {
  const { lastThreadRoute, availableThreadIds, availableSplitViewIds } = input;
  if (!lastThreadRoute) {
    return null;
  }

  // Thread ids of different computers can collide, so a peer route never matches local ids.
  // `resolveRemoteThreadRestore` routes it (or drops it) before local validation.
  if (lastThreadRoute.environmentId) {
    return null;
  }

  if (!availableThreadIds.has(lastThreadRoute.threadId)) {
    return null;
  }

  if (
    lastThreadRoute.splitViewId &&
    availableSplitViewIds &&
    !availableSplitViewIds.has(lastThreadRoute.splitViewId)
  ) {
    return { threadId: lastThreadRoute.threadId };
  }

  return lastThreadRoute;
}

// ── Remote (environment, thread) routes ─────────────────────────────

// Peer environments whose route fell back to local in this window. Restoring them again would
// bounce "/" -> remote route -> "/" forever, so the restore treats them as absent until the
// peer shows up in the environment registry.
const unavailableRouteEnvironmentIds = new Set<string>();

export function markRouteEnvironmentUnavailable(environmentId: string): void {
  unavailableRouteEnvironmentIds.add(environmentId);
}

export function isRouteEnvironmentUnavailable(environmentId: string): boolean {
  return unavailableRouteEnvironmentIds.has(environmentId);
}

/** Clears the fallen-back environments. For tests and window teardown. */
export function resetUnavailableRouteEnvironments(): void {
  unavailableRouteEnvironmentIds.clear();
}

export type RemoteThreadRestore =
  | { readonly kind: "remote"; readonly route: LastThreadRoute & { environmentId: string } }
  | { readonly kind: "local"; readonly lastThreadRoute: LastThreadRoute | null };

/**
 * Splits a remembered route into a peer route to reopen or a local route for the existing
 * local restore policy. A route on the local environment drops its `environmentId`. A peer
 * that already fell back in this window, and is still not a known peer, is absent: it falls to
 * local with no remembered route, without error. A peer the registry has not listed yet is
 * still reopened, because the peer route waits for the registry before falling back.
 */
export function resolveRemoteThreadRestore(input: {
  lastThreadRoute: LastThreadRoute | null;
  localEnvironmentId: string | null;
  peerEnvironmentIds: ReadonlySet<string>;
  unavailableEnvironmentIds?: { has(environmentId: string): boolean };
}): RemoteThreadRestore {
  const { lastThreadRoute } = input;
  const environmentId = lastThreadRoute?.environmentId;
  if (!lastThreadRoute || !environmentId) {
    return { kind: "local", lastThreadRoute };
  }
  if (environmentId === input.localEnvironmentId) {
    return {
      kind: "local",
      lastThreadRoute: {
        threadId: lastThreadRoute.threadId,
        ...(lastThreadRoute.splitViewId ? { splitViewId: lastThreadRoute.splitViewId } : {}),
      },
    };
  }
  const unavailable = input.unavailableEnvironmentIds ?? unavailableRouteEnvironmentIds;
  if (!input.peerEnvironmentIds.has(environmentId) && unavailable.has(environmentId)) {
    return { kind: "local", lastThreadRoute: null };
  }
  // Split views hold local panes only, so a peer route never carries one.
  return { kind: "remote", route: { threadId: lastThreadRoute.threadId, environmentId } };
}

export type ComputerThreadRouteTarget =
  /** The environment is this computer: show the plain local thread route. */
  | "local-thread"
  /** A known peer: show the thread from that peer. */
  | "peer"
  /** Unknown so far: the peer list may still be loading. */
  | "pending"
  /** Still unknown after the grace delay: fall back to local, without error. */
  | "fallback-local";

export function resolveComputerThreadRouteTarget(input: {
  environmentId: string;
  localEnvironmentId: string | null;
  peerEnvironmentIds: ReadonlySet<string>;
  fallbackDelayElapsed: boolean;
  /**
   * Whether a cached shell of this environment is on screen. Once the peer list had its grace
   * delay, such a computer opens read-only as offline instead of falling back to local.
   */
  hasCachedPeerState?: boolean;
}): ComputerThreadRouteTarget {
  if (input.environmentId === input.localEnvironmentId) return "local-thread";
  if (input.peerEnvironmentIds.has(input.environmentId)) return "peer";
  if (!input.fallbackDelayElapsed) return "pending";
  return input.hasCachedPeerState ? "peer" : "fallback-local";
}

// Route fallback guards separate a stale URL from a temporarily empty startup snapshot.
export function shouldStartRememberedRouteRecovery(input: {
  lastThreadRoute: LastThreadRoute | null;
  availableThreadCount: number;
  recoveryState: EmptyRouteRestoreRecoveryState;
}): boolean {
  return Boolean(
    input.lastThreadRoute && input.availableThreadCount === 0 && input.recoveryState === "idle",
  );
}

export function shouldHoldRememberedRouteFallback(input: {
  lastThreadRoute: LastThreadRoute | null;
  availableThreadCount: number;
  recoveryState: EmptyRouteRestoreRecoveryState;
}): boolean {
  return Boolean(
    input.lastThreadRoute && input.availableThreadCount === 0 && input.recoveryState !== "done",
  );
}

export function shouldStartMissingThreadRouteRecovery(input: {
  hasKnownServerThreads: boolean;
  recoveryState: EmptyRouteRestoreRecoveryState;
  routeThreadExists: boolean;
}): boolean {
  return !input.routeThreadExists && !input.hasKnownServerThreads && input.recoveryState === "idle";
}

export function shouldHoldMissingThreadRouteFallback(input: {
  hasKnownServerThreads: boolean;
  recoveryState: EmptyRouteRestoreRecoveryState;
  routeThreadExists: boolean;
}): boolean {
  return !input.routeThreadExists && !input.hasKnownServerThreads && input.recoveryState !== "done";
}

// A nonempty hydrated shell is authoritative. An empty one may still be
// catching up with projections. Only the fenced recovery can prove it empty.
export function resolveStartupThreadPresence(input: {
  route: LastThreadRoute | null;
  localEnvironmentId: string | null;
  threadsHydrated: boolean;
  threadIds: readonly string[];
  hasDraft: boolean;
  verifiedEmpty: boolean;
}): "present" | "missing" | "pending" | "unrelated" {
  const route = input.route;
  if (!route || (route.environmentId && route.environmentId !== input.localEnvironmentId))
    return "unrelated";
  if (!input.threadsHydrated) return "pending";
  if (input.hasDraft || input.threadIds.includes(route.threadId)) return "present";
  return input.threadIds.length > 0 || input.verifiedEmpty ? "missing" : "pending";
}
