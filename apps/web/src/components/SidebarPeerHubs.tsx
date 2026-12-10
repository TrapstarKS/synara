// FILE: SidebarPeerHubs.tsx
// Purpose: A paired computer's Hubs in the Hubs surface: the same Hub row as this computer's own
//          Hubs, the owner's name muted beside it, and the Hub's member threads below. Opens
//          threads at /computers/$environmentId/$threadId; every action runs on the owning computer.
// Layer: Web component

import { useLocation } from "@tanstack/react-router";
import type { ThreadId } from "@synara/contracts";
import { useMemo, type ReactNode } from "react";
import { create } from "zustand";

import {
  resolveSidebarProjectRowLabel,
  resolveThreadStatusTrailingIndicator,
  type ThreadStatusPill,
} from "./Sidebar.logic";
import { parsePeerThreadRoutePath, peerScopedThreadId } from "../lib/peers/peerSidebar";
import type { PeerHubView } from "../lib/peers/peerHubs";
import { cn } from "../lib/utils";
import {
  SIDEBAR_THREAD_ROW_BASE_CLASS_NAME,
  sidebarHoverRevealHideClassName,
} from "../sidebarRowStyles";
import type { SidebarThreadSummary } from "../types";
import { useTranslation } from "~/i18n";

import { resolveCoordinatorAppearance } from "./chat/group/coordinatorAppearance";
import { SidebarHubRow } from "./SidebarGroupsSurface";
import { resolveGroupCoordinatorRowLabel } from "./SidebarGroupsSurface.logic";
import { SidebarStatusTrailingGlyph } from "./SidebarStatusTrailingGlyph";
import { SidebarThreadRowContent } from "./SidebarThreadRowContent";
import { createSidebarThreadRowGestures } from "./sidebarThreadRowGestures";
import { SIDEBAR_HOVER_CARD_TRIGGER_PROPS } from "./sidebarHoverCardStyles";
import { SidebarMenuItem, SidebarMenuSubButton, SidebarMenuSubItem } from "./ui/sidebar";
import { Tooltip, TooltipTrigger } from "./ui/tooltip";

/** Which peer Hubs are open. Session-local: a peer's Hubs start collapsed, like a new project. */
const usePeerHubExpansionStore = create<{
  readonly expandedKeys: ReadonlySet<string>;
  readonly toggle: (key: string) => void;
}>((set) => ({
  expandedKeys: new Set(),
  toggle: (key) =>
    set((state) => {
      const next = new Set(state.expandedKeys);
      if (!next.delete(key)) next.add(key);
      return { expandedKeys: next };
    }),
}));

/** Extra preview pages per Hub, kept while the surface is closed and reopened. */
const useExtraPagesStore = create<{
  readonly pagesByKey: ReadonlyMap<string, number>;
  readonly set: (key: string, pages: number) => void;
}>((set) => ({
  pagesByKey: new Map(),
  set: (key, pages) =>
    set((state) => {
      const next = new Map(state.pagesByKey);
      if (pages <= 0) next.delete(key);
      else next.set(key, pages);
      return { pagesByKey: next };
    }),
}));

function useExtraPages(key: string): [number, (pages: number) => void] {
  const pages = useExtraPagesStore((state) => state.pagesByKey.get(key) ?? 0);
  const set = useExtraPagesStore((state) => state.set);
  return [pages, (next) => set(key, next)];
}

export interface SidebarPeerHubThreadHandlers {
  readonly statusOf: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly onOpenThread: (thread: SidebarThreadSummary) => void;
  readonly onRenameThread: (threadId: ThreadId) => void;
  readonly onThreadRenamePointerUp: Parameters<
    typeof createSidebarThreadRowGestures
  >[0]["onRenamePointerUp"];
  readonly onThreadContextMenu: (threadId: ThreadId, position: { x: number; y: number }) => void;
  readonly renderThreadHoverCard?:
    | ((thread: SidebarThreadSummary, anchorId: string) => ReactNode)
    | undefined;
}

function PeerHubThreadRow({
  thread,
  isActive,
  status,
  handlers,
}: {
  readonly thread: SidebarThreadSummary;
  readonly isActive: boolean;
  readonly status: ThreadStatusPill | null;
  readonly handlers: SidebarPeerHubThreadHandlers;
}) {
  const trailing = resolveThreadStatusTrailingIndicator({ status, isActive });
  const hoverAnchorId = `peer-hub-thread:${thread.id}`;
  const gestures = createSidebarThreadRowGestures({
    threadId: thread.id,
    onRename: handlers.onRenameThread,
    onRenamePointerUp: handlers.onThreadRenamePointerUp,
    onContextMenu: handlers.onThreadContextMenu,
  });
  const row = (
    <div
      data-thread-hover-anchor={hoverAnchorId}
      data-thread-item
      className="group/thread-row relative w-full"
      {...gestures}
    >
      <SidebarMenuSubButton
        render={<button type="button" />}
        size="sm"
        isActive={isActive}
        aria-label={thread.title}
        data-testid={`peer-hub-thread-${thread.id}`}
        className={cn(SIDEBAR_THREAD_ROW_BASE_CLASS_NAME, "pr-7")}
        onClick={() => handlers.onOpenThread(thread)}
      >
        <SidebarThreadRowContent
          thread={thread}
          terminalEntryPoint={false}
          terminalStatus={null}
          terminalCount={0}
          isActive={isActive}
          variant="standard"
          pendingStatusColorClass={status?.label === "Pending Approval" ? status.colorClass : null}
          suffix={
            trailing ? (
              <span className={sidebarHoverRevealHideClassName("thread-row")}>
                <SidebarStatusTrailingGlyph status={trailing} />
              </span>
            ) : null
          }
        />
      </SidebarMenuSubButton>
    </div>
  );
  if (!handlers.renderThreadHoverCard) return row;
  return (
    <Tooltip>
      <TooltipTrigger {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS} render={row} />
      {handlers.renderThreadHoverCard(thread, hoverAnchorId)}
    </Tooltip>
  );
}

/** One Hub of a paired computer: its coordinator row and, opened, its member threads. */
export function SidebarPeerHubItem({
  hub,
  activity,
  needsAttention,
  previewLimit,
  pageSize,
  handlers,
}: {
  readonly hub: PeerHubView;
  /** Work in progress or unseen result across the Hub's coordinator and members. */
  readonly activity: ThreadStatusPill | null;
  readonly needsAttention: boolean;
  readonly previewLimit: number;
  readonly pageSize: number;
  readonly handlers: SidebarPeerHubThreadHandlers;
}) {
  const { t } = useTranslation();
  const expanded = usePeerHubExpansionStore((state) => state.expandedKeys.has(hub.key));
  const toggle = usePeerHubExpansionStore((state) => state.toggle);
  const [extraPages, setExtraPages] = useExtraPages(hub.key);
  const pathname = useLocation({ select: (location) => location.pathname });
  const activeRoute = parsePeerThreadRoutePath(pathname);
  const activeThreadId =
    activeRoute && activeRoute.environmentId === hub.environmentId
      ? peerScopedThreadId(hub.environmentId, activeRoute.threadId)
      : null;

  const { summary, coordinatorThread, memberThreads } = hub;
  const configured = summary?.configured === true;
  const groupLabel = resolveSidebarProjectRowLabel(hub.project);
  const label = resolveGroupCoordinatorRowLabel({
    configured,
    coordinatorName: summary?.coordinatorName,
    groupName: groupLabel,
    remoteName: hub.project.remoteName,
    threadTitle: coordinatorThread?.title ?? null,
  });
  const appearance = resolveCoordinatorAppearance({
    coordinatorIcon: summary?.coordinatorIcon,
    coordinatorColor: summary?.coordinatorColor,
  });
  const coordinatorActive = coordinatorThread !== null && coordinatorThread.id === activeThreadId;

  const total = memberThreads.length;
  const limit = Math.min(total, previewLimit + extraPages * pageSize);
  // The open thread stays listed even past the preview, like the local Hubs.
  const visibleMembers = useMemo(() => {
    const preview = memberThreads.slice(0, limit);
    const open = memberThreads.find((thread) => thread.id === activeThreadId);
    return open && !preview.includes(open) ? [...preview, open] : preview;
  }, [activeThreadId, limit, memberThreads]);
  const canShowMore = total > limit;
  const canShowLess = extraPages > 0;

  return (
    <SidebarMenuItem className="rounded-md">
      <SidebarHubRow
        Glyph={appearance.Icon}
        glyphClassName={appearance.iconClassName}
        label={label}
        ariaLabel={`${label}, ${hub.hostName}`}
        hostName={hub.hostName}
        showSetUp={false}
        isActive={coordinatorActive}
        hasThreads={total > 0}
        expanded={expanded}
        toggleAriaLabel={t("workspace:in2", {
          value0: expanded ? t("workspace:hideThreads") : t("workspace:showThreads"),
          value1: label,
        })}
        activity={activity}
        needsAttention={needsAttention}
        needsAttentionLabel={t("workspace:aThreadNeedsYou")}
        onActivate={() => {
          if (coordinatorThread) handlers.onOpenThread(coordinatorThread);
          else toggle(hub.key);
        }}
        onToggle={() => toggle(hub.key)}
      >
        {visibleMembers.map((thread) => (
          <SidebarMenuSubItem key={thread.id}>
            <PeerHubThreadRow
              thread={thread}
              isActive={thread.id === activeThreadId}
              status={handlers.statusOf(thread)}
              handlers={handlers}
            />
          </SidebarMenuSubItem>
        ))}
        {canShowMore || canShowLess ? (
          <SidebarMenuSubItem className="w-full">
            <div className="flex w-full items-center gap-1">
              {canShowMore ? (
                <SidebarMenuSubButton
                  render={<button type="button" />}
                  size="sm"
                  className="h-7 flex-1 translate-x-0 justify-start rounded-lg pr-2 pl-8 text-left text-ui text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent active:text-foreground"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setExtraPages(extraPages + 1)}
                >
                  <span>{t("workspace:timeline_showMore")}</span>
                </SidebarMenuSubButton>
              ) : null}
              {canShowLess ? (
                <SidebarMenuSubButton
                  render={<button type="button" />}
                  size="sm"
                  className={cn(
                    "h-7 translate-x-0 justify-start rounded-lg text-left text-ui text-muted-foreground hover:bg-transparent hover:text-foreground active:bg-transparent active:text-foreground",
                    canShowMore ? "w-auto flex-none px-2" : "flex-1 pr-2 pl-8",
                  )}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setExtraPages(Math.max(0, extraPages - 1))}
                >
                  <span>{t("workspace:timeline_showLess")}</span>
                </SidebarMenuSubButton>
              ) : null}
            </div>
          </SidebarMenuSubItem>
        ) : null}
      </SidebarHubRow>
    </SidebarMenuItem>
  );
}
