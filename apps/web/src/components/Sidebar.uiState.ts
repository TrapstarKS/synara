import { executionStorage } from "../lib/hosts/executionStorage";

import { normalizeWorkspaceRootForComparison } from "@synara/shared/threadWorkspace";
import type { LastThreadRoute } from "../chatRouteRestore";
import type { ActivityGroupMode, ActivityScopeSelection } from "./SidebarActivityView.logic";

const SIDEBAR_UI_STATE_STORAGE_KEY = "synara:sidebar-ui:v1";

const sameTabWriteListeners = new Set<() => void>();
const routeResetListeners = new Set<(state: SidebarUiState) => void>();

/** A mounted sidebar must adopt the cleanup or its next write restores the stale id. */
export function clearMissingSidebarThreadRoute(
  threadId: string,
  localEnvironmentId: string | null,
): void {
  const state = readSidebarUiState();
  const route = state.lastThreadRoute;
  if (
    route?.threadId !== threadId ||
    (route.environmentId && route.environmentId !== localEnvironmentId)
  )
    return;
  const next = { ...state, lastThreadRoute: null };
  persistSidebarUiState(next);
  for (const listener of routeResetListeners) listener(next);
}

export type SidebarUiState = {
  chatSectionExpanded: boolean;
  chatThreadListExtraPages: number;
  projectThreadListExtraPagesByCwd: Record<string, number>;
  dismissedThreadStatusKeyByThreadId: Record<string, string>;
  lastThreadRoute: LastThreadRoute | null;
  activityViewEnabled: boolean;
  /** Swaps the Projects surface for every computer's threads; never on with Activity. */
  allDevicesViewEnabled: boolean;
  /** Project (or merged chats) the Activity feed is scoped to; null shows every project. */
  activityScope: ActivityScopeSelection;
  activityGroupMode: ActivityGroupMode;
};

const DEFAULT_SIDEBAR_UI_STATE: SidebarUiState = {
  chatSectionExpanded: false,
  chatThreadListExtraPages: 0,
  projectThreadListExtraPagesByCwd: {},
  dismissedThreadStatusKeyByThreadId: {},
  lastThreadRoute: null,
  activityViewEnabled: false,
  allDevicesViewEnabled: false,
  activityScope: null,
  activityGroupMode: "time",
};

// Persisted paging is a request, clamped at render time; this cap only guards against corrupted stored values.
const MAX_PERSISTED_THREAD_LIST_EXTRA_PAGES = 1000;

export function normalizeSidebarProjectThreadListCwd(cwd: string): string {
  return normalizeWorkspaceRootForComparison(cwd);
}

function sanitizeThreadListExtraPages(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.min(Math.max(0, Math.floor(value)), MAX_PERSISTED_THREAD_LIST_EXTRA_PAGES);
}

// Kept here (not imported from the Activity logic) so route chunks reading this state stay light.
const PERSISTED_ACTIVITY_GROUP_MODES: ReadonlySet<unknown> = new Set<ActivityGroupMode>([
  "time",
  "project",
  "status",
  "computer",
]);

function sanitizeActivityGroupMode(value: unknown): ActivityGroupMode {
  return PERSISTED_ACTIVITY_GROUP_MODES.has(value) ? (value as ActivityGroupMode) : "time";
}

function sanitizeActivityScope(value: unknown): ActivityScopeSelection {
  return typeof value === "string" && value.length > 0 ? (value as ActivityScopeSelection) : null;
}

function sanitizeProjectThreadListExtraPagesByCwd(
  value: Record<string, unknown> | undefined,
): Record<string, number> {
  const extraPagesByCwd: Record<string, number> = {};
  for (const [cwd, rawExtraPages] of Object.entries(value ?? {})) {
    if (typeof cwd !== "string") {
      continue;
    }
    const normalizedCwd = normalizeSidebarProjectThreadListCwd(cwd);
    const extraPages = sanitizeThreadListExtraPages(rawExtraPages);
    if (normalizedCwd.length === 0 || extraPages <= 0) {
      continue;
    }
    extraPagesByCwd[normalizedCwd] = Math.max(extraPagesByCwd[normalizedCwd] ?? 0, extraPages);
  }
  return extraPagesByCwd;
}

export function readSidebarUiState(): SidebarUiState {
  if (typeof window === "undefined") {
    return DEFAULT_SIDEBAR_UI_STATE;
  }

  try {
    const raw = executionStorage.getItem(SIDEBAR_UI_STATE_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_SIDEBAR_UI_STATE;
    }

    const parsed = JSON.parse(raw) as {
      chatSectionExpanded?: boolean;
      chatThreadListExtraPages?: number;
      projectThreadListExtraPagesByCwd?: Record<string, unknown>;
      chatThreadListExpanded?: boolean;
      expandedProjectThreadListCwds?: string[];
      dismissedThreadStatusKeyByThreadId?: Record<string, string>;
      lastThreadRoute?: {
        threadId?: unknown;
        splitViewId?: unknown;
        environmentId?: unknown;
      } | null;
      activityViewEnabled?: boolean;
      allDevicesViewEnabled?: boolean;
      activityScope?: unknown;
      activityGroupMode?: unknown;
    };

    const lastThreadRoute =
      parsed.lastThreadRoute &&
      typeof parsed.lastThreadRoute.threadId === "string" &&
      parsed.lastThreadRoute.threadId.trim().length > 0 &&
      parsed.lastThreadRoute.threadId === parsed.lastThreadRoute.threadId.trim()
        ? {
            threadId: parsed.lastThreadRoute.threadId,
            ...(typeof parsed.lastThreadRoute.splitViewId === "string" &&
            parsed.lastThreadRoute.splitViewId.length > 0
              ? { splitViewId: parsed.lastThreadRoute.splitViewId }
              : {}),
            ...(typeof parsed.lastThreadRoute.environmentId === "string" &&
            parsed.lastThreadRoute.environmentId.length > 0
              ? { environmentId: parsed.lastThreadRoute.environmentId }
              : {}),
          }
        : null;

    const projectThreadListExtraPagesByCwd = sanitizeProjectThreadListExtraPagesByCwd(
      parsed.projectThreadListExtraPagesByCwd,
    );
    for (const legacyCwd of parsed.expandedProjectThreadListCwds ?? []) {
      if (typeof legacyCwd !== "string") {
        continue;
      }
      const normalizedCwd = normalizeSidebarProjectThreadListCwd(legacyCwd);
      if (normalizedCwd.length === 0 || projectThreadListExtraPagesByCwd[normalizedCwd]) {
        continue;
      }
      projectThreadListExtraPagesByCwd[normalizedCwd] = 1;
    }

    return {
      chatSectionExpanded: parsed.chatSectionExpanded === true,
      chatThreadListExtraPages:
        parsed.chatThreadListExtraPages === undefined && parsed.chatThreadListExpanded === true
          ? 1
          : sanitizeThreadListExtraPages(parsed.chatThreadListExtraPages),
      projectThreadListExtraPagesByCwd,
      dismissedThreadStatusKeyByThreadId: Object.fromEntries(
        Object.entries(parsed.dismissedThreadStatusKeyByThreadId ?? {}).filter(
          ([threadId, statusKey]) =>
            typeof threadId === "string" &&
            threadId.length > 0 &&
            typeof statusKey === "string" &&
            statusKey.length > 0,
        ),
      ),
      lastThreadRoute,
      activityViewEnabled: parsed.activityViewEnabled === true,
      // The two views replace the same list; a stored pair keeps Activity.
      allDevicesViewEnabled:
        parsed.allDevicesViewEnabled === true && parsed.activityViewEnabled !== true,
      activityScope: sanitizeActivityScope(parsed.activityScope),
      activityGroupMode: sanitizeActivityGroupMode(parsed.activityGroupMode),
    };
  } catch {
    return DEFAULT_SIDEBAR_UI_STATE;
  }
}

/** Every tab persists this key wholesale, so without adopting external writes two tabs fight over fields like the Activity toggle. */
export function subscribeSidebarUiState(listener: (state: SidebarUiState) => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== SIDEBAR_UI_STATE_STORAGE_KEY) return;
    listener(readSidebarUiState());
  };
  window.addEventListener("storage", handleStorage);
  routeResetListeners.add(listener);
  return () => {
    routeResetListeners.delete(listener);
    window.removeEventListener("storage", handleStorage);
  };
}

let snapshotRaw: string | null | undefined;
let snapshot: SidebarUiState = DEFAULT_SIDEBAR_UI_STATE;

/** Parsed again only when the stored text changed, so it keeps one reference between writes as useSyncExternalStore requires. */
export function readSidebarUiStateSnapshot(): SidebarUiState {
  if (typeof window === "undefined") {
    return DEFAULT_SIDEBAR_UI_STATE;
  }
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(SIDEBAR_UI_STATE_STORAGE_KEY);
  } catch {
    raw = null;
  }
  if (raw !== snapshotRaw) {
    snapshotRaw = raw;
    snapshot = readSidebarUiState();
  }
  return snapshot;
}

export function subscribeSidebarUiStateWrites(listener: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === SIDEBAR_UI_STATE_STORAGE_KEY) listener();
  };
  sameTabWriteListeners.add(listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    sameTabWriteListeners.delete(listener);
    window.removeEventListener("storage", handleStorage);
  };
}

export function persistSidebarUiState(input: SidebarUiState): void {
  if (typeof window === "undefined") {
    return;
  }

  try {
    executionStorage.setItem(
      SIDEBAR_UI_STATE_STORAGE_KEY,
      JSON.stringify({
        chatSectionExpanded: input.chatSectionExpanded,
        chatThreadListExtraPages: sanitizeThreadListExtraPages(input.chatThreadListExtraPages),
        projectThreadListExtraPagesByCwd: sanitizeProjectThreadListExtraPagesByCwd(
          input.projectThreadListExtraPagesByCwd,
        ),
        dismissedThreadStatusKeyByThreadId: Object.fromEntries(
          Object.entries(input.dismissedThreadStatusKeyByThreadId).filter(
            ([threadId, statusKey]) => threadId.length > 0 && statusKey.length > 0,
          ),
        ),
        lastThreadRoute: input.lastThreadRoute
          ? {
              threadId: input.lastThreadRoute.threadId,
              ...(input.lastThreadRoute.splitViewId
                ? { splitViewId: input.lastThreadRoute.splitViewId }
                : {}),
              ...(input.lastThreadRoute.environmentId
                ? { environmentId: input.lastThreadRoute.environmentId }
                : {}),
            }
          : null,
        activityViewEnabled: input.activityViewEnabled,
        allDevicesViewEnabled: input.allDevicesViewEnabled && !input.activityViewEnabled,
        activityScope: sanitizeActivityScope(input.activityScope),
        activityGroupMode: sanitizeActivityGroupMode(input.activityGroupMode),
      }),
    );
  } catch {
    return;
  }
  for (const listener of sameTabWriteListeners) listener();
}

type ThreadStatusDismissalListener = (threadKey: string, statusKey: string) => void;
const threadStatusDismissalListeners = new Set<ThreadStatusDismissalListener>();

/**
 * Hears notifications cleared by another client: another window of this computer, or a
 * paired computer clearing one on a thread this computer owns or shows.
 */
export function subscribeThreadStatusDismissals(
  listener: ThreadStatusDismissalListener,
): () => void {
  threadStatusDismissalListeners.add(listener);
  return () => {
    threadStatusDismissalListeners.delete(listener);
  };
}

/**
 * Applies a notification another client cleared. `threadKey` is the sidebar's id for the
 * thread (scoped for a paired computer's thread). Saved here too, so a sidebar that mounts
 * later starts with it; a mounted sidebar adopts it through its listener.
 */
export function applyRemoteThreadStatusDismissal(threadKey: string, statusKey: string): void {
  if (threadKey.length === 0 || statusKey.length === 0) return;
  const current = readSidebarUiState();
  if (current.dismissedThreadStatusKeyByThreadId[threadKey] !== statusKey) {
    persistSidebarUiState({
      ...current,
      dismissedThreadStatusKeyByThreadId: {
        ...current.dismissedThreadStatusKeyByThreadId,
        [threadKey]: statusKey,
      },
    });
  }
  for (const listener of threadStatusDismissalListeners) listener(threadKey, statusKey);
}
