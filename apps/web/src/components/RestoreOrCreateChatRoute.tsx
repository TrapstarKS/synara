// FILE: RestoreOrCreateChatRoute.tsx
// Purpose: Shared cold-start machinery for chat index routes — guards against briefly-empty
//          bootstrap snapshots, then defers to a caller-supplied resolver to pick the thread
//          route to restore, falling back to creating a fresh draft. Used by the home-chat index
//          route and the Groups index route so both get identical empty-snapshot recovery.
// Layer: Routing
// Depends on: sidebar UI persistence plus caller-supplied restore/fresh-chat policy.

import { ThreadId } from "@synara/contracts";
import { useNavigate, type HistoryState } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";

import { SplashScreen } from "./SplashScreen";
import {
  type EmptyRouteRestoreRecoveryState,
  type LastThreadRoute,
  resolveStartupThreadPresence,
  shouldHoldRememberedRouteFallback,
  shouldStartRememberedRouteRecovery,
} from "../chatRouteRestore";
import { readSidebarUiState } from "./Sidebar.uiState";
import {
  forgetMissingThreadRoute,
  refreshEmptyRouteRestoreSnapshot,
  waitForEmptyRouteRestoreFallbackDelay,
} from "../chatRouteRecovery";
import type { StartContainerChatResult } from "../lib/startContainerChat";
import { useComposerDraftStore } from "../composerDraftStore";
import { readLocalEnvironmentId } from "../lib/peers/environmentRegistry";
import { useWorkspacePathsStore } from "../workspacePathsStore";
import { readNativeApi } from "../nativeApi";
import { useSplitViewStore } from "../splitViewStore";
import { EMPTY_THREAD_IDS, useStore } from "../store";

export type RestoreRouteResolverInput = {
  // Split views currently known to the client. Callers that support split-view restore should
  // filter their resolved route's `splitViewId` against this set.
  readonly availableSplitViewIds: ReadonlySet<string>;
};

// Resolves which thread route (if any) this surface should restore to. Returning `null` defers
// to `createFreshChat` (e.g. because there is a draft to reopen instead of an existing thread).
export type RestoreRouteResolver = (input: RestoreRouteResolverInput) => LastThreadRoute | null;

export function RestoreOrCreateChatRoute({
  resolveRestoreRoute,
  createFreshChat,
  startupThread,
}: {
  readonly startupThread?: HistoryState["synaraStartupThread"];
  // Surface-specific policy for picking the thread route to restore (e.g. the last-visited route
  // for home chats, the latest group thread or draft for Groups). The remembered-route recovery
  // below still keys off the total thread count, which is shared across surfaces.
  readonly resolveRestoreRoute: RestoreRouteResolver;
  readonly createFreshChat: () => Promise<StartContainerChatResult>;
}) {
  const navigate = useNavigate();
  const threadsHydrated = useStore((store) => store.threadsHydrated);
  const threadIds = useStore((state) => state.threadIds ?? EMPTY_THREAD_IDS);
  const splitViewsHydrated = useSplitViewStore((state) => state.hasHydrated);
  const splitViewsById = useSplitViewStore((state) => state.splitViewsById);
  const splitViewIds = useMemo(
    () => Object.keys(splitViewsById).filter((splitViewId) => splitViewsById[splitViewId]),
    [splitViewsById],
  );
  const homeDir = useWorkspacePathsStore((state) => state.homeDir);
  const [failure, setFailure] = useState<{ message: string; homeDir: typeof homeDir } | null>(null);
  // A failed draft creation must not retrigger itself on every render. A
  // late server welcome supplies the home directory and can unblock startup.
  const errorMessage = failure?.homeDir === homeDir ? (failure?.message ?? null) : null;
  const [emptyRestoreRecoveryState, setEmptyRestoreRecoveryState] =
    useState<EmptyRouteRestoreRecoveryState>("idle");
  const verifiedEmpty = useRef(false);
  const mountedRef = useRef(true);
  const emptyRestoreRecoveryRunRef = useRef(0);
  // One fresh-chat creation at a time per mount: a dep change mid-create re-runs the effect,
  // and without this guard the superseded run and the new run could both mint a draft.
  const createFreshChatInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!(threadIds.length > 0 && emptyRestoreRecoveryState !== "idle")) {
      return;
    }
    // Timeout-0 keeps the state write asynchronous (compiler-eligible); the
    // recovery machine only gates async restore flows.
    const timeoutId = window.setTimeout(() => {
      emptyRestoreRecoveryRunRef.current += 1;
      setEmptyRestoreRecoveryState("idle");
    }, 0);
    return () => window.clearTimeout(timeoutId);
  }, [emptyRestoreRecoveryState, threadIds.length]);

  useEffect(() => {
    if (!threadsHydrated || !splitViewsHydrated) {
      return;
    }

    const lastThreadRoute: LastThreadRoute | null =
      startupThread ?? readSidebarUiState().lastThreadRoute;
    const localEnvironmentId = readLocalEnvironmentId();
    const threadId = lastThreadRoute ? ThreadId.makeUnsafe(lastThreadRoute.threadId) : null;
    const presence = resolveStartupThreadPresence({
      route: lastThreadRoute,
      localEnvironmentId,
      threadsHydrated,
      threadIds,
      hasDraft: Boolean(
        threadId && useComposerDraftStore.getState().draftThreadsByThreadId[threadId],
      ),
      verifiedEmpty: verifiedEmpty.current,
    });
    if (startupThread && threadId && presence === "present") {
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        search: startupThread.search,
      });
      return;
    }
    if (threadId && presence === "missing") {
      forgetMissingThreadRoute(threadId, localEnvironmentId);
    }
    const needsRecovery = shouldStartRememberedRouteRecovery({
      lastThreadRoute,
      availableThreadCount: threadIds.length,
      recoveryState: emptyRestoreRecoveryState,
    });
    const holdsFallback = shouldHoldRememberedRouteFallback({
      lastThreadRoute,
      availableThreadCount: threadIds.length,
      recoveryState: emptyRestoreRecoveryState,
    });
    if (!startupThread && errorMessage === null) {
      const restorableRoute = resolveRestoreRoute({
        availableSplitViewIds: new Set(splitViewIds),
      });
      // With no server threads the only matching route the resolver can
      // return is a stored local draft. Do not block it on projection repair.
      if (
        restorableRoute &&
        !restorableRoute.environmentId &&
        (!holdsFallback ||
          (presence === "present" &&
            !restorableRoute.splitViewId &&
            restorableRoute.threadId === lastThreadRoute?.threadId))
      ) {
        if (needsRecovery) {
          void refreshEmptyRouteRestoreSnapshot(readNativeApi()).catch(() => "unknown" as const);
        }
        void navigate({
          to: "/$threadId",
          params: { threadId: ThreadId.makeUnsafe(restorableRoute.threadId) },
          replace: true,
          search: () => ({
            splitViewId: restorableRoute.splitViewId,
          }),
        });
        return;
      }
    }

    let cancelled = false;

    void (async () => {
      // Yield one microtask so every state write below happens asynchronously
      // (no wasted pre-paint render; keeps the component compiler-eligible).
      await Promise.resolve();
      if (cancelled) {
        return;
      }
      if (needsRecovery) {
        const recoveryRun = (emptyRestoreRecoveryRunRef.current += 1);
        setEmptyRestoreRecoveryState("pending");
        const fallbackDelay = waitForEmptyRouteRestoreFallbackDelay();
        const result = await refreshEmptyRouteRestoreSnapshot(readNativeApi()).catch(
          () => "unknown" as const,
        );
        if (result !== "verified-empty") await fallbackDelay;
        if (mountedRef.current && emptyRestoreRecoveryRunRef.current === recoveryRun) {
          verifiedEmpty.current = result === "verified-empty";
          setEmptyRestoreRecoveryState("done");
        }
        return;
      }

      if (holdsFallback) {
        return;
      }

      const restorableRoute = startupThread
        ? null
        : resolveRestoreRoute({
            availableSplitViewIds: new Set(splitViewIds),
          });
      if (restorableRoute) {
        if (cancelled) {
          return;
        }
        if (restorableRoute.environmentId) {
          await navigate({
            to: "/computers/$environmentId/$threadId",
            params: {
              environmentId: restorableRoute.environmentId,
              threadId: restorableRoute.threadId,
            },
            replace: true,
          });
          return;
        }
        await navigate({
          to: "/$threadId",
          params: { threadId: ThreadId.makeUnsafe(restorableRoute.threadId) },
          replace: true,
          search: () => ({
            splitViewId: restorableRoute.splitViewId,
          }),
        });
        return;
      }

      if (cancelled || errorMessage !== null || createFreshChatInFlightRef.current) {
        return;
      }
      createFreshChatInFlightRef.current = true;
      // .finally instead of try/finally: React Compiler does not yet support
      // try/finally and would skip optimizing this whole component.
      const result: StartContainerChatResult = await createFreshChat().finally(() => {
        createFreshChatInFlightRef.current = false;
      });
      if (!mountedRef.current || result.ok) {
        return;
      }
      setFailure({ message: result.error, homeDir });
    })();

    return () => {
      cancelled = true;
    };
  }, [
    homeDir,
    createFreshChat,
    emptyRestoreRecoveryState,
    errorMessage,
    navigate,
    resolveRestoreRoute,
    splitViewIds,
    splitViewsHydrated,
    startupThread,
    threadIds,
    threadsHydrated,
  ]);

  return (
    <SplashScreen
      errorMessage={errorMessage}
      onRetry={errorMessage ? () => setFailure(null) : null}
    />
  );
}
