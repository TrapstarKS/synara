/**
 * TodoResultReactorLive - records a delegated chat's reply as its to-do's result.
 *
 * When a chat linked to an open to-do settles a turn newer than the to-do's
 * `delegationBaseTurnId`, the turn's final assistant text is stored, truncated to
 * the contract limit, in the to-do's `result`. Only natively completed turns count
 * (the same trusted provider record `synara_await_threads` reads). A result already
 * stored for that turn, such as one the agent wrote itself, is kept.
 *
 * The text is untrusted model output: it is stored as plain text and never
 * authorizes anything.
 *
 * @module TodoResultReactorLive
 */
import {
  type OrchestrationEvent,
  TODO_RESULT_SUMMARY_MAX_LENGTH,
  type ThreadId,
  type Todo,
  type TurnId,
} from "@synara/contracts";
import { makeDrainableWorker, startDrainableWorkerProducers } from "@synara/shared/DrainableWorker";
import { unicodeSafeEndOffset } from "@synara/shared/text";
import { Cause, Duration, Effect, Layer, Schema, type Scope, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeNativeTurnCompletionReader } from "../../agentGateway/pinnedThreadResult.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import {
  joinMessageTextChunks,
  selectPinnedMessageTextChunks,
} from "../../persistence/messageTextChunks.ts";
import { PROVIDER_RUNTIME_INGESTION_CONSUMER } from "../../persistence/Services/ProviderRuntimeEvents.ts";
import { TodoService } from "../Services/TodoService.ts";
import { TodoResultReactor, type TodoResultReactorShape } from "../Services/TodoResultReactor.ts";

const TODO_RESULT_REACTOR_CAPACITY = 128;
// Runtime ingestion acknowledges a completed turn only after its events are projected,
// so the completion event itself usually arrives before the turn reads as settled.
const SETTLE_RETRY_DELAY = Duration.millis(500);
const SETTLE_MAX_ATTEMPTS = 20;

/** Plain text cut to the contract limit, ending in an ellipsis when cut. */
export function truncateTodoResultSummary(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= TODO_RESULT_SUMMARY_MAX_LENGTH) return trimmed;
  const end = unicodeSafeEndOffset(trimmed, TODO_RESULT_SUMMARY_MAX_LENGTH - 1);
  return `${trimmed.slice(0, end).trimEnd()}…`;
}

export type TodoResultCaptureOutcome = "recorded" | "skipped" | "pending";

const AssistantText = Schema.Struct({
  text: Schema.String,
  encodedText: Schema.NullOr(Schema.fromJsonString(Schema.String)),
  textChunks: Schema.fromJsonString(Schema.Array(Schema.String)),
  hasStreaming: Schema.Number,
});

/** Captures one settled turn of one thread into the open to-do linked to it. */
export const makeTodoResultCapture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const todoService = yield* TodoService;
  const readNativeCompletion = yield* makeNativeTurnCompletionReader;

  const isNewerThan = (threadId: ThreadId, turnId: TurnId, otherTurnId: TurnId | null) =>
    otherTurnId === null
      ? Effect.succeed(true)
      : otherTurnId === turnId
        ? Effect.succeed(false)
        : sql<{ newer: number }>`
            SELECT candidate.requested_at > other.requested_at AS newer
            FROM projection_turns AS candidate
            JOIN projection_turns AS other ON other.thread_id = candidate.thread_id
              AND other.turn_id = ${otherTurnId}
            WHERE candidate.thread_id = ${threadId} AND candidate.turn_id = ${turnId}
          `.pipe(
            // A turn no longer projected (reverted or never seen) cannot outrank this one.
            Effect.map((rows) => rows[0] === undefined || rows[0].newer === 1),
          );

  return (threadId: ThreadId, turnId: TurnId): Effect.Effect<TodoResultCaptureOutcome, unknown> =>
    Effect.gen(function* () {
      // One chat works on one open to-do (unique index), so this is at most one row.
      const todo: Todo | undefined = (yield* todoService.list()).todos.find(
        (entry) => entry.threadId === threadId && entry.completedAt === null,
      );
      if (!todo || todo.result?.turnId === turnId) return "skipped";
      const projected = yield* sql<{ count: number }>`
        SELECT count(*) AS count FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id = ${turnId}
      `;
      if (projected[0]?.count !== 1) return "pending";
      // The chat's state up to the delegation base belongs to earlier work, not this to-do.
      if (!(yield* isNewerThan(threadId, turnId, todo.delegationBaseTurnId))) return "skipped";
      if (!(yield* isNewerThan(threadId, turnId, todo.result?.turnId ?? null))) return "skipped";

      const completion = yield* readNativeCompletion(threadId, turnId);
      if (!completion) return "pending";
      if (completion.state !== "completed") return "skipped";
      const pendingOutput = (yield* sql<{ count: number }>`
        SELECT count(*) AS count FROM provider_runtime_events
        WHERE thread_id = ${threadId} AND turn_id = ${turnId}
          AND sequence > COALESCE((SELECT last_acked_sequence
            FROM provider_runtime_event_consumers
            WHERE consumer_name = ${PROVIDER_RUNTIME_INGESTION_CONSUMER}), 0)
      `)[0]?.count;
      if (pendingOutput !== 0) return "pending";

      const row = (yield* sql`
        SELECT message.text, message.text_json AS "encodedText",
          ${selectPinnedMessageTextChunks(sql, "message")},
          EXISTS (SELECT 1 FROM projection_thread_messages AS streaming
            WHERE streaming.thread_id = message.thread_id AND streaming.turn_id = message.turn_id
              AND streaming.role = 'assistant' AND streaming.is_streaming = 1) AS "hasStreaming"
        FROM projection_thread_messages AS message
        LEFT JOIN projection_turns AS turn ON turn.thread_id = message.thread_id
          AND turn.turn_id = message.turn_id
        WHERE message.thread_id = ${threadId} AND message.turn_id = ${turnId}
          AND message.role = 'assistant'
        ORDER BY CASE WHEN message.message_id = turn.assistant_message_id THEN 1 ELSE 0 END DESC,
          CASE WHEN message.sequence IS NULL THEN 0 ELSE 1 END DESC,
          message.sequence DESC, message.created_at DESC, message.message_id DESC
        LIMIT 1
      `)[0];
      if (!row) return "skipped";
      const stored = yield* Schema.decodeUnknownEffect(AssistantText)(row);
      if (stored.hasStreaming === 1) return "pending";
      const summary = truncateTodoResultSummary(joinMessageTextChunks(stored));
      if (summary.length === 0) return "skipped";

      const saved = yield* todoService.recordResult({
        id: todo.id,
        threadId,
        result: { summary, turnId, recordedAt: new Date().toISOString() },
      });
      return saved._tag === "Some" ? "recorded" : "skipped";
    });
});

interface CaptureJob {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly attempt: number;
}

const keyOf = (job: CaptureJob) => `${job.threadId}\0${job.turnId}`;

const completedTurnOf = (event: OrchestrationEvent): CaptureJob | null => {
  if (event.type !== "thread.activity-appended") return null;
  const { activity, threadId } = event.payload;
  // Only a candidate: the capture re-reads the trusted provider record before using it.
  if (activity.kind !== "turn.completed" || activity.turnId === null) return null;
  return { threadId, turnId: activity.turnId, attempt: 0 };
};

const make = Effect.gen(function* () {
  const orchestrationEngine = yield* OrchestrationEngineService;
  const todoService = yield* TodoService;
  const sql = yield* SqlClient.SqlClient;
  const capture = yield* makeTodoResultCapture;
  let retryScope: Scope.Scope | null = null;

  const queued = new Set<string>();

  const process = (job: CaptureJob): Effect.Effect<void> =>
    capture(job.threadId, job.turnId).pipe(
      Effect.flatMap((outcome) =>
        outcome === "pending" && job.attempt + 1 < SETTLE_MAX_ATTEMPTS && retryScope !== null
          ? Effect.sleep(SETTLE_RETRY_DELAY).pipe(
              Effect.andThen(enqueue({ ...job, attempt: job.attempt + 1 })),
              Effect.forkIn(retryScope),
              Effect.asVoid,
            )
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("todo result reactor failed to capture a turn", {
              threadId: job.threadId,
              turnId: job.turnId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const worker = yield* makeDrainableWorker(
    (job: CaptureJob) =>
      process(job).pipe(Effect.ensuring(Effect.sync(() => queued.delete(keyOf(job))))),
    { capacity: TODO_RESULT_REACTOR_CAPACITY },
  );

  function enqueue(job: CaptureJob): Effect.Effect<void> {
    return Effect.suspend(() => {
      const key = keyOf(job);
      if (queued.has(key)) return Effect.void;
      queued.add(key);
      return worker.enqueue(job).pipe(
        Effect.tap((accepted) => (accepted ? Effect.void : Effect.sync(() => queued.delete(key)))),
        Effect.asVoid,
      );
    });
  }

  // A turn that settled while the server was down is picked up on the next start.
  const recover = Effect.gen(function* () {
    const linked = (yield* todoService.list()).todos.filter(
      (todo) => todo.threadId !== null && todo.completedAt === null,
    );
    for (const todo of linked) {
      const latest = (yield* sql<{ turnId: TurnId }>`
        SELECT turn_id AS "turnId" FROM projection_turns
        WHERE thread_id = ${todo.threadId} AND turn_id IS NOT NULL AND state = 'completed'
        ORDER BY requested_at DESC, turn_id DESC LIMIT 1
      `)[0];
      if (latest && todo.threadId !== null) {
        yield* enqueue({ threadId: todo.threadId, turnId: latest.turnId, attempt: 0 });
      }
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("todo result reactor recovery failed", {
            cause: Cause.pretty(cause),
          }),
    ),
  );

  const start: TodoResultReactorShape["start"] = Effect.fn(function* () {
    retryScope = yield* Effect.scope;
    yield* startDrainableWorkerProducers(
      worker,
      Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
          const job = completedTurnOf(event);
          return job ? enqueue(job) : Effect.void;
        }),
      ).pipe(Effect.asVoid),
    );
    yield* recover;
  });

  return { start, drain: worker.drain } satisfies TodoResultReactorShape;
});

export const TodoResultReactorLive = Layer.effect(TodoResultReactor, make);
