import type {
  HubWorkRecord,
  OrchestrationThreadShell,
  ProjectManagedWorker,
} from "@synara/contracts";
import {
  canSessionAnswerPendingRequests,
  isThreadActivelyWorking,
} from "@synara/shared/groupThreadState";
import type { ProjectionThreadMessage } from "../persistence/Services/ProjectionThreadMessages";

export interface HubWorkLifecycleInput {
  readonly record: HubWorkRecord;
  readonly shell: OrchestrationThreadShell | null;
  readonly worker: ProjectManagedWorker | null;
  readonly hasPendingTurn: boolean;
  readonly admissionMessage: Pick<ProjectionThreadMessage, "startsNewTurn" | "turnId"> | null;
  /** Text of the latest turn's final assistant message, when the caller could read it. */
  readonly finalAssistantText?: string | null;
}

const RESULT_SUMMARY_LIMIT = 4_000;

function hasLiveWork(shell: OrchestrationThreadShell): boolean {
  return (
    isThreadActivelyWorking(shell) ||
    shell.session?.status === "starting" ||
    (shell.latestTurn?.state === "running" &&
      !["stopped", "error", "interrupted"].includes(shell.session?.status ?? "idle"))
  );
}

function admissionHasSettled(input: HubWorkLifecycleInput): boolean {
  const { record, shell, admissionMessage } = input;
  if (!record.admittedAt || !shell) return false;
  const terminalSession =
    shell.session &&
    ["error", "stopped", "interrupted"].includes(shell.session.status) &&
    shell.session.updatedAt >= record.admittedAt;
  const steeredTurn =
    admissionMessage?.startsNewTurn === false &&
    shell.latestTurn?.completedAt &&
    shell.latestTurn.completedAt >= record.admittedAt &&
    (admissionMessage.turnId === null || admissionMessage.turnId === shell.latestTurn.turnId);
  return Boolean(terminalSession || steeredTurn);
}

/**
 * A turn that ended cleanly counts as the worker's finished work when it belongs to the
 * work being tracked: an admitted follow-up only owns turns that began or ended after the
 * admission, so an older completed turn never finishes a follow-up that has not run yet.
 */
function latestTurnOwnedByWork(input: HubWorkLifecycleInput): boolean {
  const { record, shell } = input;
  const turn = shell?.latestTurn;
  if (!turn) return false;
  if (record.admittedAt === null) return true;
  return (
    turn.requestedAt >= record.admittedAt ||
    (turn.completedAt !== null && turn.completedAt >= record.admittedAt)
  );
}

function latestTurnFinishedWork(input: HubWorkLifecycleInput): boolean {
  return input.shell?.latestTurn?.state === "completed" && latestTurnOwnedByWork(input);
}

/** The worker filed a structured result during the latest turn. */
function reportedDuringLatestTurn(input: HubWorkLifecycleInput): boolean {
  const { shell, worker } = input;
  return Boolean(
    worker?.resultAt && shell?.latestTurn && worker.resultAt >= shell.latestTurn.requestedAt,
  );
}

const INTERRUPTED_WITHOUT_RESULT =
  "The worker's turn was interrupted before it reported a result (stopped, lost its session, or stalled).";

function completedUpdate(input: HubWorkLifecycleInput): Partial<HubWorkRecord> {
  const { record, shell, worker } = input;
  const reported =
    worker?.resultAt && shell?.latestTurn && worker.resultAt >= shell.latestTurn.requestedAt
      ? worker.resultSummary
      : null;
  const resultSummary =
    reported?.slice(0, RESULT_SUMMARY_LIMIT) ??
    input.finalAssistantText?.trim().slice(0, RESULT_SUMMARY_LIMIT) ??
    record.resultSummary ??
    null;
  return { state: "completed", resultSummary: resultSummary || null };
}

export function resolveHubWorkLifecycle(
  input: HubWorkLifecycleInput,
): Partial<HubWorkRecord> | null {
  const { record, shell, worker, hasPendingTurn } = input;
  const waiting =
    shell &&
    (shell.hasPendingApprovals || shell.hasPendingUserInput) &&
    canSessionAnswerPendingRequests(shell.session);
  const busy =
    shell && shell.archivedAt === null && (hasPendingTurn || waiting || hasLiveWork(shell));
  // Cancelling the delegated task does not prevent a person from reopening its thread.
  if (record.state === "cancelled") return { state: "cancelled", slotHeld: Boolean(busy) };
  // Cleanup (a deleted or archived worker thread) ends unfinished work, never finished work.
  if (!shell)
    return record.state === "completed"
      ? { state: "completed", slotHeld: false }
      : { state: "failed", slotHeld: false };
  if (shell.archivedAt !== null) {
    if (record.state === "completed" || record.state === "failed")
      return { state: record.state, slotHeld: false };
    if (latestTurnFinishedWork(input) && !worker?.needsYou)
      return { ...completedUpdate(input), slotHeld: false };
    return { state: "cancelled", slotHeld: false };
  }
  if (hasPendingTurn) return { state: "working", slotHeld: true };
  if (waiting) return { state: "waiting", slotHeld: true };
  if (hasLiveWork(shell))
    return { state: worker?.needsYou ? "waiting" : "working", slotHeld: true };
  if (
    record.slotHeld &&
    record.admittedAt &&
    (!shell.latestTurn || shell.latestTurn.requestedAt < record.admittedAt) &&
    !admissionHasSettled(input)
  )
    return null;
  const update: Partial<HubWorkRecord> = {
    slotHeld: false,
    admittedAt: null,
    admissionCommandId: null,
    admissionMessageId: null,
    admissionPreviousState: null,
    admissionPreviousSlotHeld: false,
  };
  if (worker?.needsYou) return { ...update, state: "waiting" };
  if (shell.session?.status === "error" || shell.latestTurn?.state === "error")
    return { ...update, state: "failed" };
  // The turn ended without error and nothing is waiting on a person: the work is done,
  // whether or not the worker also filed a structured report. A completed item stays
  // open for follow-ups (admission accepts it) but is no longer reported as idle.
  if (latestTurnFinishedWork(input)) return { ...update, ...completedUpdate(input) };
  // An interrupted turn (a stop, a lost session, a stalled provider) ended the work.
  // Without a filed result it failed: reporting it as idle kept it counted as
  // unfinished work nobody would ever pick up. A follow-up can still reopen it.
  if (shell.latestTurn?.state === "interrupted" && latestTurnOwnedByWork(input)) {
    return reportedDuringLatestTurn(input)
      ? { ...update, ...completedUpdate(input) }
      : { ...update, state: "failed", resultSummary: INTERRUPTED_WITHOUT_RESULT };
  }
  return { ...update, state: "idle" };
}
