// FILE: DevicesThreadsSection.tsx
// Purpose: The Devices page's thread overview (#10, DEV-60): one block per computer with its
//          threads grouped by state, totals across computers, and computer/project filters.
//          Rows reuse the Activity row; idle threads start folded. Each block opens with
//          the computer's header (DEV-61, `DevicesComputerHeader`).
// Layer: Route UI component
// Exports: DevicesThreadsSection, DevicesThreadOpenTarget

import type { EnvironmentId, ThreadId } from "@synara/contracts";
import { useEffect, useMemo, useState } from "react";

import { useTranslation } from "~/i18n";
import {
  DEVICES_THREAD_STATE_ORDER,
  DEVICES_WORKING_GRACE_MS,
  buildDevicesThreadsModel,
  poolDevicesThreads,
  rememberWorkingThreads,
  type DevicesThreadSource,
  type DevicesThreadState,
} from "~/lib/devices/devicesThreads";
import { FilterIcon } from "~/lib/icons";
import { type PeerEnvironment, useEnvironmentRegistry } from "~/lib/peers/environmentRegistry";
import { cn } from "~/lib/utils";
import { useStore } from "~/store";
import {
  ComposerPickerMenuPopup,
  ComposerPickerMenuSubPopup,
} from "../chat/ComposerPickerMenuPopup";
import { MENU_ICON_CLASS_NAME } from "../chat/composerPickerStyles";
import { resolveThreadProjectLabel, resolveThreadStatusPill } from "../Sidebar.logic";
import { ActivityThreadRow } from "../SidebarActivityView";
import {
  collectActivityScopeOptions,
  resolveActivityScope,
  type ActivityScopeSelection,
} from "../SidebarActivityView.logic";
import { SidebarCollapsibleSection } from "../SidebarListSection";
import {
  SettingsCard,
  SettingsEmptyState,
  SettingsSectionShell,
} from "../settings/SettingsPanelPrimitives";
import { Button } from "../ui/button";
import {
  Menu,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSub,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import type { SidebarThreadSummary } from "../../types";
import { DevicesComputerHeader } from "./DevicesComputerHeader";

/** Where a row opens: a local thread, or a peer's thread through its environment. */
export interface DevicesThreadOpenTarget {
  environmentId: EnvironmentId | null;
  threadId: ThreadId;
}

const ALL_VALUE = "all";
const CHATS_VALUE = "chats";
const noop = () => {};
const renderNoHoverCard = () => null;

/** Idle threads start folded; every other state starts open. */
function isStateOpenByDefault(state: DevicesThreadState) {
  return state !== "idle";
}

export function DevicesThreadsSection({
  onOpenThread,
  onRemovePeer,
  removingPeerId = null,
  onRenamePeer,
  renamingPeerId = null,
  onPairAgain,
}: {
  onOpenThread: (target: DevicesThreadOpenTarget) => void;
  /** The page's remove handler, offered in each peer's header. */
  onRemovePeer?: (peer: PeerEnvironment) => void;
  removingPeerId?: string | null;
  /** The page's rename handler, offered in each peer's header. */
  onRenamePeer?: (peer: PeerEnvironment) => void;
  renamingPeerId?: string | null;
  /** The page's re-pair action, offered by a peer that must be paired again. */
  onPairAgain?: (peer: PeerEnvironment) => void;
}) {
  const { t } = useTranslation();
  const localThreadById = useStore((state) => state.sidebarThreadSummaryById);
  const localProjects = useStore((state) => state.projects);
  const peerStateByEnvironmentId = useStore((state) => state.peerStateByEnvironmentId);
  const peers = useEnvironmentRegistry((state) => state.peers);

  const pool = useMemo(() => {
    const sources: DevicesThreadSource[] = [
      {
        environmentId: null,
        hostName: null,
        threads: Object.values(localThreadById),
        projects: localProjects,
      },
    ];
    for (const peer of peers) {
      const peerState = peerStateByEnvironmentId?.[peer.ref.environmentId];
      if (!peerState) continue;
      sources.push({
        environmentId: peer.ref.environmentId,
        hostName: peer.name,
        threads: Object.values(peerState.sidebarThreadSummaryById),
        projects: peerState.projects,
      });
    }
    return poolDevicesThreads(sources);
  }, [localProjects, localThreadById, peerStateByEnvironmentId, peers]);

  // Threads that just stopped working stay in "working" for the grace window.
  const [working, setWorking] = useState<{
    nowMs: number;
    lastWorkingAtMsByThreadId: ReadonlyMap<ThreadId, number>;
  }>(() => ({ nowMs: Date.now(), lastWorkingAtMsByThreadId: new Map() }));
  const hasWorking = working.lastWorkingAtMsByThreadId.size > 0;
  useEffect(() => {
    const refresh = () => {
      const nowMs = Date.now();
      setWorking((previous) => ({
        nowMs,
        lastWorkingAtMsByThreadId: rememberWorkingThreads(
          previous.lastWorkingAtMsByThreadId,
          pool.threads,
          nowMs,
        ),
      }));
    };
    refresh();
    if (!hasWorking) return;
    // While anything is (or just was) working, re-check once the grace window passes.
    const intervalId = window.setInterval(refresh, DEVICES_WORKING_GRACE_MS);
    return () => window.clearInterval(intervalId);
  }, [hasWorking, pool.threads]);

  const [computerFilter, setComputerFilter] = useState<string | null>(null);
  const [projectSelection, setProjectSelection] = useState<ActivityScopeSelection>(null);
  const [openByStateKey, setOpenByStateKey] = useState<Record<string, boolean>>({});

  const isRealProject = (projectId: SidebarThreadSummary["projectId"]) =>
    pool.projectById.get(projectId)?.kind === "project";
  const projectScope = resolveActivityScope(
    projectSelection,
    collectActivityScopeOptions(pool.threads, isRealProject),
  );
  const modelInput = {
    threads: pool.threads,
    hostNameOf: (thread: SidebarThreadSummary) => pool.ownerOf(thread).hostName,
    isRealProject,
    projectFilterIds: projectScope.projectFilterIds,
    lastWorkingAtMsByThreadId: working.lastWorkingAtMsByThreadId,
    nowMs: working.nowMs,
  };
  let model = buildDevicesThreadsModel({ ...modelInput, computerFilter });
  // A filtered computer that left (removed, or no threads in this project) falls back to all.
  const effectiveComputerFilter = model.computerOptions.some(
    (option) => option.key === computerFilter,
  )
    ? computerFilter
    : null;
  if (effectiveComputerFilter !== computerFilter) {
    model = buildDevicesThreadsModel({ ...modelInput, computerFilter: null });
  }

  const localLabel = t("workspace:thisComputer");
  const computerLabel = (hostName: string | null) => hostName ?? localLabel;
  const projectLabel = (selection: ActivityScopeSelection) =>
    selection === null
      ? t("settings:devicesThreadsAllProjects")
      : selection === "chats"
        ? "Synara"
        : resolveThreadProjectLabel(pool.projectById.get(selection));
  // A block's computer is its rows' owner; every row in it shares the same one.
  const peerOfComputer = (computer: (typeof model.computers)[number]) => {
    const firstThread = computer.states[0]?.threads[0];
    const environmentId = firstThread ? pool.ownerOf(firstThread).environmentId : null;
    if (environmentId === null) return null;
    return peers.find((peer) => peer.ref.environmentId === environmentId) ?? null;
  };
  const filtering = effectiveComputerFilter !== null || projectScope.scope !== null;

  const filterMenu = (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="sm"
            variant="outline"
            aria-label={t("settings:devicesThreadsFilter")}
            data-filtering={filtering || undefined}
          />
        }
      >
        <FilterIcon aria-hidden className={MENU_ICON_CLASS_NAME} />
        {t("settings:devicesThreadsFilter")}
      </MenuTrigger>
      <ComposerPickerMenuPopup align="end" className="min-w-48">
        <MenuSub>
          <MenuSubTrigger>
            {t("settings:devicesThreadsFilterComputer")}
            <span className="ml-auto min-w-0 truncate pl-2 text-muted-foreground">
              {effectiveComputerFilter === null
                ? t("settings:devicesThreadsAllComputers")
                : computerLabel(
                    model.computerOptions.find((option) => option.key === effectiveComputerFilter)
                      ?.hostName ?? null,
                  )}
            </span>
          </MenuSubTrigger>
          <ComposerPickerMenuSubPopup className="max-h-80 min-w-48 overflow-y-auto">
            <MenuRadioGroup
              value={effectiveComputerFilter ?? ALL_VALUE}
              onValueChange={(value) =>
                setComputerFilter(value === ALL_VALUE ? null : (value as string))
              }
            >
              <MenuRadioItem value={ALL_VALUE}>
                {t("settings:devicesThreadsAllComputers")}
              </MenuRadioItem>
              {model.computerOptions.map((option) => (
                <MenuRadioItem key={option.key} value={option.key}>
                  <span className="min-w-0 flex-1 truncate">{computerLabel(option.hostName)}</span>
                  <span className="ml-2 shrink-0 tabular-nums text-muted-foreground/60">
                    {option.threadCount}
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </ComposerPickerMenuSubPopup>
        </MenuSub>
        <MenuSub>
          <MenuSubTrigger>
            {t("settings:devicesThreadsFilterProject")}
            <span className="ml-auto min-w-0 truncate pl-2 text-muted-foreground">
              {projectLabel(projectScope.scope)}
            </span>
          </MenuSubTrigger>
          <ComposerPickerMenuSubPopup className="max-h-80 min-w-48 overflow-y-auto">
            <MenuRadioGroup
              value={projectScope.scope ?? ALL_VALUE}
              onValueChange={(value) =>
                setProjectSelection(
                  value === ALL_VALUE
                    ? null
                    : value === CHATS_VALUE
                      ? "chats"
                      : (value as Exclude<ActivityScopeSelection, null | "chats">),
                )
              }
            >
              <MenuRadioItem value={ALL_VALUE}>
                {t("settings:devicesThreadsAllProjects")}
              </MenuRadioItem>
              {model.projectOptions.map((option) => {
                const value = option.kind === "project" ? option.projectId : CHATS_VALUE;
                return (
                  <MenuRadioItem key={value} value={value}>
                    <span className="min-w-0 flex-1 truncate">
                      {projectLabel(option.kind === "project" ? option.projectId : "chats")}
                    </span>
                    <span className="ml-2 shrink-0 tabular-nums text-muted-foreground/60">
                      {option.threadCount}
                    </span>
                  </MenuRadioItem>
                );
              })}
            </MenuRadioGroup>
          </ComposerPickerMenuSubPopup>
        </MenuSub>
      </ComposerPickerMenuPopup>
    </Menu>
  );

  return (
    <SettingsSectionShell title="settings:devicesThreadsSection" action={filterMenu}>
      <ul
        aria-label={t("settings:devicesThreadsTotals")}
        className="flex flex-wrap gap-x-4 gap-y-1 text-ui-sm text-muted-foreground"
      >
        {DEVICES_THREAD_STATE_ORDER.map((state) => (
          <li key={state} data-testid={`devices-total-${state}`}>
            {t(`settings:devicesThreadState_${state}`)}{" "}
            <span
              className={cn("tabular-nums", model.totals[state] > 0 && "text-foreground")}
              data-slot="count"
            >
              {model.totals[state]}
            </span>
          </li>
        ))}
      </ul>
      {model.computers.length === 0 ? (
        <SettingsEmptyState layout="status">
          {t(filtering ? "settings:devicesThreadsNoMatch" : "settings:devicesThreadsEmpty")}
        </SettingsEmptyState>
      ) : (
        model.computers.map((computer) => {
          const peer = peerOfComputer(computer);
          return (
            <section
              key={computer.key}
              aria-label={computerLabel(computer.hostName)}
              data-testid={`devices-computer-${computer.key}`}
            >
              <SettingsCard divided={false} className="flex flex-col gap-1 p-2">
                <DevicesComputerHeader
                  title={computerLabel(computer.hostName)}
                  peer={peer}
                  counts={computer.counts}
                  removing={peer !== null && removingPeerId === peer.peerId}
                  {...(peer && onRemovePeer ? { onRemove: () => onRemovePeer(peer) } : {})}
                  renaming={peer !== null && renamingPeerId === peer.peerId}
                  {...(peer && onRenamePeer ? { onRename: () => onRenamePeer(peer) } : {})}
                  {...(peer && onPairAgain ? { onPairAgain: () => onPairAgain(peer) } : {})}
                />
                {computer.states.map(({ state, threads }) => {
                  const stateKey = `${computer.key}:${state}`;
                  const open = openByStateKey[stateKey] ?? isStateOpenByDefault(state);
                  return (
                    <SidebarCollapsibleSection
                      key={state}
                      label={t(`settings:devicesThreadState_${state}`)}
                      count={threads.length}
                      open={open}
                      onToggle={() =>
                        setOpenByStateKey((current) => ({ ...current, [stateKey]: !open }))
                      }
                    >
                      {threads.map((thread) => {
                        const owner = pool.ownerOf(thread);
                        const openRow = () =>
                          onOpenThread({ environmentId: owner.environmentId, threadId: thread.id });
                        const status = resolveThreadStatusPill({
                          thread,
                          hasPendingApprovals: thread.hasPendingApprovals,
                          hasPendingUserInput: thread.hasPendingUserInput,
                        });
                        return (
                          <ActivityThreadRow
                            key={thread.id}
                            thread={thread}
                            project={pool.projectById.get(thread.projectId)}
                            external={{
                              hostName: computerLabel(owner.hostName),
                              isLocal: owner.environmentId === null,
                              onOpen: openRow,
                              status,
                            }}
                            isActive={false}
                            isSettled={false}
                            isPinned={false}
                            hasPendingDraft={false}
                            pr={null}
                            status={status}
                            threadJumpLabel={null}
                            onOpen={openRow}
                            onOpenPullRequest={openRow}
                            onSetSettled={noop}
                            onReturnSnoozed={noop}
                            onTogglePinned={noop}
                            onArchive={noop}
                            onRename={noop}
                            onRenamePointerUp={noop}
                            onContextMenu={noop}
                            renderHoverCard={renderNoHoverCard}
                          />
                        );
                      })}
                    </SidebarCollapsibleSection>
                  );
                })}
              </SettingsCard>
            </section>
          );
        })
      )}
    </SettingsSectionShell>
  );
}
