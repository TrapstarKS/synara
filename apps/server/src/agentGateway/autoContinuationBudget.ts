import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeNoticeRepository } from "./noticeRepository.ts";

/** D17 (inferred; calibrate): automatic continuations a thread may receive per window. */
export const AUTO_CONTINUATIONS_PER_WINDOW = 3;
export const AUTO_CONTINUATION_WINDOW_MS = 60 * 60 * 1000;
/**
 * Child updates (the implicit waits Synara arms for the children a thread created) have
 * their own hourly cap. Each one carries at least one finished child run, so the cap only
 * stops a creator/child ping-pong; a hub coordinator with many workers stays informed
 * instead of being held for up to an hour after the third update. Child updates do not
 * count against the cap of other continuations, and those do not count against this one.
 */
export const AUTO_CHILD_UPDATES_PER_WINDOW = 30;
/**
 * D17: creator→child depth at which automatic continuations stop. A thread the user
 * started is depth 0, a child it created is 1, and that child's child is 2.
 */
export const AUTO_CONTINUATION_MAX_DEPTH = 2;
export const AUTO_BUDGET_NOTICE = "auto-budget";

export type AutoContinuationVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "depth" | "rate" };

/**
 * Budget for continuations Synara starts without the user: wait resumes and wave wakes.
 * Everything is counted from durable rows (dispatched waits and accepted wake receipts),
 * so the budget survives a restart. A refused continuation is not dispatched and stays
 * pending; the caller gets one `auto-budget` notice for it.
 */
export const makeAutoContinuationBudget = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const notices = yield* makeNoticeRepository;

  /** Synara-created ancestry only; the cap also stops a corrupt cycle. */
  const depthOf = (threadId: string) =>
    sql<{ depth: number }>`WITH RECURSIVE lineage(thread_id, depth) AS (
        SELECT source_thread_id, 1 FROM projection_threads
        WHERE thread_id = ${threadId} AND creation_source = 'synara_mcp'
          AND source_thread_id IS NOT NULL
        UNION ALL
        SELECT parent.source_thread_id, lineage.depth + 1
        FROM lineage JOIN projection_threads AS parent ON parent.thread_id = lineage.thread_id
        WHERE parent.creation_source = 'synara_mcp' AND parent.source_thread_id IS NOT NULL
          AND lineage.depth < ${AUTO_CONTINUATION_MAX_DEPTH}
      )
      SELECT COALESCE(MAX(depth), 0) AS depth FROM lineage`.pipe(
      Effect.map((rows) => rows[0]?.depth ?? 0),
    );

  /** Continuations already started for the thread in the window, plus any still in flight. */
  const recentCount = (
    threadId: string,
    continuationId: string,
    cutoff: string,
    childUpdate: boolean,
  ) =>
    sql<{ count: number }>`SELECT
        (SELECT count(*) FROM agent_gateway_waits
          WHERE caller_thread_id = ${threadId} AND wait_id <> ${continuationId}
            AND (CASE WHEN json_valid(request_json)
              THEN json_extract(request_json, '$.auto') IS 1 ELSE 0 END) = ${childUpdate ? 1 : 0}
            AND ((state = 'dispatched' AND settled_at >= ${cutoff}) OR state = 'dispatching'))
        + (SELECT count(*) FROM orchestration_command_receipts
          WHERE ${childUpdate ? 0 : 1} = 1
            AND aggregate_kind = 'thread' AND aggregate_id = ${threadId}
            AND command_id LIKE 'gateway-wake:%' AND command_id <> ${`gateway-wake:${continuationId}`}
            AND status = 'accepted' AND accepted_at >= ${cutoff}) AS count`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
    );

  /**
   * Decides whether the continuation `continuationId` (a wait id or a wave operation id)
   * may resume `threadId` now. Call it before freezing or dispatching the continuation.
   */
  const admit = (input: {
    readonly threadId: string;
    readonly continuationId: string;
    readonly now?: Date;
    /** An implicit child-update wait: counted against its own hourly cap. */
    readonly childUpdate?: boolean;
  }) =>
    Effect.gen(function* () {
      const now = input.now ?? new Date();
      const childUpdate = input.childUpdate === true;
      const limitPerHour = childUpdate
        ? AUTO_CHILD_UPDATES_PER_WINDOW
        : AUTO_CONTINUATIONS_PER_WINDOW;
      const depth = yield* depthOf(input.threadId);
      const recent =
        depth >= AUTO_CONTINUATION_MAX_DEPTH
          ? 0
          : yield* recentCount(
              input.threadId,
              input.continuationId,
              new Date(now.getTime() - AUTO_CONTINUATION_WINDOW_MS).toISOString(),
              childUpdate,
            );
      const reason =
        depth >= AUTO_CONTINUATION_MAX_DEPTH ? "depth" : recent >= limitPerHour ? "rate" : null;
      if (reason === null) return { allowed: true } as AutoContinuationVerdict;
      const inserted = yield* notices.insert({
        scope: "thread",
        scopeId: input.threadId,
        threadId: input.threadId,
        kind: AUTO_BUDGET_NOTICE,
        dedupeKey: `thread:${input.threadId}:auto-budget:${input.continuationId}`,
        payload: {
          reason,
          continuationId: input.continuationId,
          depth,
          maxDepth: AUTO_CONTINUATION_MAX_DEPTH,
          recentContinuations: recent,
          limitPerHour,
          detail:
            reason === "depth"
              ? "Synara does not resume a thread this deep in a delegation chain automatically. Its results are kept until the user continues the thread."
              : "Synara paused automatic continuations for this thread: the hourly limit was reached. The pending continuation resumes once the window frees up.",
        },
      });
      // Ids and counts only: thread content never reaches the log.
      if (inserted)
        yield* Effect.logWarning("automatic continuation over budget", {
          threadId: input.threadId,
          continuationId: input.continuationId,
          reason,
          depth,
          recent,
        });
      return { allowed: false, reason } as AutoContinuationVerdict;
    });

  return { admit, depthOf };
});

export type AutoContinuationBudget = Effect.Success<typeof makeAutoContinuationBudget>;
