/**
 * startupTurnReconciliation - heal restart-orphaned turns at server boot.
 *
 * Provider runtimes (Codex app-server, ACP children, etc.) are purely
 * in-memory: every one of them dies with the server process. A turn only
 * leaves the "running" state when its runtime emits a terminal event, so any
 * turn that was still in flight when the process exited has no surviving runtime
 * to ever complete it. After a restart its persisted projection rows still say
 * `session.status = "running"` / `activeTurnId != null` / `latestTurn = running`,
 * and the UI shows "Working" forever (observed in the wild as multi-hour stuck
 * turns).
 *
 * `projectionPipeline.bootstrap` faithfully replays the event log into the
 * projection tables, so it restores that stale "running" state verbatim — it is
 * not its job to second-guess history. This module runs once, immediately after
 * bootstrap and before the server starts accepting client commands, and emits
 * stale pending-request failure activities, a `thread.message.assistant.complete`
 * for every assistant message the dead runtime left streaming (keeping the text
 * already persisted), plus a terminal
 * `thread.session.set { status: "interrupted", activeTurnId: null }` for each
 * orphaned thread. That reuses the normal event-sourced path: activity handlers
 * resolve dead approval/user-input requests, and the projection's session-set
 * handler closes the newest still-open turn (`finalizeTurnStateFromSessionStatus`
 * → "interrupted", with `completedAt`), so the UI clears blocked composers and
 * spinners instead of hanging.
 *
 * The runtime idle watchdog (AcpTurnIdleWatchdog) only protects turns started in
 * the *current* process; this is its restart-time counterpart for turns
 * orphaned by a process boundary the watchdog never saw. The same argument
 * applies to unresolved approval/user-input interactions, whose answer callback
 * is equally in-memory: their durable rows are settled here too, which is the
 * boot-time counterpart to the turn/session-scoped settlement in
 * `Layers/ProviderRuntimeIngestion.ts` (that one reacts to runtime events, and a
 * hard-killed process emits none).
 *
 * @module startupTurnReconciliation
 */
import type {
  OrchestrationCommand,
  ModelSelection,
  OrchestrationMessage,
  OrchestrationPendingInteraction,
  OrchestrationThreadActivity,
  OrchestrationSession,
  RuntimeMode,
  ThreadCreationSource,
  ThreadId,
  TurnId,
} from "@synara/contracts";
import { CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND, CommandId, EventId } from "@synara/contracts";
import {
  derivePendingThreadRequestIds,
  type PendingThreadRequestKind,
} from "@synara/shared/threadSummary";
import { Array as Arr, Effect, Option } from "effect";
import type { ProjectionPendingInteraction } from "../persistence/Services/ProjectionPendingInteractions.ts";
import { ProjectionPendingInteractionRepository } from "../persistence/Services/ProjectionPendingInteractions.ts";
import { ProviderSessionRuntimeRepository } from "../persistence/Services/ProviderSessionRuntime.ts";
import { threadHasCheckpointRevertInProgress, threadHasInFlightTurn } from "./commandInvariants.ts";
import {
  buildStalePendingRequestSettlementCommand,
  isUnsettledPendingInteraction,
  pendingInteractionRequestKind,
  type ThreadActivityAppendCommand,
} from "./stalePendingInteractions.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import { holdRestartContinuations } from "./restartContinuationHolds.ts";
import { reportReliabilityIssue } from "../reliability";

const TASK_DISCOVERY_THREAD_BATCH_SIZE = 100;

type ThreadSessionSetCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.session.set" }
>;
type AssistantMessageCompleteCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.message.assistant.complete" }
>;
type RestartReconciliationCommand =
  | ThreadSessionSetCommand
  | ThreadActivityAppendCommand
  | AssistantMessageCompleteCommand;

export type ReconcilablePendingInteraction = Pick<
  ProjectionPendingInteraction,
  "threadId" | "interactionKind" | "requestId" | "status"
>;

export interface ReconcilableThread {
  readonly id: ThreadId;
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection?: ModelSelection;
  readonly creationSource?: ThreadCreationSource | null | undefined;
  readonly session: OrchestrationSession | null;
  readonly latestTurn: { readonly state: "running" | "interrupted" | "completed" | "error" } | null;
  readonly activities?: ReadonlyArray<
    Pick<OrchestrationThreadActivity, "createdAt" | "id" | "kind" | "payload" | "sequence"> &
      Partial<Pick<OrchestrationThreadActivity, "turnId" | "sequenceSource">>
  >;
  readonly messages?: ReadonlyArray<
    Pick<OrchestrationMessage, "id" | "role" | "streaming" | "turnId">
  >;
  readonly pendingInteractions?:
    | ReadonlyArray<
        Pick<
          OrchestrationPendingInteraction,
          "interactionKind" | "requestId" | "lifecycleGeneration" | "status" | "createdAt"
        >
      >
    | undefined;
}

function needsRestartReconciliation(thread: ReconcilableThread): boolean {
  return threadHasInFlightTurn(thread) || hasDanglingActiveTurn(thread);
}

/** A terminal session still naming an active turn keeps the composer blocked and Stop armed with nothing to stop. */
function hasDanglingActiveTurn(thread: ReconcilableThread): boolean {
  return thread.session?.activeTurnId != null && !threadHasInFlightTurn(thread);
}

/** Union timeline activities and durable rows, since a row can outlive its timeline evidence; timeline commands win on collision. */
function planStalePendingRequestCommands(input: {
  readonly thread: ReconcilableThread;
  readonly pendingInteractions: ReadonlyArray<ReconcilablePendingInteraction>;
  readonly now: string;
}): ReadonlyArray<ThreadActivityAppendCommand> {
  const commands: ThreadActivityAppendCommand[] = [];
  // A question outlives its callback as a new user message. Native subagent
  // threads take no direct messages, so their questions expire like approvals.
  const answerByMessage =
    input.thread.creationSource !== "provider_native" && !input.thread.id.startsWith("subagent:");
  if (input.thread.pendingInteractions !== undefined) {
    for (const interaction of input.thread.pendingInteractions) {
      // A restart loses every live callback, so pending, responding, retryable and legacy uncertain rows are all unanswerable.
      if (!isUnsettledPendingInteraction(interaction)) {
        continue;
      }
      commands.push(
        buildStalePendingRequestCommand({
          threadId: input.thread.id,
          now: input.now,
          requestKind: interaction.interactionKind === "approval" ? "approval" : "user-input",
          answerByMessage,
          requestId: interaction.requestId,
          ...(interaction.lifecycleGeneration !== null
            ? { lifecycleGeneration: interaction.lifecycleGeneration }
            : {}),
        }),
      );
    }
    return commands;
  }

  const pendingRequestIds = derivePendingThreadRequestIds({
    activities: input.thread.activities ?? [],
  });
  const plannedRequests = new Set<string>();
  const planRequest = (requestKind: PendingThreadRequestKind, requestId: string) => {
    const requestKey = `${requestKind}:${requestId}`;
    if (plannedRequests.has(requestKey)) {
      return;
    }
    plannedRequests.add(requestKey);
    commands.push(
      buildStalePendingRequestCommand({
        threadId: input.thread.id,
        now: input.now,
        requestKind,
        answerByMessage,
        requestId,
      }),
    );
  };

  for (const requestId of pendingRequestIds.approvalRequestIds) {
    planRequest("approval", requestId);
  }

  for (const requestId of pendingRequestIds.userInputRequestIds) {
    planRequest("user-input", requestId);
  }

  for (const row of input.pendingInteractions) {
    if (row.threadId !== input.thread.id || !isUnsettledPendingInteraction(row)) {
      continue;
    }
    planRequest(pendingInteractionRequestKind(row.interactionKind), row.requestId);
  }

  return commands;
}

function planStaleCheckpointRevertCommand(input: {
  readonly thread: ReconcilableThread;
  readonly now: string;
}): ThreadActivityAppendCommand | null {
  if (!threadHasCheckpointRevertInProgress({ activities: input.thread.activities ?? [] })) {
    return null;
  }
  const commandKey = `restart-reconcile-checkpoint-revert:${input.thread.id}:${input.now}`;
  return {
    type: "thread.activity.append",
    commandId: CommandId.makeUnsafe(commandKey),
    threadId: input.thread.id,
    activity: {
      id: EventId.makeUnsafe(commandKey),
      tone: "error",
      kind: CHECKPOINT_REVERT_FAILED_ACTIVITY_KIND,
      summary: "Checkpoint revert failed",
      payload: { detail: "Checkpoint revert was interrupted by a server restart." },
      turnId: null,
      createdAt: input.now,
    },
    createdAt: input.now,
  };
}

/** Only live ingestion completes assistant messages, so an orphaned partial answer would stay streaming forever; persisted text is kept. */
function planStreamingMessageFinalizeCommands(input: {
  readonly thread: ReconcilableThread;
  readonly now: string;
}): ReadonlyArray<AssistantMessageCompleteCommand> {
  return (input.thread.messages ?? [])
    .filter((message) => message.role === "assistant" && message.streaming)
    .map((message) => ({
      type: "thread.message.assistant.complete",
      commandId: CommandId.makeUnsafe(
        `restart-reconcile-message:${input.thread.id}:${message.id}:${input.now}`,
      ),
      threadId: input.thread.id,
      messageId: message.id,
      ...(message.turnId !== null ? { turnId: message.turnId } : {}),
      createdAt: input.now,
    }));
}

export interface RestartOrphanedTask {
  readonly taskId: string;
  readonly toolUseId?: string;
  readonly workflowTaskId?: string;
  readonly turnId: TurnId | null;
}

interface OpenTask {
  startedAt: string;
  turnId: TurnId | null;
  toolUseId?: string;
  workflowTaskId?: string;
}

function taskPayloadRecord(payload: unknown): Record<string, unknown> | null {
  return payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

function taskPayloadString(record: Record<string, unknown> | null, key: string) {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function taskActivityLifecycleRank(kind: string): number {
  if (kind === "task.started") return 0;
  return kind === "task.completed" ? 2 : 1;
}

function compareReconcilableActivities(
  left: NonNullable<ReconcilableThread["activities"]>[number],
  right: NonNullable<ReconcilableThread["activities"]>[number],
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }
  const createdAtComparison = left.createdAt.localeCompare(right.createdAt);
  if (createdAtComparison !== 0) return createdAtComparison;
  const rankComparison =
    taskActivityLifecycleRank(left.kind) - taskActivityLifecycleRank(right.kind);
  if (rankComparison !== 0) return rankComparison;
  return String(left.id).localeCompare(String(right.id));
}

function mergeActivitiesWithFullTaskHistory(
  detailActivities: NonNullable<ReconcilableThread["activities"]>,
  fullTaskActivities: NonNullable<ReconcilableThread["activities"]>,
): NonNullable<ReconcilableThread["activities"]> {
  if (fullTaskActivities.length === 0) {
    return detailActivities;
  }
  const seenIds = new Set(detailActivities.map((activity) => activity.id));
  const missing = fullTaskActivities.filter((activity) => !seenIds.has(activity.id));
  if (missing.length === 0) {
    return detailActivities;
  }
  return [...detailActivities, ...missing].toSorted(compareReconcilableActivities);
}

/** Runtimes live in-process, so tasks started before this process cannot still run; mirrors the client's open and close rules. */
export function findRestartOrphanedTasks(
  activities: NonNullable<ReconcilableThread["activities"]>,
  startedBefore: string,
): ReadonlyArray<RestartOrphanedTask> {
  const open = new Map<string, OpenTask>();
  const openIfUnknown = (taskId: string, activity: (typeof activities)[number]) => {
    if (!open.has(taskId)) {
      open.set(taskId, { startedAt: activity.createdAt, turnId: activity.turnId ?? null });
    }
  };
  for (const activity of activities) {
    const payload = taskPayloadRecord(activity.payload);
    if (activity.kind === "runtime.warning") {
      if (payload?.nativeEventType !== "background_tasks_changed") continue;
      const tasks = taskPayloadRecord(payload.data)?.tasks;
      if (!Array.isArray(tasks)) continue;
      for (const task of tasks) {
        const taskId = taskPayloadString(taskPayloadRecord(task), "task_id");
        if (taskId) openIfUnknown(taskId, activity);
      }
      continue;
    }
    const taskId = taskPayloadString(payload, "taskId");
    if (!taskId) continue;
    switch (activity.kind) {
      case "task.started": {
        const toolUseId = taskPayloadString(payload, "toolUseId");
        const workflowTaskId = taskPayloadString(payload, "workflowTaskId");
        open.set(taskId, {
          startedAt: activity.createdAt,
          turnId: activity.turnId ?? null,
          ...(toolUseId ? { toolUseId } : {}),
          ...(workflowTaskId ? { workflowTaskId } : {}),
        });
        break;
      }
      case "task.completed":
        open.delete(taskId);
        break;
      case "task.updated": {
        const status = taskPayloadString(payload, "status");
        if (
          status === "completed" ||
          status === "failed" ||
          status === "killed" ||
          status === "paused"
        ) {
          open.delete(taskId);
        } else if (payload?.isBackgrounded === true) {
          openIfUnknown(taskId, activity);
        }
        break;
      }
    }
  }
  const orphaned: RestartOrphanedTask[] = [];
  for (const [taskId, task] of open) {
    if (task.startedAt >= startedBefore) continue;
    const { startedAt: _startedAt, ...retired } = task;
    orphaned.push({ taskId, ...retired });
  }
  return orphaned;
}

function planOrphanedTaskCommands(input: {
  readonly thread: ReconcilableThread;
  readonly startedBefore: string;
  readonly now: string;
}): ReadonlyArray<ThreadActivityAppendCommand> {
  const activities = input.thread.activities ?? [];
  // An orchestration counter can be lower than the start's provider sequence and reopen the task; continue the provider sequence.
  let lastProviderSequence: number | undefined;
  for (const activity of activities) {
    if (activity.sequence === undefined || activity.sequenceSource === "orchestration") continue;
    lastProviderSequence = Math.max(lastProviderSequence ?? 0, activity.sequence);
  }
  return findRestartOrphanedTasks(activities, input.startedBefore).map((task, index) => {
    const commandKey = `restart-reconcile-task:${input.thread.id}:${task.taskId}:${input.now}`;
    return {
      type: "thread.activity.append",
      commandId: CommandId.makeUnsafe(commandKey),
      threadId: input.thread.id,
      activity: {
        id: EventId.makeUnsafe(commandKey),
        tone: "info",
        kind: "task.completed",
        summary: "Task stopped",
        payload: {
          taskId: task.taskId,
          status: "stopped",
          ...((input.thread.session?.providerName ?? input.thread.modelSelection?.provider) ===
          "devin"
            ? { awaitingProviderConfirmation: true }
            : {}),
          ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
          ...(task.workflowTaskId ? { workflowTaskId: task.workflowTaskId } : {}),
        },
        turnId: task.turnId,
        ...(lastProviderSequence !== undefined
          ? { sequence: lastProviderSequence + 1 + index }
          : {}),
        createdAt: input.now,
      },
      createdAt: input.now,
    };
  });
}

function buildStalePendingRequestCommand(input: {
  readonly threadId: ThreadId;
  readonly now: string;
  readonly requestKind: PendingThreadRequestKind;
  readonly answerByMessage: boolean;
  readonly requestId: string;
  readonly lifecycleGeneration?: string;
}): ThreadActivityAppendCommand {
  const commandKey = [
    "restart-reconcile",
    input.threadId,
    input.requestKind,
    input.requestId,
    input.now,
  ].join(":");
  return buildStalePendingRequestSettlementCommand({
    threadId: input.threadId,
    commandId: CommandId.makeUnsafe(commandKey),
    requestKind: input.requestKind,
    answerByMessage: input.answerByMessage && input.requestKind === "user-input",
    requestId: input.requestId,
    ...(input.lifecycleGeneration !== undefined
      ? { lifecycleGeneration: input.lifecycleGeneration }
      : {}),
    now: input.now,
  });
}

export function planRestartTurnReconciliation(input: {
  readonly threads: ReadonlyArray<ReconcilableThread>;
  readonly pendingInteractions?: ReadonlyArray<ReconcilablePendingInteraction>;
  readonly now: string;
  readonly retireTasksStartedBefore?: string;
}): ReadonlyArray<RestartReconciliationCommand> {
  const pendingInteractions = input.pendingInteractions ?? [];
  const pendingByThread = new Map<string, ReconcilablePendingInteraction[]>();
  for (const row of pendingInteractions) {
    const rows = pendingByThread.get(row.threadId) ?? [];
    rows.push(row);
    pendingByThread.set(row.threadId, rows);
  }
  const commands: RestartReconciliationCommand[] = [];
  for (const thread of input.threads) {
    const hasInFlightTurn = threadHasInFlightTurn(thread);
    commands.push(
      ...planStalePendingRequestCommands({
        thread,
        pendingInteractions: pendingByThread.get(thread.id) ?? [],
        now: input.now,
      }),
    );
    const staleCheckpointRevertCommand = planStaleCheckpointRevertCommand({
      thread,
      now: input.now,
    });
    if (staleCheckpointRevertCommand !== null) {
      commands.push(staleCheckpointRevertCommand);
    }
    if (input.retireTasksStartedBefore !== undefined) {
      commands.push(
        ...planOrphanedTaskCommands({
          thread,
          startedBefore: input.retireTasksStartedBefore,
          now: input.now,
        }),
      );
    }
    if (!hasInFlightTurn && !hasDanglingActiveTurn(thread)) {
      continue;
    }
    commands.push(...planStreamingMessageFinalizeCommands({ thread, now: input.now }));
    if (!hasInFlightTurn) {
      commands.push({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe(`restart-reconcile-active-turn:${thread.id}:${input.now}`),
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: thread.session?.status ?? "interrupted",
          providerName: thread.session?.providerName ?? null,
          runtimeMode: thread.session?.runtimeMode ?? thread.runtimeMode,
          activeTurnId: null,
          lastError: thread.session?.lastError ?? null,
          updatedAt: input.now,
        },
        createdAt: input.now,
      });
      continue;
    }
    commands.push({
      type: "thread.session.set",
      commandId: CommandId.makeUnsafe(`restart-reconcile:${thread.id}:${input.now}`),
      threadId: thread.id,
      session: {
        threadId: thread.id,
        status: "interrupted",
        providerName: thread.session?.providerName ?? null,
        runtimeMode: thread.session?.runtimeMode ?? thread.runtimeMode,
        activeTurnId: null,
        lastError: null,
        updatedAt: input.now,
      },
      createdAt: input.now,
    });
  }
  return commands;
}

/** Thread fields the restart continuation planner reads on top of reconciliation. */
export interface RestartContinuableThread extends ReconcilableThread {
  readonly latestTurn: {
    readonly turnId?: TurnId | undefined;
    readonly state: "running" | "interrupted" | "completed" | "error";
  } | null;
  readonly archivedAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
  readonly settledAt?: string | null | undefined;
  readonly sidechatSourceThreadId?: ThreadId | null | undefined;
  readonly sidechatContext?: unknown;
  readonly hasPendingApprovals?: boolean | undefined;
  readonly hasPendingUserInput?: boolean | undefined;
}

export interface RestartContinuation {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
}

/**
 * Crash-loop cap (D24): boots in a row that may continue one thread's cut turn
 * before continuation stops. A completed turn or a user message resets it.
 */
export const RESTART_CONTINUATION_MAX_ATTEMPTS = 3;
export const RESTART_CONTINUATION_CAPPED_ACTIVITY_KIND = "restart.continuation.capped";

/**
 * Quit-resume records written right before an update install (UPD-09) carry this
 * prefix. Their resumes count toward the same cap, so an update that fails and
 * restarts in a loop cannot resume a chat without end (UPD-18).
 */
export const UPDATE_RESUME_RECORD_ID_PREFIX = "update:";

/** Pure: whether resuming this quit-resume record counts toward the crash-loop cap. */
export function quitResumeRecordCountsTowardRestartCap(recordId: string): boolean {
  return recordId.startsWith(UPDATE_RESUME_RECORD_ID_PREFIX);
}

/** Pure: whether this boot may continue after counting its `attempts`-th try. */
export function restartContinuationWithinCap(attempts: number): boolean {
  return attempts <= RESTART_CONTINUATION_MAX_ATTEMPTS;
}

/**
 * Pure: the activity a capped thread shows instead of another continuation.
 * The id derives from the boot so a repeated pass of one boot dedups.
 */
export function planRestartContinuationCappedActivity(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly attempts: number;
  readonly bootId: string;
  readonly now: string;
}): ThreadActivityAppendCommand {
  const commandKey = `restart-continuation-capped:${input.bootId}:${input.threadId}`;
  return {
    type: "thread.activity.append",
    commandId: CommandId.makeUnsafe(commandKey),
    threadId: input.threadId,
    activity: {
      id: EventId.makeUnsafe(commandKey),
      tone: "info",
      kind: RESTART_CONTINUATION_CAPPED_ACTIVITY_KIND,
      summary: "Waiting for your message",
      payload: {
        detail: `Synara restarted ${input.attempts} times in a row while this chat was running, so it stopped continuing on its own. Send a message to continue.`,
        attempts: input.attempts,
      },
      turnId: input.turnId,
      createdAt: input.now,
    },
    createdAt: input.now,
  };
}

const STALE_PENDING_REQUEST_ACTIVITY_KINDS = new Set([
  "provider.approval.respond.failed",
  "provider.user-input.respond.failed",
]);

/**
 * Pure: picks, from the turns `planRestartTurnReconciliation` just interrupted,
 * the ones that may continue on their own after the restart. Only an in-flight
 * turn cut by the process boundary qualifies (not a dangling pointer on an
 * already terminal session), and never a thread the user archived, settled or
 * stopped, one waiting on a human decision, a sidechat, or a native/subagent
 * child that its root runtime owns.
 */
export function planRestartContinuations(input: {
  readonly threads: ReadonlyArray<RestartContinuableThread>;
  readonly commands: ReturnType<typeof planRestartTurnReconciliation>;
  readonly continueThreadsAfterRestart: boolean;
}): ReadonlyArray<RestartContinuation> {
  if (!input.continueThreadsAfterRestart) return [];
  const interrupted = new Set<ThreadId>();
  const pendingDecision = new Set<ThreadId>();
  for (const command of input.commands) {
    if (command.type === "thread.session.set" && command.session.status === "interrupted") {
      interrupted.add(command.threadId);
    } else if (
      command.type === "thread.activity.append" &&
      STALE_PENDING_REQUEST_ACTIVITY_KINDS.has(command.activity.kind)
    ) {
      pendingDecision.add(command.threadId);
    }
  }
  const continuations: RestartContinuation[] = [];
  for (const thread of input.threads) {
    if (!interrupted.has(thread.id) || !threadHasInFlightTurn(thread)) continue;
    const turnId =
      thread.session?.activeTurnId ??
      (thread.latestTurn?.state === "running" ? thread.latestTurn.turnId : undefined);
    if (turnId == null) continue;
    const excluded =
      thread.archivedAt != null ||
      thread.deletedAt != null ||
      thread.settledAt != null ||
      thread.session?.status === "stopped" ||
      (thread.activities ?? []).some(
        (activity) => activity.kind === "turn.stop-requested" && activity.turnId === turnId,
      ) ||
      pendingDecision.has(thread.id) ||
      thread.hasPendingApprovals === true ||
      thread.hasPendingUserInput === true ||
      thread.sidechatSourceThreadId != null ||
      thread.sidechatContext != null ||
      thread.creationSource === "provider_native" ||
      thread.id.startsWith("subagent:");
    if (!excluded) continuations.push({ threadId: thread.id, turnId });
  }
  return continuations;
}

/**
 * Reconcile restart-orphaned turns once at boot.
 *
 * Returns the interrupted turns `planRestartContinuations` allows to continue,
 * ignoring the user setting; the boot dispatcher applies it.
 *
 * Reads the engine's in-memory command read model (post-bootstrap projection
 * state, kept current as commands commit), hydrates only stuck thread details to
 * discover stale human requests, and dispatches the resulting cleanup commands.
 * Every failure mode is contained and logged: a failed thread-detail read or a
 * failed individual dispatch must never block the server from coming up.
 *
 * Deliberately not a second `getCommandReadModel()` load. That query costs ~150ms
 * on a large database and this runs on the blocking startup path, after the
 * orchestration reactor has already started — so re-reading it would be both
 * slower and staler than the model the engine is already maintaining.
 *
 * The command reactor can already have replayed a pending send by this point.
 * Inspect and settle each candidate under its provider admission lease so
 * previous-process work cannot be confused with a runtime started during boot.
 *
 * `touchedBefore` reuses the same flow after the host wakes from sleep (#431):
 * the process survived, so only threads last updated before the wake and with
 * no live provider (the admission lease below) are settled. Nothing is resent.
 */
export const reconcileOrphanedTurns = Effect.fnUntraced(function* (
  options: { readonly touchedBefore?: string } = {},
) {
  let failureReported = false;
  const noteFailure = Effect.sync(() => {
    if (failureReported) return;
    failureReported = true;
    reportReliabilityIssue("recovery.restart_reconciliation_failed");
  });
  const providerCommands = yield* ProviderCommandReactor;
  const engine = yield* OrchestrationEngineService;
  const snapshotQuery = yield* ProjectionSnapshotQuery;
  const readModel = yield* engine.getReadModel();

  const pendingInteractions = yield* ProjectionPendingInteractionRepository;
  const unsettled = yield* pendingInteractions.listUnsettled({}).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("failed to read restart-orphaned callbacks", { cause }).pipe(
        Effect.tap(() => noteFailure),
        Effect.as([]),
      ),
    ),
  );
  const unsettledByThread = new Map(Object.entries(Arr.groupBy(unsettled, (row) => row.threadId)));
  const runtimeRows = yield* ProviderSessionRuntimeRepository;
  const deadRuntimeThreadIds = new Set(
    (yield* runtimeRows.list({ excludeStopped: true }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to read restart-orphaned provider runtimes", { cause }).pipe(
          Effect.tap(() => noteFailure),
          Effect.as([]),
        ),
      ),
    ))
      .filter((row) => row.status !== "stopped")
      .map((row) => row.threadId),
  );
  const now = new Date().toISOString();
  const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
  // After a wake, a thread touched since then belongs to this process's live work.
  const { touchedBefore } = options;
  const candidateThreads =
    touchedBefore === undefined
      ? readModel.threads
      : readModel.threads.filter(
          (thread) => (thread.session?.updatedAt ?? thread.updatedAt) < touchedBefore,
        );
  // `engine.getReadModel()` only carries checkpoint-revert activities, so
  // scan task-lifecycle rows across live threads via the indexed query to find
  // background or agent tasks left open by a prior process or clean stop.
  const readTaskLifecycleActivities = (threadIds: ReadonlyArray<ThreadId>, mode?: "discovery") =>
    snapshotQuery.listTaskLifecycleActivitiesByThreads(threadIds, mode).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to read restart-orphaned task activities", { cause }).pipe(
          Effect.tap(() => noteFailure),
          Effect.as([]),
        ),
      ),
    );
  const threadsNeedingRestartCleanup: Array<(typeof readModel.threads)[number]> = [];
  // Limit the startup scan to one batch of thread histories in memory. The
  // later read under the lease still includes progress rows for sequence allocation.
  for (const threads of Arr.chunksOf(candidateThreads, TASK_DISCOVERY_THREAD_BATCH_SIZE)) {
    const taskActivitiesByThread = new Map(
      Object.entries(
        Arr.groupBy(
          yield* readTaskLifecycleActivities(
            threads.map((thread) => thread.id),
            "discovery",
          ),
          (row) => row.threadId,
        ),
      ),
    );
    for (const thread of threads) {
      if (
        needsRestartReconciliation(thread) ||
        threadHasCheckpointRevertInProgress(thread) ||
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        unsettledByThread.has(thread.id) ||
        deadRuntimeThreadIds.has(thread.id) ||
        (thread.parentThreadId != null && deadRuntimeThreadIds.has(thread.parentThreadId)) ||
        findRestartOrphanedTasks(
          taskActivitiesByThread.get(thread.id) ?? thread.activities ?? [],
          processStartedAt,
        ).length > 0
      ) {
        threadsNeedingRestartCleanup.push(thread);
      }
    }
  }
  if (threadsNeedingRestartCleanup.length === 0) {
    return [];
  }

  const reconciled = yield* Effect.forEach(
    threadsNeedingRestartCleanup,
    (thread) =>
      providerCommands
        .withRestartOrphanedThread(
          thread.id,
          Effect.gen(function* () {
            const pendingInteractions = unsettledByThread.get(thread.id);
            const fallback = pendingInteractions ? { ...thread, pendingInteractions } : thread;
            // Normally one lease-held read; if it fails, fall back to independent reads so a malformed old task cannot strand a message or callback.
            const restart = yield* snapshotQuery.getThreadRestartContextById(thread.id).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("retrying restart reconciliation with thread detail", {
                  threadId: thread.id,
                  cause,
                }).pipe(Effect.as(Option.none())),
              ),
            );
            let detailWithFullTasks: ReconcilableThread;
            if (Option.isSome(restart)) {
              detailWithFullTasks = {
                ...restart.value,
                activities: restart.value.activities.toSorted(compareReconcilableActivities),
              };
            } else {
              const detail = yield* snapshotQuery.getThreadDetailById(thread.id).pipe(
                Effect.map((detail) => Option.getOrElse(detail, () => fallback)),
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "restart turn reconciliation continuing without thread activities",
                    {
                      threadId: thread.id,
                      cause,
                    },
                  ).pipe(
                    Effect.tap(() => noteFailure),
                    Effect.as(fallback),
                  ),
                ),
              );
              detailWithFullTasks = {
                ...detail,
                activities: mergeActivitiesWithFullTaskHistory(
                  detail.activities ?? [],
                  yield* readTaskLifecycleActivities([thread.id]),
                ),
              };
            }
            const commands = planRestartTurnReconciliation({
              threads: [detailWithFullTasks],
              pendingInteractions: pendingInteractions ?? [],
              now,
              retireTasksStartedBefore: processStartedAt,
            });
            // Candidates only: the caller applies the user's setting and the
            // quit-resume exclusion before anything is dispatched.
            const continuations = planRestartContinuations({
              threads: [detailWithFullTasks],
              commands,
              continueThreadsAfterRestart: true,
            });
            // Held before the turn turns interrupted, so a wait on it never sees
            // that state ahead of the boot's continuation decision. Wake never continues.
            if (touchedBefore === undefined) yield* holdRestartContinuations(continuations);
            yield* Effect.forEach(
              commands,
              (command) =>
                engine.dispatch(command).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("failed to reconcile restart-stuck turn", {
                      threadId: command.threadId,
                      cause,
                    }).pipe(Effect.tap(() => noteFailure)),
                  ),
                ),
              { discard: true },
            );
            return { commandCount: commands.length, continuations };
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to verify restart-orphaned thread ownership", {
              threadId: thread.id,
              cause,
            }).pipe(
              Effect.tap(() => noteFailure),
              Effect.as(Option.none()),
            ),
          ),
          Effect.map(
            Option.getOrElse(() => ({
              commandCount: 0,
              continuations: [] as ReadonlyArray<RestartContinuation>,
            })),
          ),
        ),
    { concurrency: 4 },
  );
  const threadIds = threadsNeedingRestartCleanup.flatMap((thread, index) =>
    reconciled[index]?.commandCount ? [thread.id] : [],
  );
  if (threadIds.length > 0) {
    yield* Effect.logInfo("reconciling restart-stuck turns", {
      commandCount: reconciled.reduce((total, result) => total + result.commandCount, 0),
      threadCount: threadIds.length,
      threadIds,
    });
  }
  return reconciled.flatMap((result) => result.continuations);
});

export const reconcileRestartStuckTurns = reconcileOrphanedTurns();
