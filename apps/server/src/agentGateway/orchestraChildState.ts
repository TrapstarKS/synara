/**
 * ORQ-27: every way an Orchestra worker run ends reaches the orchestrator as a
 * typed ORQ-03 state with a reason, inline and in the continuation. The pinned
 * reader keeps the public wait contract (completed | error | interrupted); this
 * module refines "interrupted" into a user interruption versus a cancellation
 * (agent, system, deletion or a stop before the provider started).
 */
import type { SynaraWaitedThreadResult } from "@synara/contracts";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import type { OrchestraChildState } from "./orchestraResult.ts";
import {
  AWAITED_QUEUED_TASK_CANCELLED,
  AWAITED_RUN_UNAVAILABLE,
  AWAITED_TASK_CANCELLED_BEFORE_START,
  AWAITED_TASK_DELETED,
  makeNativeTurnCompletionReader,
} from "./pinnedThreadResult.ts";

export type OrchestraTerminalState = Exclude<OrchestraChildState, "running">;

/** Model-facing reason for each terminal state. Synara text, not child output. */
export const ORCHESTRA_STATE_NOTES = {
  completed:
    "The worker finished. Check its result against the done criteria before relying on it.",
  completedEmpty:
    "The worker finished without a final message. Treat its work as unverified: read the thread or check the workspace before relying on it.",
  failed:
    "The worker failed (see Error). It did not finish the task; do not invent its result. Report the failure, do the work yourself, or delegate again with a corrected brief.",
  interrupted:
    "The user interrupted the worker. Its output is partial. Do not redo or resume the task unless the user asks.",
  cancelled:
    "The worker was cancelled before it finished. Any output is partial; do not treat the task as done.",
} as const;

export const orchestraStateNote = (state: OrchestraTerminalState, resultText: string | null) =>
  state === "completed" && (resultText ?? "").trim() === ""
    ? ORCHESTRA_STATE_NOTES.completedEmpty
    : ORCHESTRA_STATE_NOTES[state];

const CANCELLED_ERRORS: ReadonlySet<string> = new Set([
  AWAITED_TASK_DELETED,
  AWAITED_RUN_UNAVAILABLE,
  AWAITED_QUEUED_TASK_CANCELLED,
  AWAITED_TASK_CANCELLED_BEFORE_START,
]);

export const makeOrchestraChildStateReader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const readNativeCompletion = yield* makeNativeTurnCompletionReader;

  /** Who asked the latest stop of this run: a user, or an agent/system/server. */
  const lastStopOrigin = (threadId: string, runId: string | null) =>
    sql<{ origin: string }>`
      SELECT CASE
          WHEN json_extract(stop.payload_json, '$.requestedBy') = 'user' THEN 'user'
          WHEN json_extract(stop.payload_json, '$.requestedBy') IN ('agent', 'system')
            OR stop.command_id LIKE 'agent:%' OR stop.command_id LIKE 'server:%'
            OR stop.command_id IS NULL THEN 'agent'
          ELSE 'user'
        END AS origin
      FROM orchestration_events AS stop
      WHERE stop.stream_id = ${threadId}
        AND stop.event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested',
          'thread.archived')
        AND (stop.event_type <> 'thread.turn-interrupt-requested'
          OR json_extract(stop.payload_json, '$.turnId') IS NULL
          OR json_extract(stop.payload_json, '$.turnId') = ${runId})
        AND stop.sequence > COALESCE((SELECT MAX(sequence) FROM orchestration_events
          WHERE stream_id = ${threadId} AND event_type = 'thread.turn-start-requested'), 0)
      ORDER BY stop.sequence DESC LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]?.origin ?? null));

  return (result: SynaraWaitedThreadResult): Effect.Effect<OrchestraTerminalState, unknown> =>
    Effect.gen(function* () {
      if (result.state === "completed") return "completed";
      if (result.state === "error") return "failed";
      if (result.state !== "interrupted") return "failed";
      if (result.error !== null && CANCELLED_ERRORS.has(result.error)) return "cancelled";
      const origin = yield* lastStopOrigin(result.threadId, result.runId);
      if (origin === "user") return "interrupted";
      if (origin === "agent") return "cancelled";
      if (result.runId === null) return "interrupted";
      const native = yield* readNativeCompletion(result.threadId, result.runId);
      return native?.state === "cancelled" ? "cancelled" : "interrupted";
    });
});

export type OrchestraChildStateReader = Effect.Success<typeof makeOrchestraChildStateReader>;
