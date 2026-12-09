import {
  EventId,
  MessageId,
  TODO_RESULT_SUMMARY_MAX_LENGTH,
  ThreadId,
  TodoId,
  TurnId,
} from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { projectProviderRuntimeActivities } from "../../orchestration/providerRuntimeActivityProjection.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProviderRuntimeEventRepositoryLive } from "../../persistence/Layers/ProviderRuntimeEvents.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { TodoRepositoryLive } from "../../persistence/Layers/TodoRepository.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import {
  PROVIDER_RUNTIME_INGESTION_CONSUMER,
  ProviderRuntimeEventRepository,
} from "../../persistence/Services/ProviderRuntimeEvents.ts";
import { TodoService } from "../Services/TodoService.ts";
import { makeTodoResultCapture } from "./TodoResultReactor.ts";
import { TodoServiceLive } from "./TodoService.ts";

const layer = it.layer(
  Layer.mergeAll(
    TodoServiceLive.pipe(Layer.provideMerge(TodoRepositoryLive)),
    ProjectionTurnRepositoryLive,
    ProviderRuntimeEventRepositoryLive,
  ).pipe(Layer.provideMerge(SqlitePersistenceMemory)),
);

const minute = (offset: number) => new Date(Date.UTC(2026, 11, 9, 12, offset)).toISOString();

const makeHarness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const todos = yield* TodoService;
  const projectionTurns = yield* ProjectionTurnRepository;
  const runtime = yield* ProviderRuntimeEventRepository;
  const capture = yield* makeTodoResultCapture;
  let eventIndex = 0;

  // A turn that completed natively, was ingested, and left one settled assistant reply.
  const settleTurn = (threadId: ThreadId, runId: string, text: string, requestedAt: string) =>
    Effect.gen(function* () {
      const turnId = TurnId.makeUnsafe(runId);
      yield* projectionTurns.upsertByTurnId({
        threadId,
        turnId,
        pendingMessageId: null,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        assistantMessageId: null,
        state: "completed",
        requestedAt,
        startedAt: requestedAt,
        completedAt: requestedAt,
        checkpointTurnCount: null,
        checkpointRef: null,
        checkpointStatus: null,
        checkpointFiles: [],
      });
      const native = yield* runtime.append({
        type: "turn.completed",
        eventId: EventId.makeUnsafe(`${threadId}:native:${runId}`),
        provider: "codex",
        threadId,
        turnId,
        createdAt: requestedAt,
        payload: { state: "completed" },
      });
      const activity = projectProviderRuntimeActivities(native.event, native.sequence)[0]!;
      eventIndex += 1;
      yield* sql`
        INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, command_id, actor_kind, payload_json, metadata_json)
        VALUES (${`${threadId}:event:${eventIndex}`}, 'thread', ${threadId}, ${eventIndex},
          'thread.activity-appended', ${requestedAt},
          ${`provider:${native.event.eventId}:thread-activity-append:${threadId}:turn.completed:${native.event.eventId}`},
          'provider', ${JSON.stringify({ threadId, activity })}, '{}')
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          thread_id, message_id, turn_id, role, text, text_json,
          is_streaming, source, sequence, created_at, updated_at
        ) VALUES (${threadId}, ${MessageId.makeUnsafe(`${runId}:answer`)}, ${turnId}, 'assistant',
          ${text}, NULL, 0, 'native', ${eventIndex}, ${requestedAt}, ${requestedAt})
      `;
      yield* runtime.advanceConsumerCursorThrough({
        consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
        throughSequence: yield* runtime.getHighWaterSequence,
        updatedAt: requestedAt,
      });
      return turnId;
    });

  const delegated = (id: string, threadId: ThreadId, baseTurnId: TurnId | null) =>
    Effect.gen(function* () {
      const todoId = TodoId.makeUnsafe(id);
      yield* todos.create({ id: todoId, title: `Task ${id}` });
      yield* todos.update({ id: todoId, threadId, delegationBaseTurnId: baseTurnId });
      return todoId;
    });

  const resultOf = (id: TodoId) =>
    todos.list().pipe(Effect.map(({ todos }) => todos.find((todo) => todo.id === id)?.result));

  return { todos, capture, settleTurn, delegated, resultOf };
});

layer("TodoResultReactor", (it) => {
  it.effect("ignores turns not newer than the delegation base, then records the next one", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const threadId = ThreadId.makeUnsafe("thread-base");
      const earlier = yield* h.settleTurn(threadId, "earlier-run", "Earlier work", minute(1));
      const base = yield* h.settleTurn(threadId, "base-run", "Reply before delegation", minute(2));
      const todoId = yield* h.delegated("todo-base", threadId, base);

      assert.strictEqual(yield* h.capture(threadId, base), "skipped");
      assert.strictEqual(yield* h.capture(threadId, earlier), "skipped");
      assert.isNull((yield* h.resultOf(todoId)) ?? null);

      const next = yield* h.settleTurn(threadId, "next-run", "  Shipped the fix.  ", minute(3));
      assert.strictEqual(yield* h.capture(threadId, next), "recorded");
      const result = yield* h.resultOf(todoId);
      assert.strictEqual(result?.summary, "Shipped the fix.");
      assert.strictEqual(result?.turnId, next);
      // The same turn again, or one older than the stored result, leaves it alone.
      assert.strictEqual(yield* h.capture(threadId, next), "skipped");
    }),
  );

  it.effect("truncates the reply to the contract limit and keeps a result for the same turn", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const threadId = ThreadId.makeUnsafe("thread-long");
      const todoId = yield* h.delegated("todo-long", threadId, null);
      const long = `${"a".repeat(TODO_RESULT_SUMMARY_MAX_LENGTH - 2)}😀${"b".repeat(500)}`;
      const turnId = yield* h.settleTurn(threadId, "long-run", long, minute(4));

      assert.strictEqual(yield* h.capture(threadId, turnId), "recorded");
      const summary = (yield* h.resultOf(todoId))?.summary ?? "";
      assert.isAtMost(summary.length, TODO_RESULT_SUMMARY_MAX_LENGTH);
      assert.isTrue(summary.endsWith("…"));
      // The cut never splits the surrogate pair at the boundary.
      assert.isFalse(/[\uD800-\uDBFF]…$/.test(summary));

      // A result the agent stored for this turn is not overwritten by the capture.
      const agentWritten = yield* h.todos.recordResult({
        id: todoId,
        threadId,
        result: {
          summary: "Agent summary",
          turnId: TurnId.makeUnsafe("agent-turn"),
          recordedAt: minute(5),
        },
      });
      assert.isTrue(Option.isSome(agentWritten));
      assert.isTrue(
        Option.isNone(
          yield* h.todos.recordResult({
            id: todoId,
            threadId,
            result: {
              summary: "Again",
              turnId: TurnId.makeUnsafe("agent-turn"),
              recordedAt: minute(6),
            },
          }),
        ),
      );
      assert.strictEqual((yield* h.resultOf(todoId))?.summary, "Agent summary");
    }),
  );

  it.effect("keeps results of to-dos delegated to chats in different worktrees apart", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const threadA = ThreadId.makeUnsafe("thread-worktree-a");
      const threadB = ThreadId.makeUnsafe("thread-worktree-b");
      const todoA = yield* h.delegated("todo-worktree-a", threadA, null);
      const todoB = yield* h.delegated("todo-worktree-b", threadB, null);

      const turnB = yield* h.settleTurn(threadB, "run-b", "Result from worktree B", minute(7));
      assert.strictEqual(yield* h.capture(threadB, turnB), "recorded");
      assert.isNull((yield* h.resultOf(todoA)) ?? null);
      assert.strictEqual((yield* h.resultOf(todoB))?.summary, "Result from worktree B");

      const turnA = yield* h.settleTurn(threadA, "run-a", "Result from worktree A", minute(8));
      // A turn id from another chat never lands on this chat's to-do.
      assert.strictEqual(yield* h.capture(threadA, turnB), "pending");
      assert.strictEqual(yield* h.capture(threadA, turnA), "recorded");
      assert.strictEqual((yield* h.resultOf(todoA))?.summary, "Result from worktree A");
      assert.strictEqual((yield* h.resultOf(todoB))?.summary, "Result from worktree B");
    }),
  );
});
