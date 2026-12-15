import {
  SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION,
  SynaraWaitedThreadResult,
  TurnId,
} from "@synara/contracts";
import { Effect, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { canonicalJson, stableGatewayDigest } from "./creationUtils.ts";
import { makeNoticeRepository } from "./noticeRepository.ts";
import type { PinnedThreadTarget } from "./pinnedThreadResult.ts";
import { GatewayToolError } from "./toolRuntime.ts";

export interface GatewayWaitRow {
  readonly waitId: string;
  readonly callerThreadId: string;
  readonly callerTurnId: string;
  readonly requestJson: string;
  readonly targetsJson: string;
  readonly registeredSequence: number;
  readonly createdAt: string;
  readonly state: "waiting" | "dispatching" | "dispatched" | "cancelled";
  readonly dispatchJson: string | null;
  /** D16: the later completed turn this wait resumes after; null until re-anchored. */
  readonly anchorTurnId?: string | null;
  /** D4: explicit deadline that overrides the default one derived from `createdAt`. */
  readonly deadlineAt?: string | null;
}

/** The awaitPrecondition a wait's continuation carries, including any D16 re-anchor. */
export const waitPrecondition = (row: GatewayWaitRow) => ({
  waitId: row.waitId,
  sourceTurnId: TurnId.makeUnsafe(row.callerTurnId),
  registeredSequence: row.registeredSequence,
  ...(row.anchorTurnId ? { anchorTurnId: TurnId.makeUnsafe(row.anchorTurnId) } : {}),
});

export interface GatewayWaitTarget {
  readonly pin: PinnedThreadTarget;
  readonly result: SynaraWaitedThreadResult | null;
  /** ORQ-24: the result already reached the caller inline; the continuation skips it. */
  readonly deliveredInline?: true;
}

export interface PinnedWaitScope {
  readonly callerThreadId: string;
  readonly callerTurnId: string;
  readonly registeredSequence: number;
  readonly createdAt: string;
  // Identity and metadata are used only for new rows. Always use the returned
  // row when appending to an existing wait for this caller turn.
  readonly waitId?: string;
  readonly requestJson?: string;
  // D6: an explicit until=all call joined to an existing until=any wait
  // promotes the saved row to all instead of being silently narrowed.
  readonly promoteUntilAll?: boolean;
}

export interface RegisterPinnedWaitInput extends PinnedWaitScope {
  readonly pins: ReadonlyArray<PinnedThreadTarget>;
}

export interface AppendWaitTargetsInput extends PinnedWaitScope {
  readonly targets: ReadonlyArray<GatewayWaitTarget>;
}

const PinnedWaitTarget = Schema.Struct({
  pin: Schema.Struct({
    threadId: Schema.String.check(Schema.isNonEmpty()),
    runId: Schema.NullOr(Schema.String.check(Schema.isNonEmpty())),
    messageId: Schema.NullOr(Schema.String.check(Schema.isNonEmpty())),
  }).check(Schema.makeFilter((pin) => pin.runId !== null || pin.messageId !== null)),
  result: Schema.NullOr(SynaraWaitedThreadResult),
  deliveredInline: Schema.optionalKey(Schema.Literal(true)),
});
/**
 * A follow-up, re-delegation or requeue to a thread already in a wait adds a newer pin for
 * it. Superseded pins stay stored until the next delivery sweep compacts them, so a stored
 * row may briefly hold more pins than the 20 distinct threads a wait can track.
 */
export const STORED_WAIT_TARGETS_LIMIT = SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION * 3;
const PinnedWaitTargets = Schema.Array(PinnedWaitTarget).check(
  Schema.isMaxLength(STORED_WAIT_TARGETS_LIMIT),
);
const decodePinnedTargets = Schema.decodeUnknownEffect(
  Schema.Array(PinnedWaitTarget).check(
    Schema.isMaxLength(SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION),
  ),
);
const decodeStoredTargets = Schema.decodeUnknownEffect(Schema.fromJsonString(PinnedWaitTargets));

/**
 * A wait tracks a thread once: its newest pin. An older pin of the same thread that has no
 * outcome yet was overtaken by a follow-up, re-delegation or requeue and can never be what
 * the caller still needs, so it no longer counts. Pins that already hold an outcome stay,
 * because that outcome is still owed to the caller.
 */
export const dropSupersededWaitTargets = <
  T extends { readonly pin: { readonly threadId: string }; readonly result: unknown },
>(
  targets: ReadonlyArray<T>,
): T[] => {
  const newest = new Map<string, number>();
  targets.forEach((target, index) => newest.set(target.pin.threadId, index));
  return targets.filter(
    (target, index) => target.result !== null || newest.get(target.pin.threadId) === index,
  );
};

/**
 * What one resume reports: a thread once, with its newest outcome (else its newest pin),
 * in the order the threads were first awaited.
 */
export const collapseWaitTargetsForResume = <
  T extends { readonly pin: { readonly threadId: string }; readonly result: unknown },
>(
  targets: ReadonlyArray<T>,
): T[] => {
  const chosen = new Map<string, T>();
  for (const target of targets) {
    const current = chosen.get(target.pin.threadId);
    if (!current || target.result !== null || current.result === null)
      chosen.set(target.pin.threadId, target);
  }
  return [...chosen.values()];
};
/** Wait rows store the canonical request; "any" waits resume on the first finished target. */
export const awaitUntilAny = (requestJson: string): boolean => {
  try {
    return (JSON.parse(requestJson) as { until?: unknown }).until === "any";
  } catch {
    return false;
  }
};

/** Implicit orchestrator waits armed by Synara for the children a thread created. */
export const awaitIsAuto = (requestJson: string): boolean => {
  try {
    return (JSON.parse(requestJson) as { auto?: unknown }).auto === true;
  } catch {
    return false;
  }
};

/** HUB-52 (D3): the follow-up an explicit until=any wait arms on its resume turn for the
 * targets still running. Like an auto wait, an explicit call in that turn joins it. */
export const awaitContinuesWaitId = (requestJson: string): string | null => {
  try {
    const value = (JSON.parse(requestJson) as { continuesWaitId?: unknown }).continuesWaitId;
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
};

/** Waits Synara armed on the caller's behalf: an explicit call joins them instead of conflicting. */
export const awaitIsImplicit = (requestJson: string): boolean =>
  awaitIsAuto(requestJson) || awaitContinuesWaitId(requestJson) !== null;

const pinKey = (pin: PinnedThreadTarget) => canonicalJson([pin.threadId, pin.runId, pin.messageId]);

export const makeAwaitRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const notices = yield* makeNoticeRepository;
  const columns = sql.literal(`wait_id AS "waitId", caller_thread_id AS "callerThreadId",
    caller_turn_id AS "callerTurnId", request_json AS "requestJson", targets_json AS "targetsJson",
    registered_sequence AS "registeredSequence", created_at AS "createdAt", state,
    dispatch_json AS "dispatchJson", anchor_turn_id AS "anchorTurnId",
    deadline_at AS "deadlineAt"`);
  const getById = (waitId: string) =>
    sql<GatewayWaitRow>`SELECT ${columns} FROM agent_gateway_waits WHERE wait_id = ${waitId}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
    );
  const getByScope = (callerThreadId: string, callerTurnId: string) =>
    sql<GatewayWaitRow>`SELECT ${columns} FROM agent_gateway_waits
      WHERE caller_thread_id = ${callerThreadId} AND caller_turn_id = ${callerTurnId}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
    );
  const pending = () =>
    sql<GatewayWaitRow>`SELECT ${columns} FROM agent_gateway_waits
      WHERE state IN ('waiting', 'dispatching')
        AND NOT EXISTS (SELECT 1 FROM agent_gateway_awaited_dispatches AS dispatch
          WHERE dispatch.wait_id = agent_gateway_waits.wait_id AND dispatch.state = 'reserved')
      ORDER BY created_at, wait_id`;
  const dispatchReceipt = (waitId: string) =>
    sql<{ status: string }>`SELECT receipt.status FROM agent_gateway_waits AS wait
      JOIN orchestration_command_receipts AS receipt
        ON receipt.command_id = json_extract(wait.dispatch_json, '$.commandId')
      WHERE wait.wait_id = ${waitId}`.pipe(Effect.map((rows) => rows[0]?.status ?? null));
  const assertAcyclic = (callerThreadId: string, targetsJson: string) =>
    Effect.gen(function* () {
      const cycles = yield* sql<{ count: number }>`WITH RECURSIVE dependencies(thread_id) AS (
        SELECT json_extract(value, '$.pin.threadId') FROM json_each(${targetsJson})
        UNION
        SELECT json_extract(target.value, '$.pin.threadId')
        FROM dependencies AS dependency
        JOIN agent_gateway_waits AS wait ON wait.caller_thread_id = dependency.thread_id
        JOIN json_each(wait.targets_json) AS target
        WHERE wait.state IN ('waiting', 'dispatching')
      ) SELECT count(*) AS count FROM dependencies WHERE thread_id = ${callerThreadId}`;
      if ((cycles[0]?.count ?? 0) > 0) {
        return yield* Effect.fail(
          new GatewayToolError("operation_failed", "This wait would create a dependency cycle."),
        );
      }
    });
  const reserve = (input: Omit<GatewayWaitRow, "state" | "dispatchJson" | "anchorTurnId">) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* getByScope(input.callerThreadId, input.callerTurnId);
        if (existing) {
          if (existing.requestJson !== input.requestJson) {
            return yield* Effect.fail(
              new GatewayToolError(
                "idempotency_conflict",
                "This turn already registered a different wait. Reuse the original threadIds and runIds.",
              ),
            );
          }
          return existing;
        }
        yield* assertAcyclic(input.callerThreadId, input.targetsJson);
        yield* sql`INSERT INTO agent_gateway_waits
          (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence, created_at)
          VALUES (${input.waitId}, ${input.callerThreadId}, ${input.callerTurnId}, ${input.requestJson},
            ${input.targetsJson}, ${input.registeredSequence}, ${input.createdAt})`;
        return {
          ...input,
          state: "waiting" as const,
          dispatchJson: null,
          anchorTurnId: null,
          deadlineAt: null,
        };
      }),
    );
  /** D6: one active wait per caller thread. When this turn has no wait yet but an
   * earlier turn's plain wait is still waiting, merge the targets into it and move
   * it to this turn (the guard judges a wait by its source turn), keeping waitId.
   * until must match, except an until=all call promotes an implicit until=any wait. */
  const reserveOrJoinActive = (input: Omit<GatewayWaitRow, "state" | "dispatchJson">) =>
    sql.withTransaction(
      Effect.gen(function* () {
        if (yield* getByScope(input.callerThreadId, input.callerTurnId))
          return yield* reserve(input);
        const active = (yield* sql<GatewayWaitRow>`SELECT ${columns} FROM agent_gateway_waits
          WHERE caller_thread_id = ${input.callerThreadId} AND caller_turn_id <> ${input.callerTurnId}
            AND state = 'waiting' AND dispatch_json IS NULL
            AND json_extract(request_json, '$.kind') IS NULL
            AND json_extract(request_json, '$.coordinationRootWaitId') IS NULL
            AND NOT EXISTS (SELECT 1 FROM agent_gateway_awaited_dispatches AS dispatch
              WHERE dispatch.wait_id = agent_gateway_waits.wait_id AND dispatch.state = 'reserved')
          ORDER BY created_at DESC, wait_id DESC LIMIT 1`)[0];
        if (!active) return yield* reserve(input);
        const incomingAny = awaitUntilAny(input.requestJson);
        if (
          incomingAny !== awaitUntilAny(active.requestJson) &&
          !(awaitIsImplicit(active.requestJson) && !incomingAny)
        ) {
          return yield* Effect.fail(
            new GatewayToolError(
              "idempotency_conflict",
              "This thread already has an active wait with a different until; reuse its until.",
            ),
          );
        }
        const targets = [...(yield* decodeStoredTargets(active.targetsJson))];
        const keys = new Set(targets.map((target) => pinKey(target.pin)));
        for (const target of yield* decodeStoredTargets(input.targetsJson)) {
          if (keys.has(pinKey(target.pin))) continue;
          keys.add(pinKey(target.pin));
          targets.push(target);
        }
        if (
          targets.length > STORED_WAIT_TARGETS_LIMIT ||
          dropSupersededWaitTargets(targets).length > SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION
        ) {
          return yield* Effect.fail(
            new GatewayToolError(
              "creation_limit_exceeded",
              "This thread's active wait can await at most 20 exact targets.",
            ),
          );
        }
        const targetsJson = JSON.stringify(targets);
        yield* assertAcyclic(input.callerThreadId, targetsJson);
        // The new turn's request bytes make its exact replays idempotent.
        const moved = yield* sql<{ waitId: string }>`UPDATE agent_gateway_waits
          SET caller_turn_id = ${input.callerTurnId}, registered_sequence = ${input.registeredSequence},
            created_at = ${input.createdAt}, request_json = ${input.requestJson},
            targets_json = ${targetsJson}
          WHERE wait_id = ${active.waitId} AND state = 'waiting'
            AND caller_turn_id = ${active.callerTurnId} AND targets_json = ${active.targetsJson}
          RETURNING wait_id AS "waitId"`;
        return moved.length > 0 ? (yield* getById(active.waitId))! : yield* reserve(input);
      }),
    );
  /** Persistence only; callers establish authority and may compose this with
   * their operation reservation inside sql.withTransaction. Empty targets are
   * reserved for internal answer waits; registerPinned requires at least one. */
  const appendTargets = (input: AppendWaitTargetsInput) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const incoming = yield* decodePinnedTargets(input.targets);
        const existing = yield* getByScope(input.callerThreadId, input.callerTurnId);
        const targets: GatewayWaitTarget[] = existing
          ? [...(yield* decodeStoredTargets(existing.targetsJson))]
          : [];
        const originalCount = targets.length;
        let requestJson = existing?.requestJson;
        if (existing && input.promoteUntilAll) {
          const { until, ...rest } = JSON.parse(existing.requestJson) as Record<string, unknown>;
          if (until === "any") requestJson = canonicalJson(rest);
        }
        const keys = new Set(targets.map((target) => pinKey(target.pin)));
        for (const target of incoming) {
          const key = pinKey(target.pin);
          if (keys.has(key)) continue;
          keys.add(key);
          targets.push(target);
        }
        if (
          targets.length > STORED_WAIT_TARGETS_LIMIT ||
          dropSupersededWaitTargets(targets).length > SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION
        ) {
          return yield* Effect.fail(
            new GatewayToolError(
              "creation_limit_exceeded",
              "This caller turn can await at most 20 exact targets.",
            ),
          );
        }
        // Exact replays never reopen settled rows or refresh frozen results,
        // metadata, or the watermark used to detect revocation.
        if (existing && targets.length === originalCount && requestJson === existing.requestJson)
          return existing;
        if (existing && existing.state !== "waiting") {
          return yield* Effect.fail(
            new GatewayToolError(
              "operation_failed",
              "The caller's saved wait is already settled or dispatching; new targets cannot be appended.",
            ),
          );
        }
        const targetsJson = JSON.stringify(targets);
        if (!existing) {
          return yield* reserve({
            waitId:
              input.waitId ??
              `gateway-await:${stableGatewayDigest({
                threadId: input.callerThreadId,
                callerTurnId: input.callerTurnId,
              })}`,
            callerThreadId: input.callerThreadId,
            callerTurnId: input.callerTurnId,
            registeredSequence: input.registeredSequence,
            createdAt: input.createdAt,
            requestJson:
              input.requestJson ??
              canonicalJson({
                threadIds: targets.map((target) => target.pin.threadId),
                runIds: targets.map((target) => target.pin.runId),
              }),
            targetsJson,
          });
        }
        yield* assertAcyclic(input.callerThreadId, targetsJson);
        // Preserve explicit request bytes so its exact replay remains valid
        // after automatic delegations join the same eventual continuation.
        yield* sql`UPDATE agent_gateway_waits SET targets_json = ${targetsJson},
            request_json = ${requestJson}
          WHERE wait_id = ${existing.waitId} AND state = 'waiting'
            AND targets_json = ${existing.targetsJson}`;
        return (yield* getById(existing.waitId))!;
      }),
    );
  const registerPinned = (input: RegisterPinnedWaitInput) =>
    input.pins.length === 0
      ? Effect.fail(new GatewayToolError("operation_failed", "Provide at least one exact target."))
      : appendTargets({
          ...input,
          targets: input.pins.map((pin) => ({ pin, result: null })),
        });
  const saveTargets = (waitId: string, previousJson: string, targetsJson: string) =>
    sql`UPDATE agent_gateway_waits SET targets_json = ${targetsJson}
      WHERE wait_id = ${waitId} AND state = 'waiting' AND targets_json = ${previousJson}`.pipe(
      Effect.asVoid,
    );
  const prepareDispatch = (waitId: string, targetsJson: string, dispatchJson: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const updated = yield* sql<{ waitId: string }>`UPDATE agent_gateway_waits
          SET state = 'dispatching', dispatch_json = ${dispatchJson}
          WHERE wait_id = ${waitId} AND state = 'waiting' AND dispatch_json IS NULL
            AND targets_json = ${targetsJson}
            AND NOT EXISTS (SELECT 1 FROM agent_gateway_awaited_dispatches AS dispatch
              WHERE dispatch.wait_id = agent_gateway_waits.wait_id AND dispatch.state = 'reserved')
          RETURNING wait_id AS "waitId"`;
        // Only the caller whose CAS froze the row may dispatch it; losers see the winner's row.
        return { row: yield* getById(waitId), won: updated.length > 0 };
      }),
    );
  /**
   * ORQ-24: claims one target's result for inline delivery to the still-active
   * caller turn. The CAS on the waiting row's exact targets (HUB-33) is the
   * single owner switch: once this wins, the continuation skips the target; once
   * the continuation froze the row (dispatching), this loses and returns false.
   * A replay of an already claimed target returns true again.
   */
  const claimInlineDelivery = (input: {
    readonly callerThreadId: string;
    readonly callerTurnId: string;
    readonly waitId: string;
    readonly pin: PinnedThreadTarget;
    readonly result: SynaraWaitedThreadResult;
  }) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* getByScope(input.callerThreadId, input.callerTurnId);
        if (!row || row.waitId !== input.waitId) return false;
        const targets = yield* decodeStoredTargets(row.targetsJson);
        // Another wait can target a later run on the same worker during rendering.
        const key = pinKey(input.pin);
        const index = targets.findIndex((target) => pinKey(target.pin) === key);
        if (index < 0) return false;
        if (targets[index]!.deliveredInline) return true;
        if (row.state !== "waiting" || row.dispatchJson !== null) return false;
        const next = targets.map((target, position) =>
          position === index
            ? { pin: target.pin, result: input.result, deliveredInline: true as const }
            : target,
        );
        const claimed = yield* sql<{ waitId: string }>`UPDATE agent_gateway_waits
          SET targets_json = ${JSON.stringify(next)}
          WHERE wait_id = ${row.waitId} AND state = 'waiting' AND dispatch_json IS NULL
            AND targets_json = ${row.targetsJson}
          RETURNING wait_id AS "waitId"`;
        return claimed.length > 0;
      }),
    );
  const settle = (waitId: string, state: "dispatched" | "cancelled", now: string) =>
    sql`UPDATE agent_gateway_waits SET state = ${state}, settled_at = ${now}
      WHERE wait_id = ${waitId} AND state IN ('waiting', 'dispatching')`.pipe(Effect.asVoid);
  /** Counts one failed decode of the row and returns the new total (0 when the row is gone). */
  const recordDeliveryFailure = (waitId: string) =>
    sql<{ attempts: number }>`UPDATE agent_gateway_waits
      SET delivery_attempts = delivery_attempts + 1
      WHERE wait_id = ${waitId} RETURNING delivery_attempts AS attempts`.pipe(
      Effect.map((rows) => rows[0]?.attempts ?? 0),
    );
  /**
   * Cancels a wait that has not been delivered and leaves the caller one notice
   * (`wait:<waitId>:cancelled`) in the same transaction. A `dispatching` row whose
   * continuation was already accepted is left alone, so a cancel racing the dispatch
   * loses silently instead of resuming the caller twice.
   */
  const cancel = (waitId: string, reason: string, now: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const cancelled = yield* sql<{ callerThreadId: string }>`UPDATE agent_gateway_waits
          SET state = 'cancelled', settled_at = ${now}
          WHERE wait_id = ${waitId} AND (state = 'waiting' OR (state = 'dispatching'
            AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts AS receipt
              WHERE receipt.command_id = json_extract(agent_gateway_waits.dispatch_json, '$.commandId')
                AND receipt.status = 'accepted')))
          RETURNING caller_thread_id AS "callerThreadId"`;
        const row = cancelled[0];
        if (!row) return false;
        yield* notices.insert({
          scope: "wait",
          scopeId: waitId,
          threadId: row.callerThreadId,
          kind: "wait.cancelled",
          dedupeKey: `wait:${waitId}:cancelled`,
          payload: { waitId, reason },
        });
        return true;
      }),
    );
  /**
   * HUB-52 (D3): dispatched explicit until=any waits that still have running targets and
   * whose resume turn has started, but no follow-up wait covers them on that turn yet.
   * A settled row on the resume turn, or a `wait:<id>:continuation-unarmed` notice, ends it.
   */
  const untilAnyContinuations = () =>
    sql<GatewayWaitRow & { readonly resumeTurnId: string }>`SELECT wait.wait_id AS "waitId",
        wait.caller_thread_id AS "callerThreadId", wait.caller_turn_id AS "callerTurnId",
        wait.request_json AS "requestJson", wait.targets_json AS "targetsJson",
        wait.registered_sequence AS "registeredSequence", wait.created_at AS "createdAt",
        wait.state, wait.dispatch_json AS "dispatchJson", wait.anchor_turn_id AS "anchorTurnId",
        turn.turn_id AS "resumeTurnId"
      FROM agent_gateway_waits AS wait
      JOIN projection_turns AS turn ON turn.thread_id = wait.caller_thread_id
        AND turn.pending_message_id = json_extract(wait.dispatch_json, '$.message.messageId')
        AND turn.turn_id IS NOT NULL
      WHERE wait.state = 'dispatched'
        AND json_extract(wait.request_json, '$.until') = 'any'
        AND json_extract(wait.request_json, '$.auto') IS NULL
        AND json_extract(wait.request_json, '$.kind') IS NULL
        AND json_extract(wait.request_json, '$.coordinationRootWaitId') IS NULL
        AND EXISTS (SELECT 1 FROM json_each(wait.targets_json) AS target
          WHERE json_type(target.value, '$.result') = 'null')
        AND NOT EXISTS (SELECT 1 FROM agent_gateway_waits AS next
          WHERE next.caller_thread_id = wait.caller_thread_id AND next.caller_turn_id = turn.turn_id
            AND (next.state <> 'waiting'
              OR json_extract(next.request_json, '$.continuesWaitId') = wait.wait_id))
        AND NOT EXISTS (SELECT 1 FROM agent_gateway_notices AS notice
          WHERE notice.dedupe_key = 'wait:' || wait.wait_id || ':continuation-unarmed')
      ORDER BY wait.created_at, wait.wait_id`;
  const listByCaller = (callerThreadId: string) =>
    sql<GatewayWaitRow>`SELECT ${columns} FROM agent_gateway_waits
      WHERE caller_thread_id = ${callerThreadId} ORDER BY created_at, wait_id`;
  return {
    getById,
    getByScope,
    listByCaller,
    untilAnyContinuations,
    pending,
    dispatchReceipt,
    reserve,
    reserveOrJoinActive,
    registerPinned,
    appendTargets,
    saveTargets,
    prepareDispatch,
    claimInlineDelivery,
    settle,
    recordDeliveryFailure,
    cancel,
  };
});

export type AwaitRepository = Effect.Success<typeof makeAwaitRepository>;
