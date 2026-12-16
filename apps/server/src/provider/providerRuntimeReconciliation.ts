import {
  TurnId,
  type OrchestrationSession,
  type OrchestrationThreadShell,
  type ProviderSession,
  type ThreadId,
} from "@synara/contracts";
import { nonEmptyTrimmed } from "@synara/shared/text";

import type { ProviderRuntimeEventPumpHealth } from "./Services/ProviderService.ts";
import type { ProviderRuntimeBinding } from "./Services/ProviderSessionDirectory.ts";

export const DEFAULT_RUNTIME_RECONCILIATION_STALE_AFTER_MS = 15_000;

export const RUNTIME_RECONCILIATION_MAX_TURN_AGE_MS = 45 * 60_000;

export const RUNTIME_RECONCILIATION_MAX_STALLED_START_AGE_MS = 10 * 60_000;

export type ProviderRuntimeReconciliationPlan =
  | {
      readonly action: "align-running-turn";
      readonly threadId: ThreadId;
      readonly provider: ProviderRuntimeBinding["provider"];
      readonly projectedTurnId: TurnId | null;
      readonly runtimeTurnId: TurnId;
      readonly reason: string;
    }
  | {
      readonly action: "settle-interrupted";
      readonly threadId: ThreadId;
      readonly provider: ProviderRuntimeBinding["provider"];
      readonly projectedTurnId: TurnId | null;
      readonly runtimeTurnId: null;
      readonly reason: string;
    }
  | {
      readonly action: "settle-terminal-projection";
      readonly threadId: ThreadId;
      readonly provider: ProviderRuntimeBinding["provider"];
      readonly projectedTurnId: TurnId;
      readonly runtimeTurnId: null;
      readonly terminalSession: TerminalProjectedSession;
      readonly reason: string;
    }
  | {
      readonly action: "settle-error";
      readonly threadId: ThreadId;
      readonly provider: ProviderRuntimeBinding["provider"];
      readonly projectedTurnId: TurnId;
      readonly runtimeTurnId: null;
      readonly errorMessage: string;
      readonly reason: string;
    };

type TerminalProjectedSession = Omit<OrchestrationSession, "status"> & {
  readonly status: "ready" | "interrupted" | "stopped" | "error";
};

/** A blank id means no turn; TurnId's schema rejects empty strings, and planner inputs are built with makeUnsafe, never re-decoded. */
function turnIdOrNull(value: TurnId | string | null | undefined): TurnId | null {
  const trimmed = nonEmptyTrimmed(value ?? undefined);
  return trimmed === undefined ? null : TurnId.makeUnsafe(trimmed);
}

function terminalProjectedSession(
  thread: OrchestrationThreadShell,
): TerminalProjectedSession | null {
  const session = thread.session;
  if (session === null) return null;

  switch (session.status) {
    case "ready":
    case "interrupted":
    case "stopped":
    case "error":
      // Copied into thread.session.set, so it must satisfy OrchestrationSession even when the persisted row does not.
      return {
        ...session,
        status: session.status,
        providerName: nonEmptyTrimmed(session.providerName ?? undefined) ?? null,
        lastError: nonEmptyTrimmed(session.lastError ?? undefined) ?? null,
        activeTurnId: turnIdOrNull(session.activeTurnId),
      };
    case "idle":
    case "starting":
    case "running":
      return null;
  }
}

function projectedInFlightTurnId(thread: OrchestrationThreadShell): TurnId | null {
  const session = thread.session;
  // A queued start has no provider turn yet; falling back to latestTurn could attach the request to an older turn.
  if (
    session?.status === "starting" &&
    turnIdOrNull(session.activeTurnId) === null &&
    thread.latestTurn?.state !== "running"
  ) {
    return null;
  }
  return (
    turnIdOrNull(session?.activeTurnId) ??
    (thread.latestTurn?.state === "running" ? turnIdOrNull(thread.latestTurn.turnId) : null)
  );
}

export function projectedLifecycleAgeMs(thread: OrchestrationThreadShell, nowMs: number): number {
  // Tool lifecycle and buffered output advance the runtime activity fields
  // without necessarily appending a visible message or moving lifecycle time.
  // Their observed activity must receive the same ingestion grace period.
  let observedAt = Number.NEGATIVE_INFINITY;
  for (const value of [
    thread.updatedAt,
    thread.session?.updatedAt,
    thread.session?.lastActivityAt,
    thread.session?.lastProgressAt,
  ]) {
    if (value == null) continue;
    const timestamp = Date.parse(value);
    if (Number.isFinite(timestamp)) observedAt = Math.max(observedAt, timestamp);
  }
  return Number.isFinite(observedAt) ? Math.max(0, nowMs - observedAt) : Number.POSITIVE_INFINITY;
}

function threadActivityAgeMs(thread: OrchestrationThreadShell, nowMs: number): number {
  const observedAt = Date.parse(thread.updatedAt);
  return Number.isFinite(observedAt) ? Math.max(0, nowMs - observedAt) : Number.POSITIVE_INFINITY;
}

function pumpDetail(
  provider: ProviderRuntimeBinding["provider"],
  healthByProvider: ReadonlyMap<ProviderRuntimeBinding["provider"], ProviderRuntimeEventPumpHealth>,
): string {
  const health = healthByProvider.get(provider);
  if (!health || health.status === "healthy") return "";
  return ` The ${provider} runtime-event pump is ${health.status}.`;
}

function bindingLastError(binding: ProviderRuntimeBinding | undefined): string | null {
  const payload = binding?.runtimePayload;
  if (typeof payload !== "object" || payload === null || !("lastError" in payload)) {
    return null;
  }
  const lastError = payload.lastError;
  return typeof lastError === "string" ? (nonEmptyTrimmed(lastError) ?? null) : null;
}

export function bindingActiveTurnId(binding: ProviderRuntimeBinding | undefined): string | null {
  if (binding === undefined) return null;
  const payload = binding.runtimePayload;
  if (typeof payload !== "object" || payload === null || !("activeTurnId" in payload)) {
    return null;
  }
  return typeof payload.activeTurnId === "string" ? turnIdOrNull(payload.activeTurnId) : null;
}

export function planProviderRuntimeReconciliation(input: {
  readonly threads: ReadonlyArray<OrchestrationThreadShell>;
  readonly bindings: ReadonlyArray<ProviderRuntimeBinding>;
  readonly liveSessions: ReadonlyArray<ProviderSession>;
  readonly pumpHealth: ReadonlyArray<ProviderRuntimeEventPumpHealth>;
  // Candidate threads whose runtime journal rows have not been ingested. Only
  // their projections are blind; unrelated threads can still be reconciled.
  readonly runtimeJournalLaggingThreadIds?: ReadonlyArray<ThreadId>;
  readonly nowMs: number;
  readonly staleAfterMs?: number;
  readonly maxTurnAgeMs?: number;
  readonly maxStalledStartAgeMs?: number;
}): ReadonlyArray<ProviderRuntimeReconciliationPlan> {
  const staleAfterMs = Math.max(
    1,
    input.staleAfterMs ?? DEFAULT_RUNTIME_RECONCILIATION_STALE_AFTER_MS,
  );
  const maxTurnAgeMs = Math.max(
    staleAfterMs,
    input.maxTurnAgeMs ?? RUNTIME_RECONCILIATION_MAX_TURN_AGE_MS,
  );
  const maxStalledStartAgeMs = Math.max(
    staleAfterMs,
    input.maxStalledStartAgeMs ?? RUNTIME_RECONCILIATION_MAX_STALLED_START_AGE_MS,
  );
  const bindingByThreadId = new Map(input.bindings.map((binding) => [binding.threadId, binding]));
  const liveSessionByThreadId = new Map(
    input.liveSessions.map((session) => [session.threadId, session]),
  );
  const healthByProvider = new Map<
    ProviderRuntimeBinding["provider"],
    ProviderRuntimeEventPumpHealth
  >(input.pumpHealth.map((health) => [health.provider, health]));
  const runtimeJournalLaggingThreadIds = new Set(input.runtimeJournalLaggingThreadIds);
  const plans: ProviderRuntimeReconciliationPlan[] = [];

  for (const thread of input.threads) {
    const lifecycleAgeMs = projectedLifecycleAgeMs(thread, input.nowMs);
    if (lifecycleAgeMs < staleAfterMs) continue;

    const binding = bindingByThreadId.get(thread.id);
    const liveSession = liveSessionByThreadId.get(thread.id);
    // The binding row can be gone (a stop, a crashed start), exactly the thread likeliest to be stuck, so fall back to the thread's provider.
    const provider = binding?.provider ?? thread.modelSelection.provider;
    const detail = pumpDetail(provider, healthByProvider);
    const abandoned = lifecycleAgeMs >= maxTurnAgeMs;
    const abandonedDetail = ` Nothing has progressed on this thread for over ${Math.round(maxTurnAgeMs / 60_000)} minutes.${detail}`;
    const stalledStartDetail = ` The provider start has been stranded with no turn for over ${Math.round(maxStalledStartAgeMs / 60_000)} minutes.${detail}`;

    if (!binding && !abandoned) continue;

    const projectedTurnId = projectedInFlightTurnId(thread);
    const liveTurnId = turnIdOrNull(liveSession?.activeTurnId);

    // A time limit cannot revoke a live turn's ownership: it clears binding and MCP write authority while the provider keeps executing.
    if (liveSession?.status === "running" && liveTurnId !== null) {
      if (
        thread.latestTurn?.turnId === liveTurnId &&
        (thread.latestTurn.state === "completed" || thread.latestTurn.state === "error")
      )
        continue;
      if (
        liveTurnId === projectedTurnId &&
        thread.session?.status === "running" &&
        thread.latestTurn?.turnId === liveTurnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null
      )
        continue;
      plans.push({
        action: "align-running-turn",
        threadId: thread.id,
        provider,
        projectedTurnId,
        runtimeTurnId: liveTurnId,
        reason:
          `The live provider owns turn '${liveTurnId}', while the projection still points to ` +
          `'${projectedTurnId ?? "none"}'.${detail}`,
      });
      continue;
    }

    // Every plan below settles the projection on the absence of runtime
    // evidence. A pump that is not healthy means this planner is blind: a
    // quiet projection and a settled-looking live session are exactly what a
    // stalled event stream produces for a turn that is in fact progressing.
    // Passage of time does not restore observation: never settle on evidence
    // the process admits it cannot observe.
    const pumpHealth = healthByProvider.get(provider);
    if (pumpHealth !== undefined && pumpHealth.status !== "healthy") continue;
    // The same blindness applies one stage later: rows persisted to the
    // runtime journal but not yet ingested mean the projection's staleness is
    // manufactured, not evidence. A completed turn whose terminal events are
    // still queued would otherwise be "recovered" as interrupted.
    if (runtimeJournalLaggingThreadIds.has(thread.id)) continue;

    if (liveSession?.status === "connecting" && !abandoned) continue;

    if (projectedTurnId === null) {
      const session = thread.session;
      if (session === null) continue;
      if (session.status !== "starting" && session.status !== "running") continue;
      const stalledStart =
        lifecycleAgeMs >= maxStalledStartAgeMs &&
        threadActivityAgeMs(thread, input.nowMs) >= maxStalledStartAgeMs;
      if (!abandoned && !stalledStart) continue;
      plans.push({
        action: "settle-interrupted",
        threadId: thread.id,
        provider,
        projectedTurnId: null,
        runtimeTurnId: null,
        reason: `The session is stuck in '${session.status}' with no provider turn to settle.${abandoned ? abandonedDetail : stalledStartDetail}`,
      });
      continue;
    }

    const liveSessionSettled =
      liveSession !== undefined &&
      (liveSession.status === "ready" ||
        liveSession.status === "closed" ||
        liveSession.status === "error");
    const missingLiveSession = liveSession === undefined;
    const bindingSettled =
      missingLiveSession &&
      binding !== undefined &&
      (binding.status === "stopped" || binding.status === "error");

    if (!liveSessionSettled && !missingLiveSession && !bindingSettled && !abandoned) continue;

    if (liveSession?.status === "error" || (missingLiveSession && binding?.status === "error")) {
      const errorTurnId =
        liveSession?.status === "error"
          ? turnIdOrNull(liveSession.activeTurnId)
          : bindingActiveTurnId(binding);
      if (errorTurnId !== projectedTurnId) {
        plans.push({
          action: "settle-interrupted",
          threadId: thread.id,
          provider,
          projectedTurnId,
          runtimeTurnId: null,
          reason:
            `The provider reported an error for turn '${errorTurnId ?? "unknown"}', which cannot ` +
            `be safely attributed to projected turn '${projectedTurnId}'.${detail}`,
        });
        continue;
      }
      const errorMessage =
        nonEmptyTrimmed(liveSession?.lastError) ??
        bindingLastError(binding) ??
        "Provider runtime reported an error while reconciling a stale turn.";
      plans.push({
        action: "settle-error",
        threadId: thread.id,
        provider,
        projectedTurnId,
        runtimeTurnId: null,
        errorMessage,
        reason:
          liveSession?.status === "error"
            ? `The live provider session failed while the projection still had running turn '${projectedTurnId}'.${detail}`
            : `The durable provider binding failed while the projection still had running turn '${projectedTurnId}'.${detail}`,
      });
      continue;
    }

    const settledEvidenceDetail = liveSessionSettled
      ? `The live provider session is '${liveSession.status}'`
      : bindingSettled && binding !== undefined
        ? `The durable provider binding is '${binding.status}'`
        : missingLiveSession
          ? "The provider Adapter no longer owns a live session"
          : `The provider session is '${liveSession?.status ?? "unknown"}' but made no progress`;

    const terminalSession = terminalProjectedSession(thread);
    if (terminalSession !== null) {
      plans.push({
        action: "settle-terminal-projection",
        threadId: thread.id,
        provider,
        projectedTurnId,
        runtimeTurnId: null,
        terminalSession,
        reason: `${settledEvidenceDetail}, but terminal projection '${terminalSession.status}' still has a running turn.${liveSessionSettled || bindingSettled || missingLiveSession ? detail : abandonedDetail}`,
      });
      continue;
    }

    plans.push({
      action: "settle-interrupted",
      threadId: thread.id,
      provider,
      projectedTurnId,
      runtimeTurnId: null,
      reason: `${settledEvidenceDetail}, but the projection is still running.${liveSessionSettled || bindingSettled || missingLiveSession ? detail : abandonedDetail}`,
    });
  }

  return plans;
}
