// FILE: SidebarAllDevicesView.tsx
// Purpose: The sidebar's All devices view: one flat list of the threads of this computer and of
//          every connected or paired one, in Needs you, Working, Recent and Settled sections.
//          Each row reads project and status or time, then the title, then the computer and
//          provider. An away computer's rows stay with their last state, dimmed. A Hub is one
//          row (its name, its computer, its running count) instead of its threads.
// Layer: Sidebar UI component
// Exports: SidebarAllDevicesView, SidebarAllDevicesButton

import type { OrchestrationThreadPullRequest, ThreadId } from "@synara/contracts";
import { Schema } from "effect";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { useTranslation } from "~/i18n";
import { DEVICES_WORKING_GRACE_MS, rememberWorkingThreads } from "~/lib/devices/devicesThreads";
import { DeviceComputerIcon, FolderIcon, PinFilledIcon } from "~/lib/icons";
import type { PeerConnectionState } from "~/lib/peers/peerConnectionState";
import { peerConnectionStateLabel } from "~/lib/peers/peerConnectionStateLabel";
import { formatRelativeTime } from "~/lib/relativeTime";
import { cn } from "~/lib/utils";
import {
  SIDEBAR_EMPTY_STATE_CLASS_NAME,
  SIDEBAR_ROW_ACTIVE_CLASS_NAME,
  SIDEBAR_ROW_FOCUS_CLASS_NAME,
  SIDEBAR_ROW_HOVER_CLASS_NAME,
  SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME,
} from "../sidebarRowStyles";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMs } from "../hooks/useNowMs";
import { resolveThreadPullRequestFallback } from "../hooks/useThreadPullRequests";
import type { Project, SidebarThreadSummary } from "../types";
import { resolveCoordinatorAppearance } from "./chat/group/coordinatorAppearance";
import { ProjectSidebarIcon, resolveThreadRowProjectGlyph } from "./ProjectSidebarIcon";
import { useStore } from "../store";
import { ProviderIcon } from "./ProviderIcon";
import { PrStateChip } from "./pullRequest/PrStateChip";
import {
  createSidebarThreadHoverAnchorId,
  resolveThreadStatusTrailingIndicator,
  resolveSidebarThreadListPaging,
  resolveThreadProjectLabel,
  THREAD_STATUS_LABEL_KEYS,
  type ThreadStatusPill,
} from "./Sidebar.logic";
import {
  resolveActivityPriorityTier,
  resolveActivityRowEmphasis,
  resolveActivitySectionRows,
} from "./SidebarActivityView.logic";
import type { ExternalActivityRow } from "./SidebarActivityView";
import {
  buildAllDevicesModel,
  formatAllDevicesElapsed,
  resolveAllDevicesActivityIso,
  resolveAllDevicesWorkingSinceIso,
  type AllDevicesHub,
  type AllDevicesHubInput,
} from "./SidebarAllDevicesView.logic";
import { sidebarGlyphClass } from "./sidebarGlyphs";
import { SIDEBAR_HOVER_CARD_TRIGGER_PROPS } from "./sidebarHoverCardStyles";
import { sidebarIconButtonSlotClass } from "./SidebarIconButton";
import {
  SidebarCollapsibleSection,
  SidebarSectionLabel,
  SidebarShowMoreRow,
} from "./SidebarListSection";
import { SidebarStatusTrailingGlyph } from "./SidebarStatusTrailingGlyph";
import {
  createSidebarThreadRowGestures,
  type SidebarRowContextMenuPosition,
} from "./sidebarThreadRowGestures";
import { ShortcutKbd } from "./ui/kbd";
import { Toggle } from "./ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const ALL_DEVICES_STORAGE_KEY = "synara:all-devices-view:v1";
const AllDevicesViewStateSchema = Schema.Struct({
  workingOpen: Schema.Boolean,
  settledOpen: Schema.Boolean,
  computerFilter: Schema.NullOr(Schema.String),
});
type AllDevicesViewState = typeof AllDevicesViewStateSchema.Type;
const DEFAULT_VIEW_STATE: AllDevicesViewState = {
  workingOpen: true,
  settledOpen: false,
  computerFilter: null,
};
const EMPTY_HUBS: readonly AllDevicesHubInput[] = [];
const SETTLED_BASE_LIMIT = 20;
const SETTLED_PAGE_SIZE = 20;
const TERTIARY_TEXT_CLASS_NAME = "text-[var(--color-text-foreground-tertiary)]";
// The project line heads each row, so it reads a step brighter than the other meta text.
const PROJECT_TEXT_CLASS_NAME = "text-muted-foreground";
// The project line's PR, its own press target above the row's.
const ROW_PULL_REQUEST_CLASS_NAME =
  "pointer-events-auto text-ui-xs min-h-5 min-w-5 shrink-0 justify-center [&_svg]:size-3";

/** A peer that is not online, or reachable only after a reconnect, shows its last state dimmed. */
function isComputerAway(state: PeerConnectionState | undefined): boolean {
  return state !== undefined && state !== "online" && state !== "connecting";
}

/**
 * Header toggle beside the Activity bell: swaps the project list for every computer's threads.
 * Accent while on, like the bell.
 */
export function SidebarAllDevicesButton({
  active,
  onClick,
}: {
  active: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const label = active
    ? t("workspace:allDevices_switchToProjects")
    : t("workspace:allDevices_switchTo");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-pressed={active}
            data-testid="sidebar-all-devices-toggle"
            onClick={onClick}
            className={cn(
              "relative inline-flex shrink-0 cursor-pointer items-center justify-center transition-colors",
              sidebarIconButtonSlotClass("header"),
              SIDEBAR_ROW_FOCUS_CLASS_NAME,
              active
                ? "bg-[color-mix(in_srgb,var(--color-text-accent)_15%,transparent)] text-[var(--color-text-accent)]"
                : "sidebar-icon-button text-[var(--color-text-foreground-tertiary)] hover:text-foreground",
            )}
          />
        }
      >
        <DeviceComputerIcon className={sidebarGlyphClass("leading")} />
      </TooltipTrigger>
      <TooltipPopup side="bottom">{t("workspace:allDevices_title")}</TooltipPopup>
    </Tooltip>
  );
}

/** Status or time at the end of the row's first line. */
function AllDevicesRowStatus({
  thread,
  status,
  isOpen,
  nowMs,
}: {
  thread: SidebarThreadSummary;
  status: ThreadStatusPill | null;
  isOpen: boolean;
  nowMs: number;
}) {
  const { t } = useTranslation();
  const tier = resolveActivityPriorityTier(status);
  // The shared trailing rule: an open thread's completion is being read, so no unread marker.
  const trailing = resolveThreadStatusTrailingIndicator({ status, isActive: isOpen });
  if (trailing?.label === "Completed") {
    // The classic sidebar's unread-completion dot, kept beside the age so the time still reads.
    return (
      <span
        data-slot="all-devices-status"
        data-status="Completed"
        className="flex shrink-0 items-center gap-1.5"
      >
        <SidebarStatusTrailingGlyph status={trailing} />
        <span className={cn("tabular-nums", TERTIARY_TEXT_CLASS_NAME)}>
          {formatRelativeTime(resolveAllDevicesActivityIso(thread), nowMs)}
        </span>
      </span>
    );
  }
  if (status?.label === "Completed") return <AllDevicesRowTime thread={thread} nowMs={nowMs} />;
  if (status && (tier !== null || status.label === "Error")) {
    const elapsed =
      status.label === "Working"
        ? formatAllDevicesElapsed(resolveAllDevicesWorkingSinceIso(thread), nowMs)
        : "";
    const label = t(THREAD_STATUS_LABEL_KEYS[status.label]);
    return (
      <span
        data-slot="all-devices-status"
        data-status={status.label}
        className={cn("flex min-w-0 shrink-0 items-center gap-1", status.colorClass)}
      >
        <span className="inline-flex size-3 items-center justify-center">
          <SidebarStatusTrailingGlyph status={status} />
        </span>
        <span className="truncate">{elapsed ? `${label} ${elapsed}` : label}</span>
      </span>
    );
  }
  return <AllDevicesRowTime thread={thread} nowMs={nowMs} />;
}

function AllDevicesRowTime({ thread, nowMs }: { thread: SidebarThreadSummary; nowMs: number }) {
  return (
    <span
      data-slot="all-devices-status"
      className={cn("shrink-0 tabular-nums", TERTIARY_TEXT_CLASS_NAME)}
    >
      {formatRelativeTime(resolveAllDevicesActivityIso(thread), nowMs)}
    </span>
  );
}

function AllDevicesThreadRow({
  thread,
  project,
  external,
  computerLabel,
  status,
  isActive,
  isOpen,
  isPinned,
  pr,
  threadJumpLabel,
  nowMs,
  onOpen,
  onOpenPullRequest,
  onRename,
  onRenamePointerUp,
  onContextMenu,
  renderHoverCard,
}: {
  thread: SidebarThreadSummary;
  project: Project | undefined;
  external: ExternalActivityRow | undefined;
  computerLabel: string;
  /** The thread's own status; an away computer's rows keep their last one. */
  status: ThreadStatusPill | null;
  isActive: boolean;
  isOpen: boolean;
  isPinned: boolean;
  pr: OrchestrationThreadPullRequest | null;
  threadJumpLabel: string | null;
  nowMs: number;
  onOpen: () => void;
  onOpenPullRequest: (event: MouseEvent<HTMLElement>, pr: OrchestrationThreadPullRequest) => void;
  onRename: (threadId: ThreadId) => void;
  onRenamePointerUp: (event: ReactPointerEvent<HTMLElement>, threadId: ThreadId) => void;
  onContextMenu: (threadId: ThreadId, position: SidebarRowContextMenuPosition) => void;
  renderHoverCard: (anchorId: string) => ReactNode;
}) {
  const provider = thread.session?.provider ?? thread.modelSelection.provider;
  const away = isComputerAway(external?.connectionState);
  const localProjects = useStore((state) => state.projects);
  const projectGlyph = resolveThreadRowProjectGlyph({
    project,
    foreign: Boolean(external && !external.isLocal),
    localProjects,
  });
  const emphasis = resolveActivityRowEmphasis(
    status?.label === "Completed" && isOpen ? null : status,
  );
  const hoverAnchorId = createSidebarThreadHoverAnchorId({
    scope: "activity",
    threadId: thread.id,
  });
  // Rename and the thread menu act on this computer's threads and on paired peers' (run there).
  const rowGestures =
    external && !external.peer
      ? undefined
      : createSidebarThreadRowGestures({
          threadId: thread.id,
          onRename,
          onRenamePointerUp,
          onContextMenu,
        });
  return (
    <Tooltip>
      <TooltipTrigger
        {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS}
        render={
          <div
            data-thread-hover-anchor={hoverAnchorId}
            className="group/devices-row relative"
            data-thread-item
            data-away={away || undefined}
            {...rowGestures}
          />
        }
      >
        <button
          type="button"
          aria-current={isActive ? "page" : undefined}
          aria-label={`${thread.title}, ${computerLabel}`}
          title={`${thread.title} — ${computerLabel}`}
          data-testid={`all-devices-thread-${thread.id}`}
          onClick={onOpen}
          className={cn(
            "absolute inset-0 cursor-pointer rounded-lg select-none",
            SIDEBAR_ROW_FOCUS_CLASS_NAME,
            isActive ? SIDEBAR_ROW_ACTIVE_CLASS_NAME : SIDEBAR_ROW_HOVER_CLASS_NAME,
          )}
        />
        <div
          className={cn(
            "pointer-events-none relative flex min-w-0 flex-col gap-0.5 px-2.5 py-1.5 select-none",
            away && "opacity-55",
          )}
        >
          <span className="flex h-5 min-w-0 items-center gap-1.5 text-ui-xs">
            <span className="inline-flex shrink-0">
              {projectGlyph?.cwd ? (
                <ProjectSidebarIcon
                  cwd={projectGlyph.cwd}
                  expanded={false}
                  appearance={projectGlyph.appearance}
                  logo={projectGlyph.logo}
                  glyphClassName={sidebarGlyphClass("meta", PROJECT_TEXT_CLASS_NAME)}
                />
              ) : (
                <FolderIcon
                  className={sidebarGlyphClass("meta", PROJECT_TEXT_CLASS_NAME)}
                  aria-hidden
                />
              )}
            </span>
            <span className={cn("min-w-0 truncate font-medium", PROJECT_TEXT_CLASS_NAME)}>
              {resolveThreadProjectLabel(project)}
            </span>
            {isPinned ? (
              <PinFilledIcon
                className={sidebarGlyphClass("meta", cn("shrink-0", TERTIARY_TEXT_CLASS_NAME))}
                aria-hidden
              />
            ) : null}
            <span className="ml-auto flex min-w-0 shrink-0 items-center">
              {threadJumpLabel ? (
                <ShortcutKbd shortcutLabel={threadJumpLabel} title={threadJumpLabel} />
              ) : (
                <AllDevicesRowStatus
                  thread={thread}
                  status={status}
                  isOpen={isOpen}
                  nowMs={nowMs}
                />
              )}
            </span>
          </span>
          <span
            aria-hidden="true"
            data-slot="all-devices-title"
            className={cn(
              "min-w-0 truncate text-ui leading-5",
              emphasis.titleEmphasized ? "font-medium" : "font-normal",
              isActive ? "text-foreground" : SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME,
            )}
          >
            {thread.title}
          </span>
          <span
            data-slot="all-devices-computer"
            className={cn(
              "flex h-5 min-w-0 items-center gap-1.5 text-ui-xs",
              TERTIARY_TEXT_CLASS_NAME,
            )}
          >
            <DeviceComputerIcon className={sidebarGlyphClass("meta", "shrink-0")} aria-hidden />
            <span className="min-w-0 truncate">{computerLabel}</span>
            {away && external?.connectionState ? (
              <span className="shrink-0" data-slot="all-devices-computer-state">
                · {peerConnectionStateLabel(external.connectionState)}
              </span>
            ) : null}
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              {pr ? (
                <PrStateChip
                  pr={pr}
                  className={ROW_PULL_REQUEST_CLASS_NAME}
                  onOpen={(event) => onOpenPullRequest(event, pr)}
                />
              ) : null}
              <ProviderIcon
                provider={provider}
                className="size-3 shrink-0"
                fallback={
                  <span className="size-3 shrink-0 rounded-full border border-dashed border-muted-foreground/40" />
                }
              />
            </span>
          </span>
        </div>
      </TooltipTrigger>
      {renderHoverCard(hoverAnchorId)}
    </Tooltip>
  );
}

/**
 * A Hub in the Working or Recent section: its name, its computer, and the running count (or the
 * finished result's dot and time). Opens the Hub's coordinator.
 */
function AllDevicesHubRow({
  hub,
  computerLabel,
  nowMs,
  onContextMenu,
}: {
  hub: AllDevicesHub;
  computerLabel: string;
  nowMs: number;
  onContextMenu?:
    | ((hub: AllDevicesHub, position: SidebarRowContextMenuPosition) => void)
    | undefined;
}) {
  const { t } = useTranslation();
  const appearance = resolveCoordinatorAppearance({
    coordinatorIcon: hub.summary?.coordinatorIcon,
    coordinatorColor: hub.summary?.coordinatorColor,
  });
  const HubGlyph = appearance.Icon;
  const isRunning = hub.runningCount > 0;
  // The finished state reads like a finished thread: the unseen-completion dot, then the time.
  const trailing =
    !isRunning && hub.activity
      ? resolveThreadStatusTrailingIndicator({ status: hub.activity, isActive: false })
      : null;
  return (
    <div
      className="group/devices-row relative"
      data-testid={`all-devices-hub-${hub.key}`}
      data-slot="all-devices-hub"
      data-hub-state={isRunning ? "working" : "finished"}
      onContextMenu={
        onContextMenu
          ? (event) => {
              event.preventDefault();
              onContextMenu(hub, { x: event.clientX, y: event.clientY });
            }
          : undefined
      }
    >
      <button
        type="button"
        aria-label={`${hub.name}, ${computerLabel}`}
        title={`${hub.name} — ${computerLabel}`}
        onClick={hub.onOpen}
        className={cn(
          "absolute inset-0 cursor-pointer rounded-lg select-none",
          SIDEBAR_ROW_FOCUS_CLASS_NAME,
          SIDEBAR_ROW_HOVER_CLASS_NAME,
        )}
      />
      <div className="pointer-events-none relative flex min-w-0 flex-col gap-0.5 px-2.5 py-1.5 select-none">
        <span className="flex h-5 min-w-0 items-center gap-1.5 text-ui-xs">
          <span className="inline-flex shrink-0">
            <HubGlyph
              className={sidebarGlyphClass(
                "meta",
                cn("shrink-0", appearance.iconClassName || TERTIARY_TEXT_CLASS_NAME),
              )}
              aria-hidden
            />
          </span>
          <span className="ml-auto flex min-w-0 shrink-0 items-center">
            {isRunning ? (
              <span
                data-slot="all-devices-status"
                data-status="Working"
                className="flex min-w-0 shrink-0 items-center gap-1 tabular-nums"
              >
                {t("workspace:allDevices_hubRunning", { count: hub.runningCount })}
              </span>
            ) : trailing ? (
              <span
                data-slot="all-devices-status"
                data-status="Completed"
                className="flex shrink-0 items-center gap-1.5"
              >
                <SidebarStatusTrailingGlyph status={trailing} />
                <span className={cn("tabular-nums", TERTIARY_TEXT_CLASS_NAME)}>
                  {formatRelativeTime(hub.activityIso, nowMs)}
                </span>
              </span>
            ) : (
              <span
                data-slot="all-devices-status"
                className={cn("shrink-0 tabular-nums", TERTIARY_TEXT_CLASS_NAME)}
              >
                {formatRelativeTime(hub.activityIso, nowMs)}
              </span>
            )}
          </span>
        </span>
        <span
          aria-hidden="true"
          data-slot="all-devices-title"
          className={cn("min-w-0 truncate text-ui leading-5", SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME)}
        >
          {hub.name}
        </span>
        <span
          data-slot="all-devices-computer"
          className={cn(
            "flex h-5 min-w-0 items-center gap-1.5 text-ui-xs",
            TERTIARY_TEXT_CLASS_NAME,
          )}
        >
          <DeviceComputerIcon className={sidebarGlyphClass("meta", "shrink-0")} aria-hidden />
          <span className="min-w-0 truncate">{computerLabel}</span>
        </span>
      </div>
    </div>
  );
}

/** One chip per computer, shown once a second computer has threads. */
function AllDevicesComputerChips({
  computers,
  computerFilter,
  labelOf,
  onChange,
}: {
  computers: readonly { key: string; hostName: string | null; threadCount: number }[];
  computerFilter: string | null;
  labelOf: (hostName: string | null) => string;
  onChange: (filter: string | null) => void;
}) {
  const { t } = useTranslation();
  const total = computers.reduce((sum, computer) => sum + computer.threadCount, 0);
  const chipClassName =
    "h-6 min-w-0 max-w-full gap-1 rounded-full px-2 text-ui-sm font-normal sm:h-6 sm:text-ui-sm";
  const chip = (key: string | null, label: string, count: number) => (
    <Toggle
      key={key ?? "all"}
      size="xs"
      variant="outline"
      className={chipClassName}
      pressed={computerFilter === key}
      onPressedChange={() => onChange(key)}
      data-testid={`all-devices-filter-${key ?? "all"}`}
    >
      <span className="min-w-0 truncate">{label}</span>
      <span className={cn("shrink-0 tabular-nums", TERTIARY_TEXT_CLASS_NAME)}>{count}</span>
    </Toggle>
  );
  return (
    <div
      role="group"
      aria-label={t("workspace:allDevices_filter")}
      className="flex flex-wrap gap-1 px-1"
    >
      {chip(null, t("workspace:allDevices_allComputers"), total)}
      {computers.map((computer) =>
        chip(computer.key, labelOf(computer.hostName), computer.threadCount),
      )}
    </div>
  );
}

export function SidebarAllDevicesView({
  threads,
  hubs = EMPTY_HUBS,
  projectById,
  externalRows,
  localHostName,
  activeThreadId,
  visualActiveThreadId = activeThreadId,
  pinnedThreadIdSet,
  settledOverrideByThreadId,
  threadsHydrated,
  resolveThreadStatus,
  prByThreadId,
  threadJumpLabelByThreadId,
  onOpenThread,
  onOpenThreadPullRequest,
  onRenameThread,
  onThreadRenamePointerUp,
  onThreadContextMenu,
  onHubContextMenu,
  renderThreadHoverCard,
  onVisibleThreadIdsChange,
}: {
  /** This computer's threads, plus connected and paired computers' rows scoped by computer. */
  threads: readonly SidebarThreadSummary[];
  /** Hubs of this computer and of paired computers; each is one row, its members are not listed. */
  hubs?: readonly AllDevicesHubInput[];
  projectById: ReadonlyMap<string, Project>;
  /** Rows of other computers: their name, link state, status and how they open. */
  externalRows?: ReadonlyMap<ThreadId, ExternalActivityRow> | undefined;
  /** This computer's name from the server environment; "This computer" until it is known. */
  localHostName?: string | null | undefined;
  activeThreadId: ThreadId | null;
  visualActiveThreadId?: ThreadId | null;
  pinnedThreadIdSet: ReadonlySet<ThreadId>;
  settledOverrideByThreadId: ReadonlyMap<ThreadId, boolean>;
  threadsHydrated: boolean;
  resolveThreadStatus: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  prByThreadId: ReadonlyMap<ThreadId, OrchestrationThreadPullRequest | null>;
  threadJumpLabelByThreadId: ReadonlyMap<ThreadId, string>;
  onOpenThread: (threadId: ThreadId) => void;
  onOpenThreadPullRequest: (
    event: MouseEvent<HTMLElement>,
    thread: SidebarThreadSummary,
    pr: OrchestrationThreadPullRequest,
  ) => void;
  onRenameThread: (threadId: ThreadId) => void;
  onThreadRenamePointerUp: (event: ReactPointerEvent<HTMLElement>, threadId: ThreadId) => void;
  onThreadContextMenu: (threadId: ThreadId, position: SidebarRowContextMenuPosition) => void;
  /** Right-click on a Hub row; absent leaves the browser's own menu. */
  onHubContextMenu?: (hub: AllDevicesHub, position: SidebarRowContextMenuPosition) => void;
  renderThreadHoverCard: (thread: SidebarThreadSummary, anchorId: string) => ReactNode;
  /** Mounted rows in order, for jump shortcuts and the live PR refresh. */
  onVisibleThreadIdsChange: (threadIds: readonly ThreadId[]) => void;
}) {
  const { t } = useTranslation();
  const [viewState, setViewState] = useLocalStorage(
    ALL_DEVICES_STORAGE_KEY,
    DEFAULT_VIEW_STATE,
    AllDevicesViewStateSchema,
  );
  const [settledExtraPages, setSettledExtraPages] = useState(0);
  const localLabel = localHostName ?? t("workspace:thisComputer");
  const labelOf = useCallback((hostName: string | null) => hostName ?? localLabel, [localLabel]);

  // A paired computer that is away keeps its thread's last status; built-in remote rows carry
  // the status their owner resolved; this computer's rows resolve here.
  const statusOf = useCallback(
    (thread: SidebarThreadSummary) => {
      const external = externalRows?.get(thread.id);
      if (!external || external.connectionState !== undefined) return resolveThreadStatus(thread);
      return external.status;
    },
    [externalRows, resolveThreadStatus],
  );

  // Threads that just stopped working stay in Working for the grace window, so rows do not flicker.
  const [working, setWorking] = useState<{
    nowMs: number;
    lastWorkingAtMsByThreadId: ReadonlyMap<ThreadId, number>;
  }>(() => ({ nowMs: Date.now(), lastWorkingAtMsByThreadId: new Map() }));
  const hasWorking = working.lastWorkingAtMsByThreadId.size > 0;
  useEffect(() => {
    const refresh = () => {
      const nowMs = Date.now();
      setWorking((previous) => {
        const next = rememberWorkingThreads(previous.lastWorkingAtMsByThreadId, threads, nowMs);
        return next === previous.lastWorkingAtMsByThreadId && previous.nowMs === nowMs
          ? previous
          : { nowMs, lastWorkingAtMsByThreadId: next };
      });
    };
    refresh();
    if (!hasWorking) return;
    const intervalId = window.setInterval(refresh, DEVICES_WORKING_GRACE_MS);
    return () => window.clearInterval(intervalId);
  }, [hasWorking, threads]);

  const model = useMemo(
    () =>
      buildAllDevicesModel({
        threads,
        hubs,
        statusOf,
        hostNameOf: (thread) => externalRows?.get(thread.id)?.hostName ?? null,
        computerKeyOf: (thread) => externalRows?.get(thread.id)?.computerKey,
        pinnedThreadIdSet,
        settledOverrideByThreadId,
        computerFilter: viewState.computerFilter,
        isInWorkingGrace: (thread) => {
          const atMs = working.lastWorkingAtMsByThreadId.get(thread.id);
          return atMs !== undefined && working.nowMs - atMs < DEVICES_WORKING_GRACE_MS;
        },
      }),
    [
      externalRows,
      hubs,
      pinnedThreadIdSet,
      settledOverrideByThreadId,
      statusOf,
      threads,
      viewState.computerFilter,
      working,
    ],
  );

  // The Working label counts minutes and every time label reads the same clock.
  const nowMs = useNowMs(true, 30_000);
  const settledPaging = resolveSidebarThreadListPaging({
    totalCount: model.settled.length,
    baseLimit: SETTLED_BASE_LIMIT,
    pageSize: SETTLED_PAGE_SIZE,
    requestedExtraPages: settledExtraPages,
  });
  const workingRows = resolveActivitySectionRows(model.working, {
    open: viewState.workingOpen,
    previewLimit: model.working.length,
    activeThreadId: visualActiveThreadId,
  });
  const settledRows = resolveActivitySectionRows(model.settled, {
    open: viewState.settledOpen,
    previewLimit: settledPaging.previewLimit,
    activeThreadId: visualActiveThreadId,
  });
  const visibleThreadIds = useMemo(
    () => [
      ...new Set(
        [
          ...model.needsYou,
          ...workingRows.visible,
          ...workingRows.revealed,
          ...model.recent,
          ...settledRows.visible,
          ...settledRows.revealed,
        ].map((thread) => thread.id),
      ),
    ],
    [model, settledRows.revealed, settledRows.visible, workingRows.revealed, workingRows.visible],
  );
  const visibleThreadIdsFingerprint = visibleThreadIds.join("\0");
  // Published per fingerprint, not per array identity; the effect event reads the latest ids.
  const readVisibleThreadIds = useEffectEvent(() => visibleThreadIds);
  useEffect(() => {
    onVisibleThreadIdsChange(readVisibleThreadIds());
  }, [onVisibleThreadIdsChange, visibleThreadIdsFingerprint]);
  useEffect(
    () => () => {
      onVisibleThreadIdsChange([]);
    },
    [onVisibleThreadIdsChange],
  );

  const renderRow = (thread: SidebarThreadSummary) => {
    const external = externalRows?.get(thread.id);
    const pr = external
      ? null
      : prByThreadId.has(thread.id)
        ? (prByThreadId.get(thread.id) ?? null)
        : resolveThreadPullRequestFallback({
            branch: thread.branch,
            hasDedicatedWorktree: thread.worktreePath !== null,
            lastKnownPr: thread.lastKnownPr ?? null,
            pullRequests: thread.pullRequests,
          });
    return (
      <AllDevicesThreadRow
        key={thread.id}
        thread={thread}
        project={projectById.get(thread.projectId)}
        external={external}
        computerLabel={labelOf(external?.hostName ?? null)}
        status={statusOf(thread)}
        isActive={visualActiveThreadId === thread.id}
        isOpen={activeThreadId === thread.id}
        isPinned={pinnedThreadIdSet.has(thread.id)}
        pr={pr}
        threadJumpLabel={threadJumpLabelByThreadId.get(thread.id) ?? null}
        nowMs={nowMs}
        onOpen={external?.onOpen ?? (() => onOpenThread(thread.id))}
        onOpenPullRequest={(event, rowPr) => onOpenThreadPullRequest(event, thread, rowPr)}
        onRename={onRenameThread}
        onRenamePointerUp={onThreadRenamePointerUp}
        onContextMenu={onThreadContextMenu}
        renderHoverCard={(anchorId) => renderThreadHoverCard(thread, anchorId)}
      />
    );
  };

  const renderHub = (hub: AllDevicesHub) => (
    <AllDevicesHubRow
      key={hub.key}
      hub={hub}
      computerLabel={labelOf(hub.hostName)}
      nowMs={nowMs}
      onContextMenu={onHubContextMenu}
    />
  );
  const isEmpty =
    model.needsYou.length === 0 &&
    model.workingHubs.length === 0 &&
    model.working.length === 0 &&
    model.recentHubs.length === 0 &&
    model.recent.length === 0 &&
    model.settled.length === 0;
  const setComputerFilter = (computerFilter: string | null) => {
    setSettledExtraPages(0);
    setViewState((current) => ({ ...current, computerFilter }));
  };

  return (
    <div className="flex flex-col gap-3" data-testid="sidebar-all-devices-view">
      {model.computers.length > 1 ? (
        <AllDevicesComputerChips
          computers={model.computers}
          computerFilter={model.computerFilter}
          labelOf={labelOf}
          onChange={setComputerFilter}
        />
      ) : null}
      {isEmpty ? (
        <div className={SIDEBAR_EMPTY_STATE_CLASS_NAME}>
          {threadsHydrated ? t("workspace:noActivityYet") : t("workspace:loadingActivity")}
        </div>
      ) : null}
      {model.needsYou.length > 0 ? (
        <section aria-label={t("workspace:allDevices_needsYou")}>
          <SidebarSectionLabel
            label={t("workspace:allDevices_needsYou")}
            count={model.needsYou.length}
          />
          <div className="flex flex-col gap-0.5">{model.needsYou.map(renderRow)}</div>
        </section>
      ) : null}
      {model.working.length > 0 || model.workingHubs.length > 0 ? (
        <SidebarCollapsibleSection
          label={t("workspace:allDevices_working")}
          count={model.working.length + model.workingHubs.length}
          open={viewState.workingOpen}
          onToggle={() =>
            setViewState((current) => ({ ...current, workingOpen: !current.workingOpen }))
          }
          revealedChildren={workingRows.revealed.map(renderRow)}
        >
          {model.workingHubs.map(renderHub)}
          {model.working.map(renderRow)}
        </SidebarCollapsibleSection>
      ) : null}
      {model.recent.length > 0 || model.recentHubs.length > 0 ? (
        <section aria-label={t("workspace:allDevices_recent")}>
          <SidebarSectionLabel label={t("workspace:allDevices_recent")} />
          <div className="flex flex-col gap-0.5">
            {model.recentItems.map((item) =>
              item.kind === "hub" ? renderHub(item.hub) : renderRow(item.thread),
            )}
          </div>
        </section>
      ) : null}
      {model.settled.length > 0 ? (
        <SidebarCollapsibleSection
          label={t("workspace:allDevices_settled")}
          count={model.settled.length}
          open={viewState.settledOpen}
          onToggle={() =>
            setViewState((current) => ({ ...current, settledOpen: !current.settledOpen }))
          }
          revealedChildren={settledRows.revealed.map(renderRow)}
        >
          {settledRows.visible.map(renderRow)}
          <SidebarShowMoreRow
            canShowMore={settledPaging.canShowMore}
            canShowLess={settledPaging.canShowLess}
            onShowMore={() => setSettledExtraPages(settledPaging.effectiveExtraPages + 1)}
            onShowLess={() =>
              setSettledExtraPages(Math.max(0, settledPaging.effectiveExtraPages - 1))
            }
          />
        </SidebarCollapsibleSection>
      ) : null}
    </div>
  );
}
