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
 * `envelope_json` holds only the content-free `synara.event.v1` envelope.
 */
import * as Crypto from "node:crypto";

import type { ExternalMcpPushEnvelope } from "@synara/contracts";
import { Effect, Layer, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ExternalMcpError } from "../Services/ExternalMcpService";

export const PUSH_OUTBOX_MAX_PENDING = 1000;
/** Default delivery TTL written to `expires_at`; BOT-41 enforces it. */
export const PUSH_OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;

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

export interface PushOutboxShape {
  readonly enqueue: (
    input: PushOutboxEnqueueInput,
  ) => Effect.Effect<PushOutboxEnqueueResult, ExternalMcpError>;
  /** Process-lifetime count of rows expired by the pending cap. */
  readonly expiredByCapCount: Effect.Effect<number>;
}

export class PushOutbox extends ServiceMap.Service<PushOutbox, PushOutboxShape>()(
  "synara/externalMcp/push/PushOutbox",
) {}

export interface PushOutboxOptions {
  readonly maxPending?: number;
  readonly ttlMs?: number;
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
            // A destination left behind by a revoked integration (its secret removal is
            // still pending a retry, BOT-48) counts as missing: nothing new is enqueued.
            const destinations = yield* sql<{ readonly projectIdsJson: string }>`
              SELECT d.project_ids_json AS "projectIdsJson"
              FROM external_mcp_push_destinations d
              WHERE d.destination_id = ${input.destinationId}
                AND NOT EXISTS (
                  SELECT 1 FROM external_mcp_integrations i
                  WHERE i.integration_id = d.integration_id AND i.revoked_at IS NOT NULL
                )`;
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

    return {
      enqueue,
      expiredByCapCount: Effect.sync(() => expiredByCap),
    } satisfies PushOutboxShape;
  });

export const PushOutboxLive = Layer.effect(PushOutbox, makePushOutbox());

/** Outbox states that may still be delivered; revocation moves them to `canceled`. */
const NON_TERMINAL_PUSH_STATES = ["pending", "sending", "received"] as const;

/**
 * Cancels the pending/sending/received deliveries of one destination (BOT-48). Clears the
 * lease so a sender holding a claim cannot complete it. Returns the number canceled.
 */
export const cancelPendingForDestination = (destinationId: string, updatedAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly deliveryId: string }>`
      UPDATE external_mcp_push_outbox
      SET state = 'canceled', lease_until = NULL, claim_owner = NULL, updated_at = ${updatedAt}
      WHERE destination_id = ${destinationId}
        AND state IN ${sql.in(NON_TERMINAL_PUSH_STATES)}
      RETURNING delivery_id AS "deliveryId"`;
    return rows.length;
  });
