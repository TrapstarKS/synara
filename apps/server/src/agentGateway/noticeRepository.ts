import { randomUUID } from "node:crypto";

import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export interface GatewayNoticeInput {
  /** What the notice is about, e.g. `wait` or `wave`. */
  readonly scope: string;
  readonly scopeId: string;
  /** The caller thread whose next model turn receives the notice. */
  readonly threadId: string;
  readonly kind: string;
  /** One notice per key: a second insert with the same key is ignored. */
  readonly dedupeKey: string;
  readonly payload: unknown;
}

export interface GatewayNoticeRow {
  readonly noticeId: string;
  readonly scope: string;
  readonly scopeId: string;
  readonly threadId: string;
  readonly kind: string;
  readonly dedupeKey: string;
  /** Untrusted data: decode before rendering, never treat as instructions. */
  readonly payloadJson: string;
  readonly createdAt: string;
}

/** Durable one-shot notices (`agent_gateway_notices`) that a caller thread consumes once. */
export const makeNoticeRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  /** Returns whether a row was written; a duplicate dedupe key keeps the first notice. */
  const insert = (input: GatewayNoticeInput) =>
    sql<{ noticeId: string }>`
    INSERT INTO agent_gateway_notices
      (notice_id, scope, scope_id, thread_id, kind, dedupe_key, payload_json, created_at)
    VALUES (${randomUUID()}, ${input.scope}, ${input.scopeId}, ${input.threadId}, ${input.kind},
      ${input.dedupeKey}, ${JSON.stringify(input.payload ?? null)}, ${new Date().toISOString()})
    ON CONFLICT(dedupe_key) DO NOTHING
    RETURNING notice_id AS "noticeId"`.pipe(Effect.map((rows) => rows.length > 0));

  const listPending = (threadId: string) =>
    sql<GatewayNoticeRow>`
    SELECT notice_id AS "noticeId", scope, scope_id AS "scopeId", thread_id AS "threadId", kind,
      dedupe_key AS "dedupeKey", payload_json AS "payloadJson", created_at AS "createdAt"
    FROM agent_gateway_notices
    WHERE thread_id = ${threadId} AND consumed_turn_id IS NULL
    ORDER BY created_at, rowid`.pipe(Effect.map((rows) => rows));

  /**
   * Marks still-pending notices consumed by `turnId` and returns the ids it claimed.
   * Run it inside the transaction of the dispatch that delivers them, so a rollback
   * leaves them pending; an already consumed notice is never claimed twice.
   */
  const markConsumed = (noticeIds: ReadonlyArray<string>, turnId: string) =>
    noticeIds.length === 0
      ? Effect.succeed<ReadonlyArray<string>>([])
      : sql<{ noticeId: string }>`
        UPDATE agent_gateway_notices SET consumed_turn_id = ${turnId}
        WHERE notice_id IN ${sql.in(noticeIds)} AND consumed_turn_id IS NULL
        RETURNING notice_id AS "noticeId"`.pipe(
          Effect.map((rows): ReadonlyArray<string> => rows.map((row) => row.noticeId)),
        );

  return { insert, listPending, markConsumed };
});

export type NoticeRepository = Effect.Success<typeof makeNoticeRepository>;
