import type {
  Todo,
  TodoCreateInput,
  TodoDeleteInput,
  TodoListResult,
  TodoMission,
  TodoMissionCreateInput,
  TodoMissionDeleteInput,
  TodoMissionUpdateInput,
  TodoResult,
  TodoStreamEvent,
  TodoUpdateInput,
} from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect, Option, Stream } from "effect";

import type { TodoServiceError } from "../Errors.ts";

export interface TodoServiceShape {
  readonly list: () => Effect.Effect<TodoListResult, TodoServiceError>;
  /** Idempotent per id: retrying a create returns the stored to-do unchanged. */
  readonly create: (input: TodoCreateInput) => Effect.Effect<Todo, TodoServiceError>;
  readonly update: (input: TodoUpdateInput) => Effect.Effect<Todo, TodoServiceError>;
  /**
   * Stores a delegated chat's result on the open to-do still linked to `threadId`.
   * None (and nothing written) when the to-do is gone, done, linked elsewhere, or
   * already holds a result for that turn, so a result the agent recorded is kept.
   */
  readonly recordResult: (input: {
    readonly id: Todo["id"];
    readonly threadId: NonNullable<Todo["threadId"]>;
    readonly result: TodoResult;
  }) => Effect.Effect<Option.Option<Todo>, TodoServiceError>;
  readonly delete: (input: TodoDeleteInput) => Effect.Effect<void, TodoServiceError>;
  /** Idempotent per id, like `create`. */
  readonly createMission: (
    input: TodoMissionCreateInput,
  ) => Effect.Effect<TodoMission, TodoServiceError>;
  readonly updateMission: (
    input: TodoMissionUpdateInput,
  ) => Effect.Effect<TodoMission, TodoServiceError>;
  /** Deletes the mission and detaches its to-dos (`missionId` back to null); they stay. */
  readonly deleteMission: (input: TodoMissionDeleteInput) => Effect.Effect<void, TodoServiceError>;
  /** A snapshot of every to-do and mission, then each change after it. */
  readonly streamChanges: Stream.Stream<TodoStreamEvent, TodoServiceError>;
}

export class TodoService extends ServiceMap.Service<TodoService, TodoServiceShape>()(
  "synara/todo/Services/TodoService",
) {}
