import {
  SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION,
  CommandId,
  DEFAULT_WAIT_DEADLINE_MINUTES,
  EventId,
  MessageId,
  SynaraAwaitThreadsInput,
  SynaraWaitedThreadResult,
  ThreadId,
  ThreadTurnStartCommand,
  TurnId,
  WAIT_DEADLINE_MAX_MINUTES,
  WAIT_DEADLINE_MIN_MINUTES,
  type SynaraAwaitThreadsResult,
} from "@synara/contracts";
import { Clock, Effect, Option, Schema } from "effect";
import { waitResultMessageId } from "@synara/shared/coordinationWaits";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeThreadAwaitGuard, THREAD_AWAIT_DEFERRED } from "../orchestration/threadAwaitGuard.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import {
  awaitIsAuto,
  awaitIsImplicit,
  awaitUntilAny,
  collapseWaitTargetsForResume,
  dropSupersededWaitTargets,
  makeAwaitRepository,
  type GatewayWaitRow,
} from "./awaitRepository.ts";
import { makeAutoContinuationBudget } from "./autoContinuationBudget.ts";
import type { CompletionRepository } from "./completionRepository.ts";
import { canonicalJson, gatewayIsoNow, stableGatewayDigest } from "./creationUtils.ts";
import {
  makeNoticeRepository,
  WAIT_BLOCKED_NOTICE,
  blockedNoticeKey,
  blockedNoticePayload,
  WAIT_BLOCKED_WAKE_MARKER,
  WAIT_DEADLINE_NOTICE,
} from "./noticeRepository.ts";
import {
  makePinnedThreadResultReader,
  WAIT_TARGET_RESTART_CUT_ERROR,
  makeThreadTargetPinner,
  type PinnedThreadTarget,
} from "./pinnedThreadResult.ts";
import { mcpToolResultJson } from "./protocol.ts";
import { formatOrchestraResults, type OrchestraChildState } from "./orchestraResult.ts";
import {
  renderThreadResultData,
  renderThreadResultLines,
  USER_WROTE_AFTER_WAIT,
} from "./threadSummary.ts";
import {
  makeOrchestraChildStateReader,
  orchestraStateNote,
  type OrchestraTerminalState,
} from "./orchestraChildState.ts";
import { errorText } from "./toolInput.ts";
import {
  GatewayToolError,
  gatewayToolErrorResult,
  WRITE_TOOL_ANNOTATIONS,
  type ToolContext,
  type ToolEntry,
} from "./toolRuntime.ts";

interface WaitTarget {
  readonly pin: PinnedThreadTarget;
  readonly result: SynaraWaitedThreadResult | null;
  readonly deliveredInline?: true;
}

/** HUB-53: a waited target as one budgeted resume line; no result yet means still running. */
const waitTargetLine = (target: WaitTarget, title: string | null) =>
  target.result
    ? {
        threadId: target.result.threadId,
        title,
        state: target.result.state,
        runId: target.result.runId,
        summary: target.result.summary,
        summaryTruncated: target.result.summaryTruncated,
        error: target.result.error,
      }
    : { threadId: target.pin.threadId, title, state: null };

interface OrchestraWorkerOutcome {
  readonly state: OrchestraTerminalState;
  readonly note: string;
}

interface OrchestraWorkerShell {
  readonly title: string;
  readonly modelSelection: { readonly provider: string; readonly model: string };
}

const orchestraChildState = (state: SynaraWaitedThreadResult["state"]): OrchestraChildState =>
  state === "completed"
    ? "completed"
    : state === "error"
      ? "failed"
      : state === "interrupted"
        ? "interrupted"
        : "running";

/**
 * ORQ-25: the result blocks of one resume. Orchestra workers go through
 * `formatOrchestraResults` and share its 16,000-byte budget; every other child keeps
 * the HUB-53 budgeted lines. Each block is its own untrusted-data frame.
 */
const renderWaitResults = (
  targets: ReadonlyArray<WaitTarget>,
  titleOf: (threadId: string) => string | null,
  workers: ReadonlyMap<string, OrchestraWorkerShell>,
  outcomes: ReadonlyMap<string, OrchestraWorkerOutcome> = new Map(),
): string[] => {
  const others = targets.filter((target) => !workers.has(target.pin.threadId));
  const workerTargets = targets.filter((target) => workers.has(target.pin.threadId));
  return [
    ...(others.length > 0
      ? [
          renderThreadResultData(
            renderThreadResultLines(
              others.map((target) => waitTargetLine(target, titleOf(target.pin.threadId))),
            ),
          ),
        ]
      : []),
    ...(workerTargets.length > 0
      ? [
          formatOrchestraResults(
            workerTargets.map((target) => {
              const shell = workers.get(target.pin.threadId)!;
              return {
                threadId: target.pin.threadId,
                title: shell.title,
                provider: shell.modelSelection.provider,
                model: shell.modelSelection.model,
                effort: null,
                // ORQ-27: the typed end state (user interruption vs cancellation) wins.
                state:
                  outcomes.get(target.pin.threadId)?.state ??
                  (target.result ? orchestraChildState(target.result.state) : "running"),
                resultText: target.result?.summary ?? null,
                error: target.result?.error ?? null,
              };
            }),
          ),
        ]
      : []),
  ];
};

const decodeTargets = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        pin: Schema.Struct({
          threadId: ThreadId,
          runId: Schema.NullOr(TurnId),
          messageId: Schema.NullOr(Schema.String),
        }),
        result: Schema.NullOr(SynaraWaitedThreadResult),
        deliveredInline: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
  ),
);

export { awaitIsAuto, awaitUntilAny };

/** Notice kind for children the turn's wait could not hold (over 20, or an explicit wait, D21). */
export const AUTO_ARM_UNARMED_NOTICE = "auto-arm-unarmed";
/**
 * Marker (never shown to a model) for children seen while no wait could take them, for
 * example while the creator's only wait is dispatching. Like the unarmed notice, it keeps
 * them tracked, so a later scan still arms them after they finish.
 */
export const AUTO_ARM_DEFERRED_MARKER = "auto-arm-deferred";

interface OrchestratorChildCandidate {
  readonly id: string;
  readonly createdAt: string;
  readonly active: boolean;
  readonly completedAt: string | null;
}

/**
 * Which children the orchestrator should be notified about: anything a previous wait or
 * arm pass tracked, anything still running, and children created and already finished
 * since `turnRequestedAt` (the start of the orchestrator's previous turn, so a child that
 * finished before any scan saw it while the orchestrator moved on is still found).
 * Children that settled before that (e.g. history from before this feature) never wake
 * the orchestrator. Runs already delivered or awaited are filtered out by the caller.
 */
export const selectOrchestratorChildrenToArm = (input: {
  readonly children: ReadonlyArray<OrchestratorChildCandidate>;
  readonly turnRequestedAt: string;
  readonly trackedThreadIds: ReadonlySet<string>;
}): string[] =>
  input.children
    .filter(
      (child) =>
        input.trackedThreadIds.has(child.id) ||
        child.active ||
        (child.createdAt >= input.turnRequestedAt &&
          child.completedAt !== null &&
          child.completedAt >= input.turnRequestedAt),
    )
    .map((child) => child.id);

/** Resume once every target (or, for "any" waits, one target) has a terminal result. */
export const awaitTargetsReady = (
  untilAny: boolean,
  targets: ReadonlyArray<{ readonly result: SynaraWaitedThreadResult | null }>,
): boolean =>
  untilAny
    ? targets.some((target) => target.result !== null)
    : targets.every((target) => target.result !== null);

/** Row ids are decoded, never branded unchecked: a malformed row fails instead of throwing. */
const decodeWaitCaller = Schema.decodeUnknownEffect(
  Schema.Struct({ callerThreadId: ThreadId, callerTurnId: TurnId }),
);

/** D14: a target blocked this long on the user wakes the waiting caller once. */
export const BLOCKED_TARGET_WAKE_AFTER_MS = 5 * 60_000;

/**
 * D4: a wait without an explicit `deadline_at` is due this long after `created_at`
 * unless Settings (`waitDeadlineMinutes`, HUB-93) picks another value in range.
 */
export const WAIT_DEFAULT_DEADLINE_MINUTES = DEFAULT_WAIT_DEADLINE_MINUTES;

/** The wait's deadline in epoch ms: `deadline_at` when readable, else `created_at` + default. */
export const waitDeadlineMs = (
  row: Pick<GatewayWaitRow, "createdAt" | "deadlineAt">,
  defaultMinutes = WAIT_DEFAULT_DEADLINE_MINUTES,
): number => {
  const explicit = row.deadlineAt ? Date.parse(row.deadlineAt) : Number.NaN;
  if (Number.isFinite(explicit)) return explicit;
  const minutes = Math.min(
    WAIT_DEADLINE_MAX_MINUTES,
    Math.max(WAIT_DEADLINE_MIN_MINUTES, defaultMinutes),
  );
  return Date.parse(row.createdAt) + minutes * 60_000;
};

/** Decode failures a wait row may accumulate before it is quarantined. */
export const MAX_WAIT_DELIVERY_ATTEMPTS = 5;

const preconditionFor = (row: GatewayWaitRow, sourceTurnId: TurnId) => ({
  waitId: row.waitId,
  sourceTurnId,
  registeredSequence: row.registeredSequence,
  ...(row.anchorTurnId ? { anchorTurnId: TurnId.makeUnsafe(row.anchorTurnId) } : {}),
});

export const makeAwaitRegistration = (input: {
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly orchestrationEngine: OrchestrationEngineShape;
}) =>
  Effect.gen(function* () {
    const repository = yield* makeAwaitRepository;
    const activity = (row: GatewayWaitRow, cancelledReason?: string) =>
      Effect.gen(function* () {
        const { callerThreadId, callerTurnId } = yield* decodeWaitCaller(row);
        const targets = yield* decodeTargets(row.targetsJson);
        return yield* input.orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe(
            `${row.waitId}:${cancelledReason ? "cancelled" : `registered:${stableGatewayDigest(row.targetsJson)}`}`,
          ),
          threadId: callerThreadId,
          requireUnarchived: true,
          activity: {
            id: EventId.makeUnsafe(
              `${row.waitId}:${cancelledReason ? "cancelled" : `registered:${stableGatewayDigest(row.targetsJson)}`}`,
            ),
            tone: "info",
            kind: cancelledReason ? "synara.thread.wait.cancelled" : "synara.thread.waiting",
            summary: cancelledReason
              ? "Thread wait cancelled: no automatic continuation"
              : "Waiting for thread results",
            payload: {
              waitId: row.waitId,
              threadIds: [...new Set(targets.map((target) => target.pin.threadId))],
              detail: cancelledReason
                ? `${cancelledReason.trim()} This thread will not continue automatically; send a message to continue it. Delegated threads keep working.`
                : "This thread will continue automatically with the results after its current response finishes.",
            },
            turnId: callerTurnId,
            createdAt: row.createdAt,
          },
          createdAt: row.createdAt,
        });
      }).pipe(
        Effect.catch(() => Effect.void),
        Effect.asVoid,
      );

    const prepareRegistration = (context: ToolContext) =>
      Effect.gen(function* () {
        if (
          !context.callerCapabilities.has("thread:read") ||
          !context.callerCapabilities.has("thread:write")
        ) {
          return yield* Effect.fail(
            new GatewayToolError(
              "capability_denied",
              "Awaiting results requires thread read/write capability.",
            ),
          );
        }
        yield* context.assertCallerTurnActive();
        const callerTurnId = context.callerTurnId;
        if (
          !callerTurnId ||
          context.principal.threadId !== context.callerThreadId ||
          context.principal.turnId !== callerTurnId
        ) {
          return yield* Effect.fail(
            new GatewayToolError(
              "caller_turn_inactive",
              "Register a wait during the authenticated active turn.",
            ),
          );
        }
        const registeredSequence = yield* input.orchestrationEngine.getEventHighWaterSequence;
        const caller = Option.getOrNull(
          yield* input.snapshotQuery.getThreadShellById(
            ThreadId.makeUnsafe(context.callerThreadId),
          ),
        );
        if (
          !caller ||
          caller.archivedAt ||
          caller.parentThreadId ||
          caller.sidechatSourceThreadId
        ) {
          return yield* Effect.fail(
            new GatewayToolError(
              "operation_failed",
              "Register a wait from an active standalone thread.",
            ),
          );
        }
        yield* context.assertCallerTurnActive();
        return {
          callerThreadId: caller.id,
          callerTurnId,
          registeredSequence,
          createdAt: gatewayIsoNow(),
        };
      });
    return {
      prepareRegistration,
      registerPinned: repository.registerPinned,
      announceRegistration: (row: GatewayWaitRow) =>
        row.state === "waiting" ? activity(row) : Effect.void,
      activity,
    };
  });

export type AwaitRegistration = Effect.Success<ReturnType<typeof makeAwaitRegistration>>;

export const makeAwaitThreads = (input: {
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly projectionTurns: ProjectionTurnRepositoryShape;
  readonly completionRepository: CompletionRepository;
  readonly orchestrationEngine: OrchestrationEngineShape;
  /** HUB-93: the configured default deadline; failures fall back to D4's 30 minutes. */
  readonly readDefaultDeadlineMinutes?: Effect.Effect<number, unknown>;
  readonly coordination?: {
    readonly handleWaitDelivery: (row: GatewayWaitRow) => Effect.Effect<boolean, unknown>;
    readonly prepareFinalDispatch?: (
      row: GatewayWaitRow,
      dispatchJson: string,
    ) => Effect.Effect<{ readonly row: GatewayWaitRow | null; readonly won: boolean }, unknown>;
  };
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* makeAwaitRepository;
    const notices = yield* makeNoticeRepository;
    const autoBudget = yield* makeAutoContinuationBudget;
    const { activity } = yield* makeAwaitRegistration(input);
    const guard = yield* makeThreadAwaitGuard;
    const readResult = yield* makePinnedThreadResultReader({
      snapshotQuery: input.snapshotQuery,
      projectionTurns: input.projectionTurns,
      repository: input.completionRepository,
    });
    const pinTarget = yield* makeThreadTargetPinner(input);
    const readOrchestraChildState = yield* makeOrchestraChildStateReader;

    const tool: ToolEntry = {
      requiredCapability: "thread:write",
      requiresActiveTurn: true,
      definition: {
        name: "synara_await_threads",
        description:
          "Waits durably for the results of 1–20 Synara threads and resumes this thread with them once they finish. Returns at once: end your response when independent work is done. A new message here does not cancel the wait. Stopping, archiving, or deleting this thread cancels it, and Synara then tells you once. Pins each current run or queued message; runIds select exact runs. The call neither interrupts the targets nor authorizes new work. Repeating the same call in this turn returns the same wait.",
        inputSchema: {
          type: "object",
          properties: {
            threadIds: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              uniqueItems: true,
              items: { type: "string" },
            },
            runIds: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: { type: ["string", "null"] },
              description:
                "Optional exact run per thread, in the same order. Null pins its current request.",
            },
            until: {
              type: "string",
              enum: ["all", "any"],
              description:
                'Continue when every target finishes ("all", default) or as soon as one does ("any").',
            },
          },
          required: ["threadIds"],
          additionalProperties: false,
        },
        annotations: {
          title: "Await Synara thread results",
          ...WRITE_TOOL_ANNOTATIONS,
          idempotentHint: true,
        },
      },
      handler: (args, context) =>
        Effect.gen(function* () {
          if (!context.callerCapabilities.has("thread:read")) {
            return yield* Effect.fail(
              new GatewayToolError(
                "capability_denied",
                "Awaiting results requires thread:read capability.",
              ),
            );
          }
          const request = yield* Schema.decodeUnknownEffect(SynaraAwaitThreadsInput)(args);
          if (
            new Set(request.threadIds).size !== request.threadIds.length ||
            (request.runIds && request.runIds.length !== request.threadIds.length)
          ) {
            return yield* Effect.fail(
              new GatewayToolError(
                "operation_failed",
                "Use unique threadIds and one runId per thread.",
              ),
            );
          }
          if (request.threadIds.some((id) => id === context.callerThreadId)) {
            return yield* Effect.fail(
              new GatewayToolError("operation_failed", "A thread cannot wait for itself."),
            );
          }
          yield* context.assertCallerTurnActive();
          const callerTurnId = context.callerTurnId;
          if (!callerTurnId) {
            return yield* Effect.fail(
              new GatewayToolError(
                "caller_turn_inactive",
                "Register a wait during an active turn.",
              ),
            );
          }
          const requestJson = canonicalJson({
            threadIds: request.threadIds,
            runIds: request.runIds ?? request.threadIds.map(() => null),
            ...(request.until === "any" ? { until: "any" } : {}),
          });
          let row = yield* repository.getByScope(context.callerThreadId, callerTurnId);
          if (row && row.requestJson !== requestJson && awaitIsImplicit(row.requestJson)) {
            // Synara already armed an implicit wait for this turn (its children, or the rest of
            // an until=any wait); join it instead of conflicting so the thread is woken once (D6).
            const autoAny = awaitUntilAny(row.requestJson);
            if (request.until === "any" && !autoAny) {
              return yield* Effect.fail(
                new GatewayToolError(
                  "idempotency_conflict",
                  "This turn already waits for all of these threads; omit until or use until=all.",
                ),
              );
            }
            const pins = yield* Effect.forEach(request.threadIds, (threadId, index) =>
              pinTarget({ threadId, runId: request.runIds?.[index] ?? null }),
            );
            row = yield* repository.registerPinned({
              callerThreadId: row.callerThreadId,
              callerTurnId: row.callerTurnId,
              registeredSequence: row.registeredSequence,
              createdAt: row.createdAt,
              pins,
              promoteUntilAll: request.until !== "any" && autoAny,
            });
          }
          if (row && row.requestJson !== requestJson && !awaitIsImplicit(row.requestJson)) {
            return yield* Effect.fail(
              new GatewayToolError(
                "idempotency_conflict",
                "This turn already registered a different wait.",
              ),
            );
          }
          if (!row) {
            const registeredSequence = yield* input.orchestrationEngine.getEventHighWaterSequence;
            const caller = Option.getOrNull(
              yield* input.snapshotQuery.getThreadShellById(
                ThreadId.makeUnsafe(context.callerThreadId),
              ),
            );
            if (
              !caller ||
              caller.archivedAt ||
              caller.parentThreadId ||
              caller.sidechatSourceThreadId
            ) {
              return yield* Effect.fail(
                new GatewayToolError(
                  "operation_failed",
                  "Register a wait from an active standalone thread.",
                ),
              );
            }
            const pins = yield* Effect.forEach(request.threadIds, (threadId, index) =>
              pinTarget({ threadId, runId: request.runIds?.[index] ?? null }),
            );
            yield* context.assertCallerTurnActive();
            // D6: a call in a new turn joins the thread's active wait instead of adding a second one.
            row = yield* repository.reserveOrJoinActive({
              waitId: `gateway-await:${stableGatewayDigest({ threadId: caller.id, callerTurnId })}`,
              callerThreadId: caller.id,
              callerTurnId,
              requestJson,
              targetsJson: JSON.stringify(
                pins.map((pin) => ({ pin, result: null }) satisfies WaitTarget),
              ),
              registeredSequence,
              createdAt: gatewayIsoNow(),
            });
          }
          if (row.state === "waiting") yield* activity(row);
          return mcpToolResultJson({
            waitId: row.waitId,
            callerThreadId: ThreadId.makeUnsafe(row.callerThreadId),
            callerTurnId: TurnId.makeUnsafe(row.callerTurnId),
            status: row.state,
            threadIds: request.threadIds,
            instruction:
              row.state === "waiting"
                ? "Wait registered. End your response when independent work is done. Synara resumes this thread with the results and will tell you if a thread is blocked on the user. Do not poll the targets or ask the user to resume you."
                : `This wait is ${row.state}; do not register a replacement for the same work.`,
          } satisfies SynaraAwaitThreadsResult);
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(
              gatewayToolErrorResult(
                error instanceof GatewayToolError
                  ? error
                  : new GatewayToolError("operation_failed", errorText(error)),
              ),
            ),
          ),
        ),
    };

    const cancel = (row: GatewayWaitRow, reason: string) =>
      repository
        .cancel(row.waitId, reason, gatewayIsoNow())
        .pipe(Effect.flatMap((cancelled) => (cancelled ? activity(row, reason) : Effect.void)));

    /** Counts a decode failure; at the limit the row stops being delivered and the caller gets a notice. */
    const recordMalformed = (row: GatewayWaitRow) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const attempts = yield* repository.recordDeliveryFailure(row.waitId);
            // Row content is untrusted and may hold chat text: log ids and counts only.
            yield* Effect.logWarning("gateway thread wait row failed to decode", {
              waitId: row.waitId,
              deliveryAttempts: attempts,
            });
            if (attempts < MAX_WAIT_DELIVERY_ATTEMPTS) return;
            yield* repository.settle(row.waitId, "cancelled", gatewayIsoNow());
            yield* notices.insert({
              scope: "wait",
              scopeId: row.waitId,
              threadId: row.callerThreadId,
              kind: "quarantined",
              dedupeKey: `wait:${row.waitId}:quarantined`,
              payload: { waitId: row.waitId, deliveryAttempts: attempts },
            });
          }),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("gateway thread wait quarantine deferred", {
              waitId: row.waitId,
              error,
            }),
          ),
        );

    /**
     * HUB-94 (U6): a newly written blocked or deadline notice also leaves one info row
     * in the caller's timeline. The row is between turns (`turnId: null`) so it stays
     * visible outside folded work groups; the id derives from the notice dedupe key so
     * a retried sweep cannot add a second row. A failure only loses the row.
     */
    const noticeActivity = (notice: {
      readonly callerThreadId: ThreadId;
      readonly dedupeKey: string;
      readonly kind: "synara.thread.wait.blocked" | "synara.thread.wait.deadline";
      readonly summary: string;
      readonly payload: { readonly [key: string]: string | number | ReadonlyArray<string> };
    }) =>
      Effect.gen(function* () {
        const id = `wait-notice:${stableGatewayDigest(notice.dedupeKey)}`;
        const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString();
        yield* input.orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe(id),
          threadId: notice.callerThreadId,
          requireUnarchived: true,
          activity: {
            id: EventId.makeUnsafe(id),
            tone: "info",
            kind: notice.kind,
            summary: notice.summary,
            payload: notice.payload,
            turnId: null,
            createdAt,
          },
          createdAt,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("gateway wait notice activity skipped", {
            dedupeKey: notice.dedupeKey,
            cause,
          }),
        ),
      );

    /**
     * HUB-50 (D14): a target waiting on the user gives the caller one notice per
     * interaction and, once it has been blocked for five minutes while the caller is
     * idle, a single wake per interaction. The wait itself stays active, and no failure
     * here may cancel it.
     */
    const noticeBlockedTargets = (
      row: GatewayWaitRow,
      targets: ReadonlyArray<WaitTarget>,
      callerReady: boolean,
    ) =>
      Effect.gen(function* () {
        const targetIds = [...new Set(targets.map((target) => target.pin.threadId))];
        const unresolved = [
          ...new Set(
            targets.flatMap((target) => (target.result === null ? [target.pin.threadId] : [])),
          ),
        ];
        const blocked = yield* notices.pendingInteractions(unresolved);
        if (blocked.length === 0) return;
        const { callerThreadId, callerTurnId } = yield* decodeWaitCaller(row);
        const keyed = blocked.map((interaction) => ({
          interaction,
          key: blockedNoticeKey(row.waitId, interaction),
        }));
        for (const { interaction, key } of keyed) {
          const written = yield* notices.insert({
            scope: "wait",
            scopeId: row.waitId,
            threadId: callerThreadId,
            kind: WAIT_BLOCKED_NOTICE,
            dedupeKey: key,
            payload: blockedNoticePayload(
              row.waitId,
              interaction,
              Math.max(0, targetIds.length - 1),
            ),
          });
          if (written) {
            yield* noticeActivity({
              callerThreadId,
              dedupeKey: key,
              kind: "synara.thread.wait.blocked",
              summary: "Waited-on thread needs the user",
              payload: {
                waitId: row.waitId,
                threadIds: [interaction.threadId],
                interactionKind: interaction.interactionKind,
                detail: `${interaction.title} is waiting for the user (${interaction.interactionKind}). This thread's wait stays active.`,
              },
            });
          }
        }
        if (!callerReady) return;
        const nowMs = yield* Clock.currentTimeMillis;
        for (const { interaction, key } of keyed) {
          const wakeAtMs = Date.parse(interaction.createdAt) + BLOCKED_TARGET_WAKE_AFTER_MS;
          if (!Number.isFinite(wakeAtMs) || wakeAtMs > nowMs) continue;
          const markerKey = `${key}:blocked-wake`;
          if (yield* notices.hasKey(markerKey)) continue;
          const caller = Option.getOrNull(
            yield* input.snapshotQuery.getThreadShellById(callerThreadId),
          );
          if (!caller) return;
          const commandId = CommandId.makeUnsafe(
            `${row.waitId}:blocked-wake:${stableGatewayDigest(key)}`,
          );
          // Deterministic fields keep a retry after a crash on the same command receipt.
          const accepted = yield* input.orchestrationEngine
            .dispatch({
              type: "thread.turn.start",
              commandId,
              threadId: callerThreadId,
              message: {
                messageId: MessageId.makeUnsafe(`${commandId}:message`),
                role: "user",
                text: `Synara wake: thread ${interaction.threadId}, which you are waiting on, has been waiting for the user for at least five minutes. Your wait stays active. Use the Synara notice about it, tell the user in one sentence what is needed, and end your response. Do not answer for the user or poll the thread.`,
                attachments: [],
              },
              dispatchMode: "queue",
              dispatchOrigin: "agent",
              runtimeMode: caller.runtimeMode,
              interactionMode: caller.interactionMode,
              createdAt: new Date(wakeAtMs).toISOString(),
            })
            .pipe(
              Effect.as(true),
              Effect.catch((error) =>
                error !== null &&
                typeof error === "object" &&
                "_tag" in error &&
                error._tag === "OrchestrationCommandPreviouslyRejectedError"
                  ? Effect.succeed(true)
                  : Effect.logWarning("gateway blocked-target wake deferred", {
                      waitId: row.waitId,
                      error,
                    }).pipe(Effect.as(false)),
              ),
            );
          if (!accepted) return;
          yield* notices.insert({
            scope: "wait",
            scopeId: row.waitId,
            threadId: callerThreadId,
            kind: WAIT_BLOCKED_WAKE_MARKER,
            dedupeKey: markerKey,
            payload: { waitId: row.waitId, callerTurnId, commandId },
            consumedTurnId: commandId,
          });
          // One wake per sweep: the woken turn holds the caller until it completes.
          return;
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("gateway blocked-target notice skipped", {
            waitId: row.waitId,
            cause,
          }),
        ),
      );

    /**
     * HUB-51 (D4): once the deadline passes with targets still unfinished, the caller
     * gets one durable notice for its next turn. Nothing is interrupted, no turn is
     * started, and the wait stays active; no failure here may cancel it.
     */
    const noticeDeadline = (row: GatewayWaitRow, targets: ReadonlyArray<WaitTarget>) =>
      Effect.gen(function* () {
        const defaultMinutes = input.readDefaultDeadlineMinutes
          ? yield* input.readDefaultDeadlineMinutes.pipe(
              Effect.orElseSucceed(() => WAIT_DEFAULT_DEADLINE_MINUTES),
            )
          : WAIT_DEFAULT_DEADLINE_MINUTES;
        const deadlineMs = waitDeadlineMs(row, defaultMinutes);
        const nowMs = yield* Clock.currentTimeMillis;
        if (!Number.isFinite(deadlineMs) || nowMs < deadlineMs) return;
        const dedupeKey = `wait:${row.waitId}:deadline`;
        if (yield* notices.hasKey(dedupeKey)) return;
        const threadIds = [
          ...new Set(
            targets.flatMap((target) => (target.result === null ? [target.pin.threadId] : [])),
          ),
        ];
        if (threadIds.length === 0) return;
        const { callerThreadId } = yield* decodeWaitCaller(row);
        const createdMs = Date.parse(row.createdAt);
        const minutes = Number.isFinite(createdMs)
          ? Math.max(0, Math.floor((nowMs - createdMs) / 60_000))
          : 0;
        const written = yield* notices.insert({
          scope: "wait",
          scopeId: row.waitId,
          threadId: callerThreadId,
          kind: WAIT_DEADLINE_NOTICE,
          dedupeKey,
          payload: { waitId: row.waitId, minutes, threadIds },
        });
        if (written) {
          yield* noticeActivity({
            callerThreadId,
            dedupeKey,
            kind: "synara.thread.wait.deadline",
            summary: "Thread wait passed its deadline",
            payload: {
              waitId: row.waitId,
              threadIds,
              minutes,
              detail: `${threadIds.length} waited-on thread(s) have not finished after ${minutes} minutes. Nothing was stopped, and the wait stays active.`,
            },
          });
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("gateway wait deadline notice skipped", {
            waitId: row.waitId,
            cause,
          }),
        ),
      );

    const deliver = (initial: GatewayWaitRow) =>
      Effect.gen(function* () {
        if (input.coordination && (yield* input.coordination.handleWaitDelivery(initial))) return;
        let row = initial;
        const receipt =
          row.dispatchJson === null ? null : yield* repository.dispatchReceipt(row.waitId);
        if (receipt === "accepted") {
          yield* repository.settle(row.waitId, "dispatched", gatewayIsoNow());
          return;
        }
        if (receipt === "rejected") {
          yield* cancel(row, "The continuation was rejected by the thread's current state.");
          return;
        }
        const { callerThreadId: threadId, callerTurnId } = yield* decodeWaitCaller(row);
        const messageId = MessageId.makeUnsafe(waitResultMessageId(row.waitId));
        const check = yield* guard.check({
          threadId,
          precondition: preconditionFor(row, callerTurnId),
          ...(row.dispatchJson === null ? {} : { messageId }),
          stage: "admission",
        });
        if (check.status === "cancelled") {
          yield* cancel(row, check.reason ?? "The calling thread changed while waiting.");
          return;
        }
        if (row.state === "waiting") {
          // A follow-up, re-delegation or requeue supersedes the thread's older unfinished pins:
          // they are dropped here, so a pin that can no longer finish never holds the wait open.
          const targets = dropSupersededWaitTargets(yield* decodeTargets(row.targetsJson));
          // Pending exact runs share one state read; terminal results keep every settlement check.
          const unresolvedRuns = targets.flatMap((target) =>
            target.result === null && target.pin.runId !== null
              ? [
                  {
                    threadId: target.pin.threadId,
                    turnId: target.pin.runId,
                  },
                ]
              : [],
          );
          const snapshot = yield* input.projectionTurns.getManyWaitSnapshot({
            threadIds: unresolvedRuns.map((run) => run.threadId),
            turns: unresolvedRuns,
          });
          const existingThreads = new Set<string>(snapshot.existingThreadIds);
          const runningRuns = new Set(
            snapshot.turns
              .filter(
                (turn) =>
                  existingThreads.has(turn.threadId) &&
                  (turn.state === "pending" || turn.state === "running"),
              )
              .map((turn) => canonicalJson([turn.threadId, turn.turnId])),
          );
          const results = yield* Effect.forEach(targets, (target) =>
            target.result || runningRuns.has(canonicalJson([target.pin.threadId, target.pin.runId]))
              ? Effect.succeed(target)
              : readResult(target.pin).pipe(Effect.map((result) => ({ pin: target.pin, result }))),
          );
          const restartCut = results.flatMap((target, index) =>
            targets[index]!.result === null &&
            target.result?.state === "interrupted" &&
            target.result.error === WAIT_TARGET_RESTART_CUT_ERROR
              ? [target.pin.threadId]
              : [],
          );
          if (restartCut.length > 0) {
            // Before the result is saved, so the resume that carries it also carries the notice.
            yield* notices.insert({
              scope: "wait",
              scopeId: row.waitId,
              threadId: row.callerThreadId,
              kind: "wait.restart",
              dedupeKey: `wait:${row.waitId}:restart`,
              payload: {
                waitId: row.waitId,
                threadIds: restartCut,
                reason: "A server restart cut these threads' runs and they were not continued.",
              },
            });
          }
          const targetsJson = JSON.stringify(results);
          if (targetsJson !== row.targetsJson) {
            yield* repository.saveTargets(row.waitId, row.targetsJson, targetsJson);
          }
          const current = yield* repository.getById(row.waitId);
          if (!current || current.state !== "waiting") return;
          row = current;
          // ORQ-24: results already returned inline to the caller never resume it again.
          const savedTargets = dropSupersededWaitTargets(
            yield* decodeTargets(row.targetsJson),
          ).filter((target) => !target.deliveredInline);
          const untilAny = awaitUntilAny(row.requestJson);
          if (savedTargets.length === 0) {
            if (check.status !== "ready") return;
            // Every target went inline and the caller turn is over: nothing left to resume.
            yield* repository.settle(row.waitId, "dispatched", gatewayIsoNow());
            return;
          }
          const targetsReady = awaitTargetsReady(untilAny, savedTargets);
          if (!targetsReady) {
            yield* noticeDeadline(row, savedTargets);
            yield* noticeBlockedTargets(row, savedTargets, check.status === "ready");
          }
          if (check.status !== "ready" || !targetsReady) return;
          const caller = Option.getOrNull(yield* input.snapshotQuery.getThreadShellById(threadId));
          if (!caller) return;
          // D17: over budget, the wait stays pending (not frozen) and the caller gets a notice.
          const budget = yield* autoBudget.admit({
            threadId: row.callerThreadId,
            continuationId: row.waitId,
            childUpdate: awaitIsAuto(row.requestJson),
          });
          if (!budget.allowed) return;
          const auto = awaitIsAuto(row.requestJson);
          // One line per thread in the resume, even when follow-ups gave it several pins.
          const resumeTargets = collapseWaitTargetsForResume(savedTargets);
          // ORQ-27: Orchestra workers report a typed end state and Synara's reason.
          const workerOutcomes = new Map<string, OrchestraWorkerOutcome>();
          for (const target of resumeTargets) {
            if (!target.result) continue;
            const child = Option.getOrNull(
              yield* input.snapshotQuery.getThreadShellById(target.result.threadId),
            );
            if (child?.orchestraRole !== "worker") continue;
            const state = yield* readOrchestraChildState(target.result);
            workerOutcomes.set(target.result.threadId, {
              state,
              note: orchestraStateNote(state, target.result.summary),
            });
          }
          const workerNotes = [...workerOutcomes].map(
            ([childId, outcome]) =>
              `Orchestra worker ${childId} ended ${outcome.state}: ${outcome.note}`,
          );
          const userWroteAfter = (yield* guard.userWroteAfter(
            threadId,
            preconditionFor(row, callerTurnId),
            messageId,
          ))
            ? [USER_WROTE_AFTER_WAIT]
            : [];
          const workers = new Map<string, OrchestraWorkerShell>();
          for (const target of resumeTargets) {
            const shell = Option.getOrNull(
              yield* input.snapshotQuery.getThreadShellById(target.pin.threadId),
            );
            if (shell?.orchestraRole === "worker") workers.set(target.pin.threadId, shell);
          }
          const titles = auto
            ? new Map(
                (yield* input.orchestrationEngine.getReadModel()).threads.map(
                  (thread) => [thread.id as string, thread.title] as const,
                ),
              )
            : null;
          const text = titles
            ? [
                "Synara child thread update: one or more threads you created finished. Review the outcomes below and continue the existing user-authorized task. Synara keeps notifying you as the remaining children finish; do not poll or register waits for them. Use synara_orchestrator_status or synara_read_thread for more detail.",
                ...workerNotes,
                ...userWroteAfter,
                ...renderWaitResults(
                  resumeTargets,
                  (threadId) => titles.get(threadId) ?? null,
                  workers,
                  workerOutcomes,
                ),
              ].join("\n\n")
            : null;
          const command = {
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe(`${row.waitId}:resume`),
            threadId,
            message: {
              messageId,
              role: "user",
              text:
                text ??
                [
                  "Results from the threads you were waiting on. Each thread appears once with its latest state.",
                  ...(untilAny
                    ? [
                        'This was an until="any" wait: the first finished target resumed this thread and the wait keeps tracking the rest. Targets listed as still running are not finished; Synara resumes this thread again when the next one finishes, so do not poll them or register a new wait for them.',
                      ]
                    : []),
                  ...workerNotes,
                  ...userWroteAfter,
                  ...renderWaitResults(resumeTargets, () => null, workers, workerOutcomes),
                  "Continue the existing user-authorized task. Report each outcome in at most five sentences, including failures and missing work. Name any decision the user must make. Do not start replacement work for a failed thread unless the task requires it, and do not repeat this wait merely because a target failed.",
                ].join("\n\n"),
              attachments: [],
            },
            dispatchMode: "queue",
            dispatchOrigin: "agent",
            runtimeMode: caller.runtimeMode,
            interactionMode: caller.interactionMode,
            awaitPrecondition: preconditionFor(row, callerTurnId),
            createdAt: gatewayIsoNow(),
          } satisfies typeof ThreadTurnStartCommand.Type;
          const prepared = yield* input.coordination?.prepareFinalDispatch
            ? input.coordination.prepareFinalDispatch(row, JSON.stringify(command))
            : repository.prepareDispatch(row.waitId, row.targetsJson, JSON.stringify(command));
          if (!prepared.won || !prepared.row) return;
          row = prepared.row;
        }
        if (row.dispatchJson === null || check.status !== "ready") return;
        const command = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(ThreadTurnStartCommand),
        )(row.dispatchJson);
        // The frozen command keeps the anchor it was built with; a later re-anchor must reach the decider.
        yield* input.orchestrationEngine.dispatch({
          ...command,
          awaitPrecondition: preconditionFor(row, callerTurnId),
        });
        yield* repository.settle(row.waitId, "dispatched", gatewayIsoNow());
      }).pipe(
        Effect.catch((error) =>
          error !== null &&
          typeof error === "object" &&
          "_tag" in error &&
          (error._tag === "OrchestrationCommandPreviouslyRejectedError" ||
            (error._tag === "OrchestrationCommandInvariantError" &&
              !(
                "detail" in error &&
                typeof error.detail === "string" &&
                error.detail.startsWith(THREAD_AWAIT_DEFERRED)
              )) ||
            error._tag === "OrchestrationCommandIdentityCollisionError")
            ? cancel(initial, errorText(error))
            : Schema.isSchemaError(error)
              ? recordMalformed(initial)
              : Effect.logWarning("gateway thread wait delivery deferred", {
                  waitId: initial.waitId,
                  error,
                }),
        ),
      );
    const deliverPending = () =>
      repository.pending().pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            (row) =>
              // A defect in one row must not stop delivery of the rows after it.
              deliver(row).pipe(
                Effect.catchDefect((defect) =>
                  Effect.logError("gateway thread wait row defect", {
                    waitId: row.waitId,
                    defect: String(defect),
                  }),
                ),
              ),
            { discard: true },
          ),
        ),
      );
    /**
     * Children the turn's wait cannot hold go to the creator as a durable notice with the
     * list, once per child per turn, instead of disappearing.
     */
    const noticeUnarmedChildren = (
      orchestratorId: string,
      turnId: string,
      threadIds: ReadonlyArray<string>,
      overLimit: boolean,
    ) =>
      Effect.gen(function* () {
        const noticed = new Set<string>();
        for (const notice of yield* notices.listPending(orchestratorId)) {
          if (notice.kind !== AUTO_ARM_UNARMED_NOTICE || notice.scopeId !== turnId) continue;
          for (const id of (JSON.parse(notice.payloadJson) as { threadIds: string[] }).threadIds)
            noticed.add(id);
        }
        const fresh = threadIds.filter((id) => !noticed.has(id));
        if (fresh.length === 0) return;
        yield* notices.insert({
          scope: "turn",
          scopeId: turnId,
          threadId: orchestratorId,
          kind: AUTO_ARM_UNARMED_NOTICE,
          dedupeKey: `turn:${turnId}:overflow:${stableGatewayDigest(fresh)}`,
          payload: { turnId, reason: overLimit ? "limit" : "not-awaited", threadIds: fresh },
        });
      }).pipe(
        // A notice failure (including a malformed stored payload) must not stop the arm sweep.
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator unarmed-children notice skipped", {
            orchestratorId,
            cause,
          }),
        ),
      );
    /**
     * Every finished run of a child the orchestrator created reaches it as exactly one
     * child update. A child joins the orchestrator's one waiting implicit wait (whatever
     * turn it is anchored to; the guard re-anchors it on newer turns), or a new auto wait
     * on the latest turn when none is waiting. A run that a waiting, dispatching or
     * dispatched wait already holds is never armed twice. Children no wait can take now
     * stay tracked through a durable notice or marker and are armed by a later pass.
     */
    const armOrchestratorWaits = () =>
      Effect.gen(function* () {
        const { threads } = yield* input.orchestrationEngine.getReadModel();
        const byId = new Map(threads.map((thread) => [thread.id as string, thread] as const));
        const childrenByOrchestrator = new Map<string, Array<(typeof threads)[number]>>();
        for (const thread of threads) {
          if (
            thread.creationSource !== "synara_mcp" ||
            !thread.sourceThreadId ||
            thread.parentThreadId ||
            thread.archivedAt ||
            thread.deletedAt
          )
            continue;
          const list = childrenByOrchestrator.get(thread.sourceThreadId) ?? [];
          list.push(thread);
          childrenByOrchestrator.set(thread.sourceThreadId, list);
        }
        for (const [orchestratorId, children] of childrenByOrchestrator) {
          const orchestrator = byId.get(orchestratorId);
          const turn = orchestrator?.latestTurn;
          if (
            !orchestrator ||
            !turn ||
            orchestrator.archivedAt ||
            orchestrator.deletedAt ||
            orchestrator.parentThreadId ||
            orchestrator.sidechatSourceThreadId
          )
            continue;
          yield* armOrchestrator(orchestratorId, turn, children).pipe(
            // One orchestrator's malformed state must not stop the others.
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestrator auto-wait arm deferred", { orchestratorId, cause }),
            ),
          );
        }
      });
    const armOrchestrator = (
      orchestratorId: string,
      turn: { readonly turnId: string; readonly requestedAt: string },
      children: ReadonlyArray<{
        readonly id: string;
        readonly createdAt: string;
        readonly latestTurn: { readonly state: string; readonly completedAt: string | null } | null;
        readonly session: { readonly status: string } | null;
      }>,
    ) =>
      Effect.gen(function* () {
        const rows = yield* repository.listByCaller(orchestratorId);
        // Pin keys: [thread, runId] for a run, [thread, "m", messageId] for a request.
        const delivered = new Set<string>();
        const held = new Set<string>();
        const tracked = new Set<string>();
        let current: GatewayWaitRow | null = null;
        let join: { row: GatewayWaitRow; targets: number } | null = null;
        for (const row of rows) {
          // A malformed earlier row is quarantined by delivery; it must not stop arming.
          const targets = yield* decodeTargets(row.targetsJson).pipe(
            Effect.orElseSucceed(() => []),
          );
          if (row.callerTurnId === turn.turnId) current = row;
          const open = row.state === "waiting" || row.state === "dispatching";
          if (
            row.state === "waiting" &&
            row.dispatchJson === null &&
            awaitIsImplicit(row.requestJson) &&
            (join === null || row.createdAt >= join.row.createdAt)
          )
            join = { row, targets: targets.length };
          for (const target of targets) {
            const keys = [
              ...(target.pin.runId === null
                ? []
                : [canonicalJson([target.pin.threadId, target.pin.runId])]),
              ...(target.pin.messageId === null
                ? []
                : [canonicalJson([target.pin.threadId, "m", target.pin.messageId])]),
              ...(target.result?.runId
                ? [canonicalJson([target.pin.threadId, target.result.runId])]
                : []),
            ];
            if ((row.state === "dispatched" || target.deliveredInline) && target.result) {
              for (const key of keys) delivered.add(key);
            } else {
              tracked.add(target.pin.threadId);
              // A waiting or dispatching row will deliver this run; a cancelled one will not.
              if (open) for (const key of keys) held.add(key);
            }
          }
        }
        for (const payload of yield* notices.listPayloadsByKind(orchestratorId, [
          AUTO_ARM_UNARMED_NOTICE,
          AUTO_ARM_DEFERRED_MARKER,
        ])) {
          try {
            const threadIds = (JSON.parse(payload) as { threadIds?: unknown }).threadIds;
            if (Array.isArray(threadIds))
              for (const id of threadIds) if (typeof id === "string") tracked.add(id);
          } catch {
            // A malformed notice only loses its tracking hint; running children still arm.
          }
        }
        const previous = yield* sql<{ requestedAt: string }>`
          SELECT requested_at AS "requestedAt" FROM projection_turns
          WHERE thread_id = ${orchestratorId} AND turn_id IS NOT NULL
            AND turn_id <> ${turn.turnId} AND requested_at <= ${turn.requestedAt}
          ORDER BY requested_at DESC LIMIT 1`;
        const candidates = selectOrchestratorChildrenToArm({
          turnRequestedAt: previous[0]?.requestedAt ?? turn.requestedAt,
          trackedThreadIds: tracked,
          children: children.map((child) => ({
            id: child.id,
            createdAt: child.createdAt,
            active:
              child.latestTurn === null ||
              child.latestTurn.state === "running" ||
              child.session?.status === "running" ||
              child.session?.status === "starting",
            completedAt: child.latestTurn?.completedAt ?? null,
          })),
        });
        const pins: PinnedThreadTarget[] = [];
        for (const threadId of candidates) {
          const pin = yield* pinTarget({ threadId }).pipe(Effect.orElseSucceed(() => null));
          if (!pin) continue;
          const keys = [
            ...(pin.runId === null ? [] : [canonicalJson([pin.threadId, pin.runId])]),
            ...(pin.messageId ? [canonicalJson([pin.threadId, "m", pin.messageId])] : []),
          ];
          if (keys.some((key) => delivered.has(key) || held.has(key))) continue;
          pins.push(pin);
        }
        if (pins.length === 0) return;
        // The waiting implicit wait takes them; else a new auto wait on the latest turn. An
        // explicit wait on that turn keeps its own targets (D21), and no row holds more than
        // 20 (D15).
        const scope = join
          ? { turnId: join.row.callerTurnId, targets: join.targets }
          : current === null
            ? { turnId: turn.turnId, targets: 0 }
            : null;
        const armed = scope
          ? pins.slice(0, Math.max(0, SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION - scope.targets))
          : [];
        const registered =
          scope === null ||
          armed.length === 0 ||
          (yield* repository
            .registerPinned({
              callerThreadId: orchestratorId,
              callerTurnId: scope.turnId,
              registeredSequence: yield* input.orchestrationEngine.getEventHighWaterSequence,
              createdAt: gatewayIsoNow(),
              requestJson: canonicalJson({
                auto: true,
                threadIds: armed.map((pin) => pin.threadId),
                until: "any",
              }),
              pins: armed,
            })
            .pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning("orchestrator auto-wait arm skipped", {
                  orchestratorId,
                  error,
                }).pipe(Effect.as(false)),
              ),
            ));
        const unarmed = (registered ? pins.slice(armed.length) : pins).map((pin) => pin.threadId);
        if (unarmed.length === 0) return;
        if (scope !== null || current?.state === "waiting")
          yield* noticeUnarmedChildren(orchestratorId, turn.turnId, unarmed, scope !== null);
        // The latest turn's own wait is settling: its resume turn arms them on a later pass.
        else yield* markDeferredChildren(orchestratorId, turn.turnId, unarmed);
      });
    const markDeferredChildren = (
      orchestratorId: string,
      turnId: string,
      threadIds: ReadonlyArray<string>,
    ) =>
      notices
        .insert({
          scope: "turn",
          scopeId: turnId,
          threadId: orchestratorId,
          kind: AUTO_ARM_DEFERRED_MARKER,
          dedupeKey: `turn:${turnId}:deferred:${stableGatewayDigest([...threadIds].toSorted())}`,
          payload: { turnId, threadIds },
          consumedTurnId: turnId,
        })
        .pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestrator deferred-children marker skipped", {
              orchestratorId,
              cause,
            }),
          ),
        );
    /**
     * HUB-52 (D3): once an explicit until=any resume starts its turn, the targets that were
     * still pending move to a follow-up wait on that turn, so the wait keeps tracking them
     * without a new call. If the turn already has a waiting row (the model's own call or an
     * auto wait), they join it; when they cannot, the caller gets one notice with the list.
     */
    const armUntilAnyContinuations = () =>
      repository.untilAnyContinuations().pipe(
        Effect.flatMap((sources) =>
          Effect.forEach(
            sources,
            (source) =>
              Effect.gen(function* () {
                const pins = dropSupersededWaitTargets(yield* decodeTargets(source.targetsJson))
                  .filter((target) => target.result === null)
                  .map((target) => target.pin);
                if (pins.length === 0) return;
                const existing = yield* repository.getByScope(
                  source.callerThreadId,
                  source.resumeTurnId,
                );
                const row = yield* repository
                  .registerPinned({
                    callerThreadId: source.callerThreadId,
                    callerTurnId: source.resumeTurnId,
                    registeredSequence:
                      existing?.registeredSequence ??
                      (yield* input.orchestrationEngine.getEventHighWaterSequence),
                    createdAt: existing?.createdAt ?? gatewayIsoNow(),
                    requestJson: canonicalJson({
                      continuesWaitId: source.waitId,
                      threadIds: pins.map((pin) => pin.threadId),
                      runIds: pins.map((pin) => pin.runId),
                      until: "any",
                    }),
                    pins,
                  })
                  .pipe(
                    Effect.catch((error) =>
                      error instanceof GatewayToolError &&
                      (error.code === "creation_limit_exceeded" ||
                        error.code === "operation_failed")
                        ? notices
                            .insert({
                              scope: "wait",
                              scopeId: source.waitId,
                              threadId: source.callerThreadId,
                              kind: "continuation-unarmed",
                              dedupeKey: `wait:${source.waitId}:continuation-unarmed`,
                              payload: {
                                waitId: source.waitId,
                                threadIds: pins.map((pin) => pin.threadId),
                              },
                            })
                            .pipe(Effect.as(null))
                        : Effect.fail(error),
                    ),
                  );
                if (row && !existing) yield* activity(row);
              }).pipe(
                // One source must not stop the others; ids only, row content is untrusted.
                Effect.catchCause((cause) =>
                  Effect.logWarning("gateway until=any continuation deferred", {
                    waitId: source.waitId,
                    cause,
                  }),
                ),
              ),
            { discard: true },
          ),
        ),
      );
    return { tool, deliverPending, armOrchestratorWaits, armUntilAnyContinuations };
  });
