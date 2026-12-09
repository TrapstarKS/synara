import {
  TASKS_UNAVAILABLE_ERROR_CODE,
  TodoId,
  TodoMissionId,
  WS_METHODS,
  type WsRpcError,
} from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Exit, Layer, Queue, Stream } from "effect";

import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { TodoRepositoryLive } from "./persistence/Layers/TodoRepository.ts";
import { TodoServiceLive } from "./todo/Layers/TodoService.ts";
import { TodoService } from "./todo/Services/TodoService.ts";
import { toWsRpcError } from "./wsRpc.ts";
import { makeTodoRpcHandlers, type TodoRpcHandlerDeps } from "./wsTodoRpc.ts";

const layer = it.layer(
  TodoServiceLive.pipe(
    Layer.provideMerge(TodoRepositoryLive),
    Layer.provideMerge(SqlitePersistenceMemory),
  ),
);

const passThroughGuard: TodoRpcHandlerDeps["guardStream"] = (_clientId, _subscription, stream) =>
  stream;

layer("todo RPC handlers", (it) => {
  it.effect("streams mission events and serves the mission calls", () =>
    Effect.gen(function* () {
      const todoService = yield* TodoService;
      const handlers = makeTodoRpcHandlers({
        todoService,
        tasksEnabled: true,
        toRpcError: toWsRpcError,
        guardStream: passThroughGuard,
      });
      const missionId = TodoMissionId.makeUnsafe("ws-mission");
      const todoId = TodoId.makeUnsafe("ws-mission-todo");

      const received = yield* Queue.unbounded<unknown>();
      yield* handlers[WS_METHODS.subscribeTodoEvents]({}, { clientId: 1 }).pipe(
        Stream.runForEach((event) => Queue.offer(received, event)),
        Effect.forkChild,
      );
      const snapshot = yield* Queue.take(received);
      assert.strictEqual((snapshot as { type: string }).type, "snapshot");

      const created = yield* handlers[WS_METHODS.todoMissionCreate]({
        id: missionId,
        title: "Ship the release",
      });
      assert.deepStrictEqual(yield* Queue.take(received), {
        type: "mission-upserted",
        mission: created,
      });

      const renamed = yield* handlers[WS_METHODS.todoMissionUpdate]({
        id: missionId,
        title: "Ship the release notes",
      });
      assert.strictEqual(renamed.title, "Ship the release notes");
      assert.deepStrictEqual(yield* Queue.take(received), {
        type: "mission-upserted",
        mission: renamed,
      });

      yield* handlers[WS_METHODS.todoCreate]({ id: todoId, title: "Draft notes" });
      yield* Queue.take(received);
      yield* handlers[WS_METHODS.todoUpdate]({ id: todoId, missionId });
      yield* Queue.take(received);

      const listed = yield* handlers[WS_METHODS.todoList]();
      assert.isTrue(listed.missions?.some((mission) => mission.id === missionId));

      yield* handlers[WS_METHODS.todoMissionDelete]({ id: missionId });
      assert.deepStrictEqual(yield* Queue.take(received), {
        type: "mission-deleted",
        missionId,
      });
      const detached = yield* Queue.take(received);
      assert.deepInclude(detached as object, { type: "todo-upserted" });
      assert.strictEqual((detached as { todo: { missionId: unknown } }).todo.missionId, null);
    }),
  );

  it.effect("refuses mission calls and the stream when Tasks is off", () =>
    Effect.gen(function* () {
      const todoService = yield* TodoService;
      const handlers = makeTodoRpcHandlers({
        todoService,
        tasksEnabled: false,
        toRpcError: toWsRpcError,
        guardStream: passThroughGuard,
      });
      const missionId = TodoMissionId.makeUnsafe("ws-mission-refused");

      const refusals: ReadonlyArray<Exit.Exit<unknown, WsRpcError>> = [
        yield* Effect.exit(handlers[WS_METHODS.todoMissionCreate]({ id: missionId, title: "x" })),
        yield* Effect.exit(handlers[WS_METHODS.todoMissionUpdate]({ id: missionId, title: "y" })),
        yield* Effect.exit(handlers[WS_METHODS.todoMissionDelete]({ id: missionId })),
        yield* Effect.exit(
          Stream.runCollect(handlers[WS_METHODS.subscribeTodoEvents]({}, { clientId: 1 })),
        ),
      ];
      for (const exit of refusals) {
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.include(JSON.stringify(exit.cause), TASKS_UNAVAILABLE_ERROR_CODE);
        }
      }
      // Refused before reaching the service: nothing was written.
      const listed = yield* todoService.list();
      assert.isFalse(listed.missions?.some((mission) => mission.id === missionId) ?? false);
    }),
  );
});
