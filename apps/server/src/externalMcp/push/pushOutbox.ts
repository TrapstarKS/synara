/**
 * External MCP push outbox (BOT-39): idempotent enqueue over `external_mcp_push_outbox`
 * (migration 182) with a per-destination cap on pending items.
 *
 * - Dedupe: `INSERT ... ON CONFLICT (destination_id, dedupe_key) DO NOTHING`, so a replayed
 *   orchestration event never enqueues the same fact twice for a destination.
 * - Scope: an envelope whose project is not in the destination's `projectIds` is stored as
 *   `canceled` (never sent). The row still claims the dedupe key, so replay stays a no-op.
 * - Cap: when a destination has more than `maxPending` `pending` rows, the oldest are marked
 *   `expired` and counted. In-flight (`sending`) rows are never touched here; their lease is
 *   BOT-40's job. TTL, attempt cap and purge are BOT-41.
 *
 * Lease (BOT-40): `claimBatch` moves due `pending` rows to `sending` in one atomic UPDATE,
 * stamping a fresh `claim_owner` token and `lease_until`. A crash mid-send leaves the row in
 * `sending`; `reclaimExpiredLeases` (run at boot and periodically by `startLeaseReclaimer`)
 * returns rows whose lease passed to `pending`. `markReceived` is CAS-guarded by the claim
 * token so a sender whose lease was reclaimed cannot overwrite a newer claim; `markDone` is the
 * ack transition, scoped to the destination. Attempt counting and backoff are BOT-41.
 *
 * Ack (BOT-47): `ackDeliveries` is the `synara_ack_events` path. It moves rows to `done` only
 * when their destination belongs to the calling integration, and reports `{acked, alreadyDone,
 * unknown}`; a row of another integration counts as `unknown`, so the result never reveals
 * whether an ID exists elsewhere. It accepts the same non-terminal states as `markDone`: a bot
 * may ack inside its webhook handler before the sender records `received` (row still
 * `sending`), or after a lease reclaim returned a delivered row to `pending`.
 *
 * `envelope_json` holds only the content-free `synara.event.v1` envelope.
 */
import * as Crypto from "node:crypto";

import type { ExternalMcpPushEnvelope } from "@synara/contracts";
import { Cause, Duration, Effect, Layer, Schedule, type Scope, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ExternalMcpError } from "../Services/ExternalMcpService";

export const PUSH_OUTBOX_MAX_PENDING = 1000;
/** Default delivery TTL written to `expires_at`; BOT-41 enforces it. */
export const PUSH_OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;
/** Default lease for a claimed (`sending`) row. */
export const PUSH_OUTBOX_LEASE_MS = 60 * 1000;
/** Default period of the lease reclaimer. */
export const PUSH_OUTBOX_RECLAIM_INTERVAL_MS = 30 * 1000;

export interface PushOutboxEnqueueInput {
  readonly destinationId: string;
  readonly dedupeKey: string;
  /** The outbox assigns `deliveryId`. */
  readonly envelope: Omit<ExternalMcpPushEnvelope, "deliveryId">;
}

export type PushOutboxEnqueueResult =
  | {
      readonly outcome: "enqueued";
      readonly deliveryId: string;
      /** Oldest pending rows expired by the cap during this enqueue. */
      readonly expiredByCap: number;
    }
  | { readonly outcome: "canceled"; readonly deliveryId: string }
  /** The dedupe key was already stored for this destination; nothing changed. */
  | { readonly outcome: "duplicate" }
  /** The destination no longer exists (removed); nothing is stored. */
  | { readonly outcome: "destination-missing" };

export interface PushOutboxClaimedItem {
  readonly deliveryId: string;
  readonly destinationId: string;
  /** Token that must accompany `markReceived`; a reclaim + re-claim replaces it. */
  readonly claimToken: string;
  readonly envelope: ExternalMcpPushEnvelope;
  readonly attempts: number;
  readonly leaseUntil: string;
}

export interface PushOutboxAckResult {
  /** Rows moved to `done` by this call. */
  readonly acked: number;
  /** Rows of the integration that were already `done`; nothing changed. */
  readonly alreadyDone: number;
  /** Not found, of another integration, or already terminal in another state. */
  readonly unknown: number;
}

export interface PushOutboxShape {
  readonly enqueue: (
    input: PushOutboxEnqueueInput,
  ) => Effect.Effect<PushOutboxEnqueueResult, ExternalMcpError>;
  /**
   * Atomically moves up to `limit` due `pending` rows of a destination (oldest first) to
   * `sending` with a lease of `leaseMs`. Concurrent claims never return the same row.
   */
  readonly claimBatch: (
    destinationId: string,
    limit: number,
    leaseMs?: number,
  ) => Effect.Effect<ReadonlyArray<PushOutboxClaimedItem>, ExternalMcpError>;
  /** Returns `sending` rows whose lease has passed to `pending`; yields the count. */
  readonly reclaimExpiredLeases: Effect.Effect<number, ExternalMcpError>;
  /** `sending` → `received` (delivered, awaiting ack). False when the claim is no longer held. */
  readonly markReceived: (
    deliveryId: string,
    claimToken: string,
  ) => Effect.Effect<boolean, ExternalMcpError>;
  /**
   * Ack: `pending`/`sending`/`received` → `done` for a row of this destination. False when the
   * row is unknown, belongs to another destination, or is already terminal.
   */
  readonly markDone: (
    destinationId: string,
    deliveryId: string,
  ) => Effect.Effect<boolean, ExternalMcpError>;
  /**
   * Integration-scoped, idempotent ack (`synara_ack_events`). Duplicate IDs count once.
   */
  readonly ackDeliveries: (input: {
    readonly integrationId: string;
    readonly deliveryIds: ReadonlyArray<string>;
  }) => Effect.Effect<PushOutboxAckResult, ExternalMcpError>;
  /** Runs `reclaimExpiredLeases` now and then every interval, in a fiber owned by the scope. */
  readonly startLeaseReclaimer: Effect.Effect<void, never, Scope.Scope>;
  /** Process-lifetime count of rows expired by the pending cap. */
  readonly expiredByCapCount: Effect.Effect<number>;
}

export class PushOutbox extends ServiceMap.Service<PushOutbox, PushOutboxShape>()(
  "synara/externalMcp/push/PushOutbox",
) {}

export interface PushOutboxOptions {
  readonly maxPending?: number;
  readonly ttlMs?: number;
  readonly leaseMs?: number;
  readonly reclaimIntervalMs?: number;
  readonly now?: () => Date;
  readonly makeId?: () => string;
}

const parseProjectIds = (json: string): ReadonlySet<string> => {
  try {
    const parsed: unknown = JSON.parse(json);
    return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
};

export const makePushOutbox = (options: PushOutboxOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maxPending = Math.max(1, options.maxPending ?? PUSH_OUTBOX_MAX_PENDING);
    const ttlMs = options.ttlMs ?? PUSH_OUTBOX_TTL_MS;
    const now = options.now ?? (() => new Date());
    const makeId = options.makeId ?? (() => Crypto.randomUUID());
    const defaultLeaseMs = Math.max(1, options.leaseMs ?? PUSH_OUTBOX_LEASE_MS);
    const reclaimIntervalMs = Math.max(
      1,
      options.reclaimIntervalMs ?? PUSH_OUTBOX_RECLAIM_INTERVAL_MS,
    );
    let expiredByCap = 0;

    const storageError = (cause: unknown) =>
      new ExternalMcpError({
        code: "repository_error",
        message: "Could not access the push outbox.",
        status: 500,
        cause,
      });

    const enqueue: PushOutboxShape["enqueue"] = (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const destinations = yield* sql<{ readonly projectIdsJson: string }>`
              SELECT project_ids_json AS "projectIdsJson"
              FROM external_mcp_push_destinations
              WHERE destination_id = ${input.destinationId}`;
            const destination = destinations[0];
            if (!destination) return { outcome: "destination-missing" } as const;

            const inScope = parseProjectIds(destination.projectIdsJson).has(
              input.envelope.projectId,
            );
            const state = inScope ? "pending" : "canceled";
            const deliveryId = makeId();
            const at = now();
            const timestamp = at.toISOString();
            const expiresAt = new Date(at.getTime() + ttlMs).toISOString();
            const envelope: ExternalMcpPushEnvelope = { ...input.envelope, deliveryId };
            const inserted = yield* sql<{ readonly deliveryId: string }>`
              INSERT INTO external_mcp_push_outbox (delivery_id, destination_id, dedupe_key,
                envelope_json, state, next_attempt_at, expires_at, created_at, updated_at)
              VALUES (${deliveryId}, ${input.destinationId}, ${input.dedupeKey},
                ${JSON.stringify(envelope)}, ${state}, ${timestamp}, ${expiresAt},
                ${timestamp}, ${timestamp})
              ON CONFLICT (destination_id, dedupe_key) DO NOTHING
              RETURNING delivery_id AS "deliveryId"`;
            if (inserted.length === 0) return { outcome: "duplicate" } as const;
            if (!inScope) return { outcome: "canceled", deliveryId } as const;

            // Oldest first by insertion order (rowid) so equal timestamps stay deterministic.
            const overflow = yield* sql<{ readonly deliveryId: string }>`
              UPDATE external_mcp_push_outbox
              SET state = 'expired', lease_until = NULL, claim_owner = NULL,
                updated_at = ${timestamp}
              WHERE rowid IN (
                SELECT rowid FROM external_mcp_push_outbox
                WHERE destination_id = ${input.destinationId} AND state = 'pending'
                ORDER BY created_at ASC, rowid ASC
                LIMIT max(0, (
                  SELECT count(*) FROM external_mcp_push_outbox
                  WHERE destination_id = ${input.destinationId} AND state = 'pending'
                ) - ${maxPending})
              )
              RETURNING delivery_id AS "deliveryId"`;
            return { outcome: "enqueued", deliveryId, expiredByCap: overflow.length } as const;
          }),
        )
        .pipe(
          Effect.mapError(storageError),
          Effect.tap((result) =>
            result.outcome === "enqueued" && result.expiredByCap > 0
              ? Effect.sync(() => {
                  expiredByCap += result.expiredByCap;
                }).pipe(
                  Effect.andThen(
                    Effect.logWarning("external MCP push outbox cap reached", {
                      destinationId: input.destinationId,
                      expired: result.expiredByCap,
                    }),
                  ),
                )
              : Effect.void,
          ),
        );

    const claimBatch: PushOutboxShape["claimBatch"] = (destinationId, limit, leaseMs) =>
      Effect.gen(function* () {
        const size = Math.max(0, Math.floor(limit));
        if (size === 0) return [];
        const at = now();
        const timestamp = at.toISOString();
        const leaseUntil = new Date(
          at.getTime() + Math.max(1, leaseMs ?? defaultLeaseMs),
        ).toISOString();
        const claimToken = makeId();
        // One statement: the subquery and the state change run under SQLite's write lock, and
        // `state = 'pending'` is re-checked on the outer UPDATE, so two claimers never share a row.
        const claimed = yield* sql<{
          readonly deliveryId: string;
          readonly envelopeJson: string;
          readonly attempts: number;
          readonly createdAt: string;
          readonly rowId: number;
        }>`
          UPDATE external_mcp_push_outbox
          SET state = 'sending', claim_owner = ${claimToken}, lease_until = ${leaseUntil},
            updated_at = ${timestamp}
          WHERE state = 'pending' AND rowid IN (
            SELECT rowid FROM external_mcp_push_outbox
            WHERE destination_id = ${destinationId} AND state = 'pending'
              AND next_attempt_at <= ${timestamp} AND expires_at > ${timestamp}
            ORDER BY created_at ASC, rowid ASC
            LIMIT ${size}
          )
          RETURNING delivery_id AS "deliveryId", envelope_json AS "envelopeJson", attempts,
            created_at AS "createdAt", rowid AS "rowId"`;
        // RETURNING order is unspecified; restore oldest-first.
        return [...claimed]
          .toSorted((a, b) =>
            a.createdAt === b.createdAt ? a.rowId - b.rowId : a.createdAt < b.createdAt ? -1 : 1,
          )
          .map(
            (row): PushOutboxClaimedItem => ({
              deliveryId: row.deliveryId,
              destinationId,
              claimToken,
              envelope: JSON.parse(row.envelopeJson) as ExternalMcpPushEnvelope,
              attempts: row.attempts,
              leaseUntil,
            }),
          );
      }).pipe(Effect.mapError(storageError));

    const reclaimExpiredLeases: PushOutboxShape["reclaimExpiredLeases"] = Effect.gen(function* () {
      const timestamp = now().toISOString();
      const reclaimed = yield* sql<{ readonly deliveryId: string }>`
          UPDATE external_mcp_push_outbox
          SET state = 'pending', claim_owner = NULL, lease_until = NULL, updated_at = ${timestamp}
          WHERE state = 'sending' AND (lease_until IS NULL OR lease_until <= ${timestamp})
          RETURNING delivery_id AS "deliveryId"`;
      return reclaimed.length;
    }).pipe(
      Effect.mapError(storageError),
      Effect.tap((count) =>
        count > 0
          ? Effect.logInfo("external MCP push outbox reclaimed expired leases", { count })
          : Effect.void,
      ),
    );

    const markReceived: PushOutboxShape["markReceived"] = (deliveryId, claimToken) =>
      Effect.gen(function* () {
        const timestamp = now().toISOString();
        const updated = yield* sql<{ readonly deliveryId: string }>`
          UPDATE external_mcp_push_outbox
          SET state = 'received', lease_until = NULL, updated_at = ${timestamp}
          WHERE delivery_id = ${deliveryId} AND state = 'sending'
            AND claim_owner = ${claimToken}
          RETURNING delivery_id AS "deliveryId"`;
        return updated.length > 0;
      }).pipe(Effect.mapError(storageError));

    const markDone: PushOutboxShape["markDone"] = (destinationId, deliveryId) =>
      Effect.gen(function* () {
        const timestamp = now().toISOString();
        const updated = yield* sql<{ readonly deliveryId: string }>`
          UPDATE external_mcp_push_outbox
          SET state = 'done', claim_owner = NULL, lease_until = NULL, updated_at = ${timestamp}
          WHERE delivery_id = ${deliveryId} AND destination_id = ${destinationId}
            AND state IN ('pending', 'sending', 'received')
          RETURNING delivery_id AS "deliveryId"`;
        return updated.length > 0;
      }).pipe(Effect.mapError(storageError));

    const ackDeliveries: PushOutboxShape["ackDeliveries"] = (input) =>
      Effect.gen(function* () {
        const ids = [...new Set(input.deliveryIds)];
        if (ids.length === 0) return { acked: 0, alreadyDone: 0, unknown: 0 };
        const timestamp = now().toISOString();
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const acked = yield* sql<{ readonly deliveryId: string }>`
              UPDATE external_mcp_push_outbox
              SET state = 'done', claim_owner = NULL, lease_until = NULL,
                updated_at = ${timestamp}
              WHERE delivery_id IN ${sql.in(ids)}
                AND state IN ('pending', 'sending', 'received')
                AND destination_id IN (
                  SELECT destination_id FROM external_mcp_push_destinations
                  WHERE integration_id = ${input.integrationId}
                )
              RETURNING delivery_id AS "deliveryId"`;
            const ackedIds = new Set(acked.map((row) => row.deliveryId));
            const done = yield* sql<{ readonly deliveryId: string }>`
              SELECT delivery_id AS "deliveryId" FROM external_mcp_push_outbox
              WHERE delivery_id IN ${sql.in(ids)} AND state = 'done'
                AND destination_id IN (
                  SELECT destination_id FROM external_mcp_push_destinations
                  WHERE integration_id = ${input.integrationId}
                )`;
            const alreadyDone = done.filter((row) => !ackedIds.has(row.deliveryId)).length;
            return {
              acked: ackedIds.size,
              alreadyDone,
              unknown: ids.length - ackedIds.size - alreadyDone,
            };
          }),
        );
      }).pipe(Effect.mapError(storageError));

    const startLeaseReclaimer: PushOutboxShape["startLeaseReclaimer"] = Effect.forkScoped(
      reclaimExpiredLeases.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("external MCP push outbox lease reclaim failed", {
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.repeat(Schedule.spaced(Duration.millis(reclaimIntervalMs))),
      ),
    ).pipe(Effect.asVoid);

    return {
      enqueue,
      claimBatch,
      reclaimExpiredLeases,
      markReceived,
      markDone,
      ackDeliveries,
      startLeaseReclaimer,
      expiredByCapCount: Effect.sync(() => expiredByCap),
    } satisfies PushOutboxShape;
  });

export const PushOutboxLive = Layer.effect(PushOutbox, makePushOutbox());
