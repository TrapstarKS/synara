// FILE: wsTodoRpc.ts
// Purpose: The Tasks RPC handlers (to-dos, missions, and their event stream).
// Layer: server RPC handlers
//
// Extracted from wsRpc.ts so the Tasks gate is enumerable: every handler built
// here runs behind `whenTasksEnabled`, and the tests drive these handlers
// against a real TodoService. Mission changes reach clients through the
// existing to-do stream (`mission-upserted` / `mission-deleted`), so no
// separate subscription exists.

import { TASKS_UNAVAILABLE_ERROR_CODE, WS_METHODS, WsRpcError } from "@synara/contracts";
import { Effect, Stream } from "effect";

import type { TodoServiceShape } from "./todo/Services/TodoService";
import type { WsStreamSubscription } from "./wsStreamAdmission";

export interface TodoRpcHandlerDeps {
  readonly todoService: TodoServiceShape;
  readonly tasksEnabled: boolean;
  readonly toRpcError: (cause: unknown, fallbackMessage: string) => WsRpcError;
  readonly guardStream: <A, E, R>(
    clientId: number,
    subscription: WsStreamSubscription,
    stream: Stream.Stream<A, E, R>,
  ) => Stream.Stream<A, E | WsRpcError, R>;
}

export const tasksUnavailableError = () =>
  new WsRpcError({
    message: "Tasks is unavailable on this server.",
    code: TASKS_UNAVAILABLE_ERROR_CODE,
    retryable: false,
  });

export const makeTodoRpcHandlers = ({
  todoService,
  tasksEnabled,
  toRpcError,
  guardStream,
}: TodoRpcHandlerDeps) => {
  // Keep refusal handling for hosts that do not offer Tasks.
  const whenTasksEnabled = <A, E, R>(
    effect: () => Effect.Effect<A, E, R>,
    fallbackMessage: string,
  ): Effect.Effect<A, WsRpcError, R> =>
    tasksEnabled
      ? effect().pipe(Effect.mapError((cause) => toRpcError(cause, fallbackMessage)))
      : Effect.fail(tasksUnavailableError());

  return {
    [WS_METHODS.todoList]: () => whenTasksEnabled(() => todoService.list(), "Failed to list tasks"),
    [WS_METHODS.todoCreate]: (input: Parameters<TodoServiceShape["create"]>[0]) =>
      whenTasksEnabled(() => todoService.create(input), "Failed to create task"),
    [WS_METHODS.todoUpdate]: (input: Parameters<TodoServiceShape["update"]>[0]) =>
      whenTasksEnabled(() => todoService.update(input), "Failed to update task"),
    [WS_METHODS.todoDelete]: (input: Parameters<TodoServiceShape["delete"]>[0]) =>
      whenTasksEnabled(() => todoService.delete(input), "Failed to delete task"),
    [WS_METHODS.todoMissionCreate]: (input: Parameters<TodoServiceShape["createMission"]>[0]) =>
      whenTasksEnabled(() => todoService.createMission(input), "Failed to create mission"),
    [WS_METHODS.todoMissionUpdate]: (input: Parameters<TodoServiceShape["updateMission"]>[0]) =>
      whenTasksEnabled(() => todoService.updateMission(input), "Failed to update mission"),
    [WS_METHODS.todoMissionDelete]: (input: Parameters<TodoServiceShape["deleteMission"]>[0]) =>
      whenTasksEnabled(() => todoService.deleteMission(input), "Failed to delete mission"),
    // Carries mission-upserted / mission-deleted alongside the to-do events.
    [WS_METHODS.subscribeTodoEvents]: (_: unknown, { clientId }: { readonly clientId: number }) =>
      tasksEnabled
        ? guardStream(
            clientId,
            { key: "todo.events" },
            todoService.streamChanges.pipe(
              Stream.mapError((cause) => toRpcError(cause, "Task event stream failed")),
            ),
          )
        : Stream.fail(tasksUnavailableError()),
  } as const;
};
