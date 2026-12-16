// FILE: ComposerSubagentStrip.logic.ts
// Purpose: Derives subagent rows (identity, status, task-control handle) from
// enriched work log entries. The thread-level set mirrors the active-task-list
// scoping (live turn wins; a prior set stays only while some subagent still
// works) and drives Stop all, Ctrl+B and the "N running" chip; the transcript
// card builds its rows from the same row items.
// Layer: Chat logic
// Exports: deriveComposerSubagentStripItems, toSubagentStripItem,
// mergeSubagentSnapshots, and the row types

import { type ProviderKind, ThreadId, type TurnId } from "@synara/contracts";
import { t } from "~/i18n";

import type { WorkLogEntry, WorkLogSubagent } from "../../session-logic";
import type { SidebarThreadSummary } from "../../types";
import { isThreadActivelyWorking } from "../Sidebar.logic";
import {
  formatSubagentModelLabel,
  humanizeSubagentStatus,
  normalizeSubagentStatusKind,
  resolveSubagentPresentation,
  type SubagentStatusKind,
} from "../../lib/subagentPresentation";
import { inferLegacyProviderKindFromModel } from "@synara/shared/providerInstances";
import { getComposerTraitSelection } from "./composerTraits";
import { runtimeEffortLabel } from "./runtimeModelCapabilities";
import { resolvePromptEffortFromModelSelection } from "../../lib/composerSend";

export interface ComposerSubagentStripItem {
  kind: "subagent";
  key: string;
  threadId: ThreadId;
  providerThreadId: string;
  primaryLabel: string;
  fullLabel: string;
  role: string | null;
  modelLabel: string | undefined;
  // Tooltip parts, each from the child alone (see buildSubagentTooltipModel).
  provider?: ProviderKind | undefined;
  // Orchestra workers can run on any provider, so their row leads with its icon.
  showProviderIcon?: boolean | undefined;
  model?: string | undefined;
  effortLabel?: string | undefined;
  speed?: "fast" | "ultrafast" | undefined;
  cwd?: string | undefined;
  branch?: string | undefined;
  latestUpdate?: string | undefined;
  statusLabel: string | undefined;
  statusKind: SubagentStatusKind | null;
  isActive: boolean;
  isViewed: boolean;
  isBackground: boolean;
  // An Orchestra worker blocked on an approval only the user can give; the row
  // says so and opens the worker for the user to answer.
  isWaitingForApproval?: boolean | undefined;
  accentColor: string;
}

export interface ComposerSubagentStripParentItem {
  kind: "parent";
  key: string;
  threadId: ThreadId;
  label: string;
}

export type ComposerSubagentStripRow = ComposerSubagentStripItem | ComposerSubagentStripParentItem;

// The provider thread id is on every snapshot, unlike resolvedThreadId/agentId, which appear only once resolution catches up.
function subagentKey(subagent: WorkLogSubagent): string {
  return subagent.threadId;
}

// Later snapshots carry the freshest status but may omit identity fields; keep identity via fallback, take status verbatim.
export function mergeSubagentSnapshots(
  previous: WorkLogSubagent,
  next: WorkLogSubagent,
): WorkLogSubagent {
  return {
    threadId: next.threadId ?? previous.threadId,
    providerThreadId: next.providerThreadId ?? previous.providerThreadId,
    resolvedThreadId: next.resolvedThreadId ?? previous.resolvedThreadId,
    agentId: next.agentId ?? previous.agentId,
    nickname: next.nickname ?? previous.nickname,
    role: next.role ?? previous.role,
    model: next.model ?? previous.model,
    effort: next.effort ?? previous.effort,
    provider: next.provider ?? previous.provider,
    speed: next.speed ?? previous.speed,
    cwd: next.cwd ?? previous.cwd,
    branch: next.branch ?? previous.branch,
    background: next.background ?? previous.background,
    prompt: next.prompt ?? previous.prompt,
    title: next.title ?? previous.title,
    latestUpdate: next.latestUpdate ?? previous.latestUpdate,
    rawStatus: next.rawStatus,
    statusLabel: next.statusLabel,
    isActive: next.isActive,
  };
}

function anonymousSubagentLabel(
  statusKind: SubagentStatusKind | null,
  translate: typeof t,
): string {
  switch (statusKind) {
    case "completed":
    case "failed":
    case "stopped":
    case "idle":
      return translate("chat:subagent");
    default:
      return translate("chat:startingSubagent");
  }
}

/**
 * Catalog label for a child's effort, as the composer picker shows it.
 * Ultracode/ultrathink are parent-session modes, never a child's effort.
 */
export function subagentEffortLabel(
  provider: ProviderKind,
  model: string | null | undefined,
  rawEffort: string | null | undefined,
  translate: typeof t = t,
): string | undefined {
  const effort = rawEffort === "ultracode" || rawEffort === "ultrathink" ? undefined : rawEffort;
  if (!effort) return undefined;
  return (
    getComposerTraitSelection(provider, model, "", null, undefined, translate).effortLevels.find(
      (level) => level.value === effort,
    )?.label ?? runtimeEffortLabel(effort)
  );
}

function joinModelAndEffortLabels(
  modelLabel: string | undefined,
  effortLabel: string | undefined,
): string | undefined {
  return modelLabel && effortLabel ? `${modelLabel} · ${effortLabel}` : (modelLabel ?? effortLabel);
}

export function toSubagentStripItem(
  key: string,
  subagent: WorkLogSubagent,
  backgroundedThreadIds: ReadonlySet<string>,
  viewedThreadId: ThreadId | null,
  translate: typeof t = t,
): ComposerSubagentStripItem {
  // Enrichment stores the source label because it also drives state; translate only the final row, after classification.
  const sourceStatusLabel =
    subagent.statusLabel ?? humanizeSubagentStatus(subagent.rawStatus, subagent.isActive);
  const statusKind = normalizeSubagentStatusKind(
    sourceStatusLabel ?? subagent.rawStatus,
    subagent.isActive,
  );
  const statusKeys: Record<SubagentStatusKind, string> = {
    running: "chat:runStatus_running",
    completed: "workspace:triageOutcome_completed",
    failed: "chat:runStatus_failed",
    stopped: "chat:stopped",
    queued: "workspace:runStatus_queued",
    idle: "chat:idle",
  };
  const sourceStatusKind = normalizeSubagentStatusKind(sourceStatusLabel);
  const statusLabel = sourceStatusKind
    ? translate(statusKeys[sourceStatusKind])
    : sourceStatusLabel === "Connecting"
      ? translate("chat:composer_connecting")
      : sourceStatusLabel === "Closed"
        ? translate("chat:closed")
        : sourceStatusLabel;
  const presentation = resolveSubagentPresentation({
    nickname: subagent.nickname,
    role: subagent.role,
    title: subagent.title,
    fallbackId: subagent.threadId,
    placeholderLabel: anonymousSubagentLabel(statusKind, translate),
  });
  const modelLabel = formatSubagentModelLabel(subagent.model);
  const effortLabel = subagentEffortLabel(
    inferLegacyProviderKindFromModel(subagent.model),
    subagent.model,
    subagent.effort,
    translate,
  );
  const threadId = ThreadId.makeUnsafe(subagent.resolvedThreadId ?? subagent.threadId);

  return {
    kind: "subagent",
    key,
    threadId,
    providerThreadId: subagent.providerThreadId ?? subagent.threadId,
    primaryLabel: presentation.nickname ?? presentation.primaryLabel,
    fullLabel: presentation.fullLabel,
    role: presentation.role,
    modelLabel: joinModelAndEffortLabels(modelLabel, effortLabel),
    provider: subagent.provider,
    model: modelLabel,
    effortLabel,
    speed: subagent.speed,
    cwd: subagent.cwd,
    branch: subagent.branch,
    latestUpdate: subagent.latestUpdate,
    statusLabel,
    statusKind,
    isActive: statusKind === "running",
    isViewed: viewedThreadId !== null && threadId === viewedThreadId,
    accentColor: presentation.accentColor,
    isBackground:
      subagent.background === true ||
      backgroundedThreadIds.has(subagent.providerThreadId ?? subagent.threadId),
  };
}

export function collectSubagentStripItems(
  entries: ReadonlyArray<WorkLogEntry>,
  backgroundedThreadIds: ReadonlySet<string>,
  viewedThreadId: ThreadId | null,
): ComposerSubagentStripItem[] {
  const subagentByKey = new Map<string, WorkLogSubagent>();
  for (const entry of entries) {
    for (const subagent of entry.subagents ?? []) {
      const key = subagentKey(subagent);
      const previous = subagentByKey.get(key);
      subagentByKey.set(key, previous ? mergeSubagentSnapshots(previous, subagent) : subagent);
    }
  }
  return [...subagentByKey.entries()].map(([key, subagent]) =>
    toSubagentStripItem(key, subagent, backgroundedThreadIds, viewedThreadId),
  );
}

export function collectRunningSubagentStripItems(
  rows: ReadonlyArray<ComposerSubagentStripRow>,
): ComposerSubagentStripItem[] {
  return rows.filter(
    (row): row is ComposerSubagentStripItem => row.kind === "subagent" && row.isActive,
  );
}

export function collectForegroundRunningSubagentStripItems(
  rows: ReadonlyArray<ComposerSubagentStripRow>,
): ComposerSubagentStripItem[] {
  return collectRunningSubagentStripItems(rows).filter((row) => !row.isBackground);
}

const NO_BACKGROUNDED_THREAD_IDS: ReadonlySet<string> = new Set();
// One shared empty result keeps memoized consumers (and the Ctrl+B handler) stable on the no-subagent path.
const NO_STRIP_ROWS: ReadonlyArray<ComposerSubagentStripRow> = Object.freeze([]);

function withParentRow(
  items: ComposerSubagentStripItem[],
  parentRow: { threadId: ThreadId; label: string | null } | null | undefined,
): ReadonlyArray<ComposerSubagentStripRow> {
  if (items.length === 0) {
    return NO_STRIP_ROWS;
  }
  if (!parentRow) {
    return items;
  }
  return [
    {
      kind: "parent",
      key: `parent:${parentRow.threadId}`,
      threadId: parentRow.threadId,
      label: parentRow.label ?? t("chat:mainThread"),
    },
    ...items,
  ];
}

export function deriveComposerSubagentStripItems(input: {
  workEntries: ReadonlyArray<WorkLogEntry>;
  liveTurnId: TurnId | null;
  backgroundedProviderThreadIds?: ReadonlySet<string>;
  viewedThreadId?: ThreadId | null;
  parentRow?: { threadId: ThreadId; label: string | null } | null;
}): ReadonlyArray<ComposerSubagentStripRow> {
  const entriesWithSubagents = input.workEntries.filter(
    (entry) => (entry.subagents?.length ?? 0) > 0,
  );
  if (entriesWithSubagents.length === 0) {
    return NO_STRIP_ROWS;
  }

  const backgroundedThreadIds = input.backgroundedProviderThreadIds ?? NO_BACKGROUNDED_THREAD_IDS;
  const viewedThreadId = input.viewedThreadId ?? null;
  const liveTurnEntries = input.liveTurnId
    ? entriesWithSubagents.filter((entry) => entry.turnId === input.liveTurnId)
    : [];
  if (liveTurnEntries.length > 0) {
    const liveTurnProviderThreadIds = new Set(
      collectSubagentStripItems(liveTurnEntries, backgroundedThreadIds, viewedThreadId).map(
        (item) => item.providerThreadId,
      ),
    );
    const visibleItems = collectSubagentStripItems(
      entriesWithSubagents,
      backgroundedThreadIds,
      viewedThreadId,
    ).filter(
      (item) =>
        liveTurnProviderThreadIds.has(item.providerThreadId) ||
        item.statusKind === "running" ||
        item.statusKind === "queued",
    );
    return withParentRow(visibleItems, input.parentRow);
  }

  const items = collectSubagentStripItems(
    entriesWithSubagents,
    backgroundedThreadIds,
    viewedThreadId,
  );
  return items.some((item) => item.statusKind === "running" || item.statusKind === "queued")
    ? withParentRow(items, input.parentRow)
    : NO_STRIP_ROWS;
}

/**
 * Strip rows for threads an orchestrator created; settled children stay listed
 * with their outcome. Each row carries the worker's provider, catalog model
 * label and effort, so the row and its tooltip read like a subagent's.
 */
export function deriveOrchestratorChildStripItems(
  threads: ReadonlyArray<SidebarThreadSummary>,
  translate: typeof t = t,
): ComposerSubagentStripItem[] {
  return threads.map((thread) => {
    const isActive = isThreadActivelyWorking(thread);
    const isWaitingForApproval = thread.hasPendingApprovals;
    const rawStatus = thread.latestTurn?.state ?? thread.session?.status ?? null;
    const { provider, model } = thread.modelSelection;
    const modelLabel = formatSubagentModelLabel(model);
    const effortLabel = subagentEffortLabel(
      provider,
      model,
      resolvePromptEffortFromModelSelection(thread.modelSelection),
      translate,
    );
    return {
      kind: "subagent",
      key: `orchestrated:${thread.id}`,
      threadId: thread.id,
      providerThreadId: thread.id,
      primaryLabel: thread.title,
      fullLabel: thread.title,
      role: null,
      modelLabel: joinModelAndEffortLabels(modelLabel, effortLabel),
      provider,
      showProviderIcon: true,
      model: modelLabel,
      effortLabel,
      statusLabel: isWaitingForApproval
        ? translate("chat:orchestraWorker_waitingForApproval")
        : (humanizeSubagentStatus(rawStatus, isActive) ?? "Idle"),
      statusKind: normalizeSubagentStatusKind(rawStatus, isActive),
      isActive,
      isViewed: false,
      isBackground: false,
      ...(isWaitingForApproval ? { isWaitingForApproval: true } : {}),
      accentColor: "currentColor",
    };
  });
}
