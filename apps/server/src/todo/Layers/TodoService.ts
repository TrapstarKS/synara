import type { Todo, TodoMission, TodoMissionId, TodoStreamEvent } from "@synara/contracts";
import { applyTodoPatch } from "@synara/shared/todo";
import { Effect, Layer, Option, PubSub, Stream } from "effect";

import { TodoRepository } from "../../persistence/Services/TodoRepository.ts";
import { TodoServiceError } from "../Errors.ts";
import { TodoService, type TodoServiceShape } from "../Services/TodoService.ts";

const TODO_UPDATE_MAX_ATTEMPTS = 3;

function isoNow(): string {
  return new Date().toISOString();
}

/** Keeps updatedAt strictly increasing so clients can merge events by it. */
export function nextTodoUpdatedAt(previousUpdatedAt: string): string {
  const candidate = isoNow();
  const previousTime = Date.parse(previousUpdatedAt);
  const candidateTime = Date.parse(candidate);
  return Number.isFinite(previousTime) && candidateTime <= previousTime
    ? new Date(previousTime + 1).toISOString()
    : candidate;
}

const MISSION_MISSING_MESSAGE = "That mission no longer exists.";

const CHAT_OWNED_ELSEWHERE_MESSAGE = "That chat is already working on another task.";

// The unique index on open to-dos' thread_id rejected a save: a concurrent claim won.
function isChatOwnershipConflict(cause: unknown): boolean {
  for (let current = cause, depth = 0; current && depth < 6; depth += 1) {
    if (current instanceof Error && current.message.includes("idx_todos_open_thread")) {
      return true;
    }
    if (current instanceof Error && current.message.includes("todos.thread_id")) return true;
    current =
      typeof current === "object" && "cause" in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

function toServiceError(message: string) {
  return (cause: unknown) => new TodoServiceError({ message, cause });
}

function keepOrWrap(message: string) {
  return (cause: unknown) =>
    cause instanceof TodoServiceError ? cause : new TodoServiceError({ message, cause });
}

export const TodoServiceLive = Layer.effect(
  TodoService,
  Effect.gen(function* () {
    const repository = yield* TodoRepository;
    const events = yield* PubSub.unbounded<TodoStreamEvent>();
    const publish = (event: TodoStreamEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);

    const list: TodoServiceShape["list"] = () =>
      Effect.all({ todos: repository.list(), missions: repository.listMissions() }).pipe(
        Effect.mapError(toServiceError("Failed to list tasks.")),
      );

    // Only a mission that exists can take to-dos; null (detach) always passes.
    const requireMission = (missionId: TodoMissionId | null | undefined) =>
      missionId == null
        ? Effect.void
        : repository
            .getMissionById({ id: missionId })
            .pipe(
              Effect.flatMap((mission) =>
                Option.isSome(mission)
                  ? Effect.void
                  : Effect.fail(new TodoServiceError({ message: MISSION_MISSING_MESSAGE })),
              ),
            );

    const create: TodoServiceShape["create"] = (input) =>
      Effect.gen(function* () {
        yield* requireMission(input.missionId);
        const now = isoNow();
        const todo: Todo = {
          id: input.id,
          title: input.title,
          notes: input.notes ?? "",
          priority: input.priority ?? "none",
          projectId: input.projectId ?? null,
          dueDate: input.dueDate ?? null,
          threadId: null,
          delegationBaseTurnId: null,
          linkedAt: null,
          completedAt: null,
          createdAt: now,
          updatedAt: now,
          missionId: input.missionId ?? null,
          result: null,
        };
        const inserted = yield* repository.insert(todo);
        if (Option.isSome(inserted)) {
          yield* publish({ type: "todo-upserted", todo: inserted.value });
          return inserted.value;
        }
        // A retried create: the id is already stored, so return that row unchanged.
        const existing = yield* repository.getById({ id: input.id });
        if (Option.isNone(existing)) {
          return yield* new TodoServiceError({ message: "The task was not saved." });
        }
        return existing.value;
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof TodoServiceError
            ? cause
            : new TodoServiceError({ message: "Failed to create the task.", cause }),
        ),
      );

    const update: TodoServiceShape["update"] = (input) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < TODO_UPDATE_MAX_ATTEMPTS; attempt += 1) {
          const current = yield* repository.getById({ id: input.id });
          if (Option.isNone(current)) {
            return yield* new TodoServiceError({ message: "This task no longer exists." });
          }
          if (
            input.expectedThreadId !== undefined &&
            current.value.threadId !== input.expectedThreadId
          ) {
            return yield* new TodoServiceError({
              message: "This task was delegated somewhere else in the meantime.",
            });
          }
          if (input.missionId !== current.value.missionId) {
            yield* requireMission(input.missionId);
          }
          const patched = applyTodoPatch(
            current.value,
            input,
            nextTodoUpdatedAt(current.value.updatedAt),
          );
          // One chat works on one open to-do: both would read the same turns as theirs.
          // Checked on the result, so reopening a done to-do counts as well as linking.
          const linksNewly = patched.threadId !== current.value.threadId;
          const reopens = current.value.completedAt !== null && patched.completedAt === null;
          let next = patched;
          if (
            patched.threadId !== null &&
            patched.completedAt === null &&
            (linksNewly || reopens)
          ) {
            const owners = yield* repository.list();
            const ownedElsewhere = owners.some(
              (todo) =>
                todo.id !== input.id &&
                todo.threadId === patched.threadId &&
                todo.completedAt === null,
            );
            if (ownedElsewhere && linksNewly) {
              return yield* new TodoServiceError({ message: CHAT_OWNED_ELSEWHERE_MESSAGE });
            }
            // Reopening keeps the to-do but gives up a chat another to-do now works in.
            if (ownedElsewhere) {
              next = { ...patched, threadId: null, delegationBaseTurnId: null, linkedAt: null };
            }
          }
          const saved = yield* repository
            .save({ todo: next, expectedUpdatedAt: current.value.updatedAt })
            .pipe(
              // A claim of the same chat landed after the ownership read. A reopen keeps
              // the to-do: retry, and the next read drops the link. A new link fails.
              Effect.catchIf(
                (cause) => !linksNewly && isChatOwnershipConflict(cause),
                () => Effect.succeed(Option.none()),
              ),
            );
          if (Option.isSome(saved)) {
            yield* publish({ type: "todo-upserted", todo: saved.value });
            return saved.value;
          }
        }
        return yield* new TodoServiceError({
          message: "The task changed while it was being saved. Try again.",
        });
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof TodoServiceError
            ? cause
            : isChatOwnershipConflict(cause)
              ? new TodoServiceError({ message: CHAT_OWNED_ELSEWHERE_MESSAGE, cause })
              : new TodoServiceError({ message: "Failed to update the task.", cause }),
        ),
      );

    const recordResult: TodoServiceShape["recordResult"] = (input) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < TODO_UPDATE_MAX_ATTEMPTS; attempt += 1) {
          const current = yield* repository.getById({ id: input.id });
          if (
            Option.isNone(current) ||
            current.value.threadId !== input.threadId ||
            current.value.completedAt !== null ||
            (current.value.result != null && current.value.result.turnId === input.result.turnId)
          ) {
            return Option.none<Todo>();
          }
          const saved = yield* repository.save({
            todo: {
              ...current.value,
              result: input.result,
              updatedAt: nextTodoUpdatedAt(current.value.updatedAt),
            },
            expectedUpdatedAt: current.value.updatedAt,
          });
          if (Option.isSome(saved)) {
            yield* publish({ type: "todo-upserted", todo: saved.value });
            return saved;
          }
        }
        return yield* new TodoServiceError({
          message: "The task changed while its result was being saved.",
        });
      }).pipe(Effect.mapError(keepOrWrap("Failed to record the task result.")));

    const deleteTodo: TodoServiceShape["delete"] = (input) =>
      repository
        .delete(input)
        .pipe(
          Effect.andThen(publish({ type: "todo-deleted", todoId: input.id })),
          Effect.mapError(toServiceError("Failed to delete the task.")),
        );

    const createMission: TodoServiceShape["createMission"] = (input) =>
      Effect.gen(function* () {
        const now = isoNow();
        const inserted = yield* repository.insertMission({
          id: input.id,
          title: input.title,
          notes: input.notes ?? "",
          projectId: input.projectId ?? null,
          completedAt: null,
          createdAt: now,
          updatedAt: now,
        });
        if (Option.isSome(inserted)) {
          yield* publish({ type: "mission-upserted", mission: inserted.value });
          return inserted.value;
        }
        // A retried create: return the stored mission unchanged.
        const existing = yield* repository.getMissionById({ id: input.id });
        if (Option.isNone(existing)) {
          return yield* new TodoServiceError({ message: "The mission was not saved." });
        }
        return existing.value;
      }).pipe(Effect.mapError(keepOrWrap("Failed to create the mission.")));

    const updateMission: TodoServiceShape["updateMission"] = (input) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < TODO_UPDATE_MAX_ATTEMPTS; attempt += 1) {
          const current = yield* repository.getMissionById({ id: input.id });
          if (Option.isNone(current)) {
            return yield* new TodoServiceError({ message: MISSION_MISSING_MESSAGE });
          }
          const updatedAt = nextTodoUpdatedAt(current.value.updatedAt);
          const next: TodoMission = {
            ...current.value,
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.notes !== undefined ? { notes: input.notes } : {}),
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            // Same rule as to-dos: completing again keeps the first instant.
            completedAt:
              input.completed === undefined
                ? current.value.completedAt
                : input.completed
                  ? (current.value.completedAt ?? updatedAt)
                  : null,
            updatedAt,
          };
          const saved = yield* repository.saveMission({
            mission: next,
            expectedUpdatedAt: current.value.updatedAt,
          });
          if (Option.isSome(saved)) {
            yield* publish({ type: "mission-upserted", mission: saved.value });
            return saved.value;
          }
        }
        return yield* new TodoServiceError({
          message: "The mission changed while it was being saved. Try again.",
        });
      }).pipe(Effect.mapError(keepOrWrap("Failed to update the mission.")));

    const deleteMission: TodoServiceShape["deleteMission"] = (input) =>
      Effect.gen(function* () {
        // Row first, so no new to-do can join it; then detach. A retried delete
        // finishes a detach that failed halfway.
        // ponytail: a to-do assigned between the mission check and this delete can keep a
        // dangling missionId; clients treat an unknown mission as none. Use a transaction if that matters.
        yield* repository.deleteMission(input);
        yield* publish({ type: "mission-deleted", missionId: input.id });
        const todos = yield* repository.list();
        for (const todo of todos) {
          if (todo.missionId === input.id) {
            yield* update({ id: todo.id, missionId: null });
          }
        }
      }).pipe(Effect.mapError(keepOrWrap("Failed to delete the mission.")));

    const streamChanges: TodoServiceShape["streamChanges"] = Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading, so no change can land between the snapshot and the feed.
        const subscription = yield* PubSub.subscribe(events);
        const snapshot: TodoStreamEvent = { type: "snapshot", ...(yield* list()) };
        return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription));
      }),
    );

    return {
      list,
      create,
      update,
      recordResult,
      delete: deleteTodo,
      createMission,
      updateMission,
      deleteMission,
      streamChanges,
    } satisfies TodoServiceShape;
  }),
);
