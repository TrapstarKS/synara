import type { MessageId, SynaraWaitedThreadResult, ThreadId, TurnId } from "@synara/contracts";
import { Effect, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeCompletionRepository } from "../agentGateway/completionRepository.ts";
import { makePinnedThreadResultReader } from "../agentGateway/pinnedThreadResult.ts";
import { GatewayToolError } from "../agentGateway/toolRuntime.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import {
  gatedExternalMcpWaitState,
  isBlockedWaitState,
  pollExternalMcpTask,
} from "./waitForTask.ts";

type MessageWaitOutcome = Pick<
  SynaraWaitedThreadResult,
  "runId" | "state" | "terminal" | "summary" | "summaryTruncated" | "error"
>;

export const makeExternalMcpMessageWaiter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const snapshotQuery = yield* ProjectionSnapshotQuery;
  const readResult = yield* makePinnedThreadResultReader({
    snapshotQuery,
    projectionTurns: yield* ProjectionTurnRepository,
    repository: yield* makeCompletionRepository,
  });

  return Effect.fn(function* (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly timeoutMs: number;
    readonly assertActive: () => Effect.Effect<void, GatewayToolError>;
  }) {
    const { threadId, messageId } = input;
    yield* input.assertActive();
    const requests = yield* sql<{ possibleNativeSteer: number }>`
      SELECT request.event_type = 'thread.turn-start-requested'
        AND json_extract(request.payload_json, '$.dispatchMode') = 'steer'
        AND COALESCE(json_extract(sent.payload_json, '$.startsNewTurn'), 0) = 0 AS "possibleNativeSteer"
      FROM orchestration_events AS request
      LEFT JOIN orchestration_events AS sent ON sent.event_id = request.causation_event_id
      WHERE request.aggregate_kind = 'thread' AND request.stream_id = ${threadId}
        AND request.event_type IN ('thread.turn-queued', 'thread.turn-start-requested')
        AND json_extract(request.payload_json, '$.messageId') = ${messageId}
        AND COALESCE(request.command_id, '') NOT GLOB 'server:dispatch-queued-turn:*'
      LIMIT 2
    `;
    if (requests.length === 0) {
      return yield* Effect.fail(
        new GatewayToolError(
          "message_not_found",
          "No dispatched message with this ID exists in this task.",
        ),
      );
    }
    if (requests.length > 1) {
      return yield* Effect.fail(
        new GatewayToolError(
          "ambiguous_message",
          "This message was dispatched more than once. Select an exact runId.",
        ),
      );
    }
    // A native steer has no separate run. A stale steer can still become a new
    // turn, in which case the reactor explicitly binds the user message to it.
    const steer = requests[0]!.possibleNativeSteer === 1;
    const read = (pinnedRunId: TurnId | null): Effect.Effect<MessageWaitOutcome, unknown> =>
      Effect.gen(function* () {
        let runId = pinnedRunId;
        if (runId === null) {
          const matches = steer
            ? yield* sql<{ turnId: TurnId }>`
                SELECT turn_id AS "turnId" FROM projection_thread_messages
                WHERE thread_id = ${threadId} AND message_id = ${messageId}
                  AND role = 'user' AND starts_new_turn = 1 AND turn_id IS NOT NULL`
            : yield* sql<{ turnId: TurnId }>`
                SELECT turn_id AS "turnId" FROM projection_turns
                WHERE thread_id = ${threadId} AND pending_message_id = ${messageId}
                  AND turn_id IS NOT NULL LIMIT 2`;
          if (matches.length > 1) {
            return yield* Effect.fail(
              new GatewayToolError(
                "ambiguous_message",
                "Multiple runs reference this message. Select an exact runId.",
              ),
            );
          }
          runId = matches[0]?.turnId ?? null;
          if (steer && runId === null) {
            return yield* Effect.fail(
              new GatewayToolError(
                "steer_unbound",
                "This steering message has no separate run binding. Read the thread for progress.",
              ),
            );
          }
        }
        const settled = yield* readResult({ threadId, messageId, runId });
        if (settled) return settled;
        // An owner gate holds the whole thread, so it also holds a queued message.
        const shell = yield* snapshotQuery.getThreadShellById(threadId);
        const live = runId === null ? "pending" : "running";
        return {
          runId,
          state: Option.isSome(shell) ? gatedExternalMcpWaitState(shell.value, live) : live,
          terminal: false,
          summary: null,
          summaryTruncated: false,
          error: null,
        };
      });
    const result = yield* pollExternalMcpTask(
      yield* read(null),
      input.timeoutMs,
      input.assertActive,
      (value) => value.terminal || isBlockedWaitState(value.state),
      (value) => read(value.runId),
    );
    return {
      threadId,
      messageId,
      runId: result.runId,
      state: result.state,
      terminal: result.terminal,
      timedOut: !result.terminal && !isBlockedWaitState(result.state),
      summary: result.summary,
      summaryTruncated: result.summaryTruncated,
      error: result.error,
      readTask: { tool: "synara_read_task", arguments: { threadId } },
    };
  });
});
