// FILE: todo.ts
// Purpose: Patch semantics for Tasks-view to-dos, shared by the server (authoritative
//          write) and the web client (optimistic update) so both apply edits identically.
// Exports: applyTodoPatch, missionProgress

import type { Todo, TodoMissionId, TodoUpdateInput } from "@synara/contracts";

/**
 * Applies a partial update. `completed` stamps completedAt once (re-completing keeps
 * the original instant) and clears it on reopen; `updatedAt` is the caller's.
 */
export function applyTodoPatch(todo: Todo, patch: TodoUpdateInput, updatedAt: string): Todo {
  const completedAt =
    patch.completed === undefined
      ? todo.completedAt
      : patch.completed
        ? (todo.completedAt ?? updatedAt)
        : null;
  return {
    ...todo,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
    ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
    ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
    ...(patch.dueDate !== undefined ? { dueDate: patch.dueDate } : {}),
    ...(patch.threadId !== undefined ? { threadId: patch.threadId } : {}),
    ...(patch.missionId !== undefined ? { missionId: patch.missionId } : {}),
    ...(patch.threadId !== undefined && patch.threadId !== todo.threadId
      ? { linkedAt: patch.threadId === null ? null : updatedAt }
      : {}),
    // A new link without its own base turn has none: the old one described another chat.
    ...(patch.delegationBaseTurnId !== undefined
      ? { delegationBaseTurnId: patch.delegationBaseTurnId }
      : patch.threadId !== undefined && patch.threadId !== todo.threadId
        ? { delegationBaseTurnId: null }
        : {}),
    completedAt,
    updatedAt,
  };
}

/** A mission's progress is counted from its to-dos, never judged by a model. */
export function missionProgress(
  todos: ReadonlyArray<Todo>,
  missionId: TodoMissionId,
): { readonly completed: number; readonly total: number } {
  let completed = 0;
  let total = 0;
  for (const todo of todos) {
    if (todo.missionId !== missionId) continue;
    total += 1;
    if (todo.completedAt !== null) completed += 1;
  }
  return { completed, total };
}
