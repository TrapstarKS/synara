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
import { DeviceComputerIcon, FilterIcon, FolderIcon, PinFilledIcon, XIcon } from "~/lib/icons";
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
  filterAllDevicesItems,
  type AllDevicesFilter,
  type AllDevicesComputer,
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
import { Button } from "./ui/button";
import { SearchInput } from "./ui/search-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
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
const PAGE_SIZE = 20;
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
              "min-w-0 line-clamp-2 text-ui leading-5 [overflow-wrap:anywhere]",
              emphasis.titleEmphasized ? "font-medium" : "font-normal",
              isActive ? "text-foreground" : SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME,
            )}
          >
            {thread.title}
          </span>
          <span
            data-slot="all-devices-computer"
            className="flex h-5 min-w-0 items-center gap-1.5 text-ui-xs text-muted-foreground"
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
          <span className="truncate font-medium text-muted-foreground">{t("workspace:hub")}</span>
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
          className={cn(
            "min-w-0 line-clamp-2 text-ui leading-5 [overflow-wrap:anywhere]",
            SIDEBAR_ROW_LABEL_TEXT_CLASS_NAME,
          )}
        >
          {hub.name}
        </span>
        <span
          data-slot="all-devices-computer"
          className="flex h-5 min-w-0 items-center gap-1.5 text-ui-xs text-muted-foreground"
        >
          <DeviceComputerIcon className={sidebarGlyphClass("meta", "shrink-0")} aria-hidden />
          <span className="min-w-0 truncate">{computerLabel}</span>
        </span>
      </div>
    </div>
  );
}

function AllDevicesFilters({
  computers,
  computerFilter,
  filter,
  query,
  onComputerChange,
  onFilterChange,
  onQueryChange,
}: {
  computers: readonly AllDevicesComputer[];
  computerFilter: string | null;
  filter: AllDevicesFilter;
  query: string;
  onComputerChange: (key: string | null) => void;
  onFilterChange: (filter: AllDevicesFilter) => void;
  onQueryChange: (query: string) => void;
}) {
  const { t } = useTranslation();
  const devices = [
    {
      value: "all",
      label: t("workspace:allDevices_title"),
      count: computers.reduce((sum, computer) => sum + computer.threadCount, 0),
    },
    ...computers.map(({ key, hostName, threadCount }) => ({
      value: key,
      label: hostName ?? t("workspace:thisComputer"),
      count: threadCount,
    })),
  ];
  const filters: { value: AllDevicesFilter; label: string }[] = [
    { value: "all", label: t("workspace:allActivity") },
    { value: "needsYou", label: t("workspace:allDevices_needsYou") },
    { value: "working", label: t("workspace:allDevices_working") },
    { value: "unread", label: t("workspace:activityGroup_unread") },
    { value: "errors", label: t("workspace:allDevices_errors") },
    { value: "pinned", label: t("common:app_pinned") },
    { value: "hubs", label: t("common:hubs") },
  ];
  const triggerClass = "min-w-0 gap-1 rounded-md px-1.5 text-ui-sm sm:text-ui-sm";
  return (
    <div className="flex min-w-0 flex-col gap-1 px-1">
      <div className="relative">
        <SearchInput
          type="search"
          value={query}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          placeholder={t("workspace:allDevices_search")}
          aria-label={t("workspace:allDevices_search")}
          className={query ? "[&>[data-slot=input]]:pr-8" : undefined}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            onQueryChange("");
          }}
        />
        {query && (
          <Button
            size="icon-xs"
            variant="ghost"
            className="absolute top-1/2 right-1 -translate-y-1/2"
            aria-label={t("workspace:allDevices_clearSearch")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onQueryChange("")}
          >
            <XIcon aria-hidden />
          </Button>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1">
        {computers.length > 1 && (
          <Select
            items={devices}
            value={computerFilter ?? "all"}
            onValueChange={(key) => onComputerChange(key === "all" ? null : key)}
          >
            <SelectTrigger
              size="xs"
              variant="ghost"
              aria-label={t("workspace:allDevices_filter")}
              className={cn(
                triggerClass,
                "flex-1",
                computerFilter && "bg-secondary text-foreground",
              )}
            >
              <DeviceComputerIcon className="size-3.5" aria-hidden />
              <SelectValue />
            </SelectTrigger>
            <SelectPopup
              surface="composer"
              alignItemWithTrigger={false}
              className="min-w-44 max-w-[min(22rem,85vw)]"
            >
              {devices.map(({ value, label, count }) => (
                <SelectItem key={value} value={value}>
                  <span className="flex min-w-0 items-center gap-3">
                    <span className="truncate">{label}</span>
                    <span className="ml-auto text-ui-xs text-muted-foreground tabular-nums">
                      {count}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <Select
          items={filters}
          value={filter}
          onValueChange={(value) => onFilterChange(value ?? "all")}
        >
          <SelectTrigger
            size="xs"
            variant="ghost"
            aria-label={t("workspace:allDevices_filterActivity")}
            className={cn(
              triggerClass,
              computers.length > 1 && "max-w-1/2",
              filter !== "all" && "bg-secondary text-foreground",
            )}
          >
            <FilterIcon className="size-3.5" aria-hidden />
            <SelectValue />
          </SelectTrigger>
          <SelectPopup
            surface="composer"
            align="end"
            alignItemWithTrigger={false}
            className="min-w-36"
          >
            {filters.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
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
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AllDevicesFilter>("all");
  const [resultPages, setResultPages] = useState(0);
  const filtering = filter !== "all" || query.trim() !== "";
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
        ...(filtering ? { recentLimit: Infinity } : {}),
        isInWorkingGrace: (thread) => {
          const atMs = working.lastWorkingAtMsByThreadId.get(thread.id);
          return atMs !== undefined && working.nowMs - atMs < DEVICES_WORKING_GRACE_MS;
        },
      }),
    [
      externalRows,
      filtering,
      hubs,
      pinnedThreadIdSet,
      settledOverrideByThreadId,
      statusOf,
      threads,
      viewState.computerFilter,
      working,
    ],
  );

  const results = useMemo(
    () =>
      filtering
        ? filterAllDevicesItems(model, {
            query,
            filter,
            projectById,
            pinnedThreadIdSet,
            statusOf,
            localLabel,
            computerLabel: (thread) => labelOf(externalRows?.get(thread.id)?.hostName ?? null),
          })
        : null,
    [
      externalRows,
      filter,
      filtering,
      labelOf,
      localLabel,
      model,
      pinnedThreadIdSet,
      projectById,
      query,
      statusOf,
    ],
  );
  const nowMs = useNowMs(true, 30_000);
  const paging = resolveSidebarThreadListPaging({
    totalCount: results?.length ?? model.settled.length,
    baseLimit: PAGE_SIZE,
    pageSize: PAGE_SIZE,
    requestedExtraPages: results ? resultPages : settledExtraPages,
  });
  const setPages = results ? setResultPages : setSettledExtraPages;
  const showMore = (
    <SidebarShowMoreRow
      canShowMore={paging.canShowMore}
      canShowLess={paging.canShowLess}
      onShowMore={() => setPages(paging.effectiveExtraPages + 1)}
      onShowLess={() => setPages(Math.max(0, paging.effectiveExtraPages - 1))}
    />
  );
  const visibleResults = useMemo(
    () => results?.slice(0, paging.previewLimit),
    [results, paging.previewLimit],
  );

  const workingRows = resolveActivitySectionRows(model.working, {
    open: viewState.workingOpen,
    previewLimit: model.working.length,
    activeThreadId: visualActiveThreadId,
  });
  const settledRows = resolveActivitySectionRows(model.settled, {
    open: viewState.settledOpen,
    previewLimit: paging.previewLimit,
    activeThreadId: visualActiveThreadId,
  });
  const visibleThreadIds = useMemo(
    () =>
      visibleResults
        ? visibleResults.flatMap((item) => (item.kind === "thread" ? [item.thread.id] : []))
        : [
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
    [
      model,
      visibleResults,
      settledRows.revealed,
      settledRows.visible,
      workingRows.revealed,
      workingRows.visible,
    ],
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
    setResultPages(0);
    setViewState((current) => ({ ...current, computerFilter }));
  };

  const view = (children: ReactNode) => (
    <div className="flex flex-col gap-3" data-testid="sidebar-all-devices-view">
      <AllDevicesFilters
        computers={model.computers}
        computerFilter={model.computerFilter}
        filter={filter}
        query={query}
        onComputerChange={setComputerFilter}
        onFilterChange={(value) => {
          setResultPages(0);
          setFilter(value);
        }}
        onQueryChange={(value) => {
          setResultPages(0);
          setQuery(value);
        }}
      />
      {children}
    </div>
  );
  if (results && visibleResults) {
    return view(
      results.length ? (
        <section aria-label={t("workspace:allDevices_results")}>
          <SidebarSectionLabel label={t("workspace:allDevices_results")} count={results.length} />
          <div className="flex flex-col gap-0.5">
            {visibleResults.map((item) =>
              item.kind === "hub" ? renderHub(item.hub) : renderRow(item.thread),
            )}
          </div>
          {showMore}
        </section>
      ) : (
        <div className="flex flex-col items-center gap-1">
          <div role="status" className={SIDEBAR_EMPTY_STATE_CLASS_NAME}>
            {threadsHydrated ? t("common:noResults") : t("workspace:loadingActivity")}
          </div>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              setQuery("");
              setFilter("all");
              setComputerFilter(null);
            }}
          >
            {t("git:clearFilters")}
          </Button>
        </div>
      ),
    );
  }
  return view(
    <>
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
          {showMore}
        </SidebarCollapsibleSection>
      ) : null}
    </>,
  );
}
