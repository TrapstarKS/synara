import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  TODO_RESULT_SUMMARY_MAX_LENGTH,
  Todo,
  TodoCreateInput,
  TodoDueDate,
  TodoMissionCreateInput,
  TodoStreamEvent,
} from "./todo";

describe("TodoDueDate", () => {
  it("accepts real calendar days only", () => {
    const isDueDate = Schema.is(TodoDueDate);
    expect(isDueDate("2026-09-27")).toBe(true);
    expect(isDueDate("2028-02-29")).toBe(true);
    expect(isDueDate("2026-02-29")).toBe(false);
    expect(isDueDate("2026-02-31")).toBe(false);
    expect(isDueDate("2026-13-01")).toBe(false);
    expect(isDueDate("2026-00-10")).toBe(false);
    expect(isDueDate("2026-9-27")).toBe(false);
  });
});

describe("missions", () => {
  const legacyTodo = {
    id: "todo-1",
    title: "Write docs",
    notes: "",
    priority: "none",
    projectId: null,
    dueDate: null,
    threadId: null,
    delegationBaseTurnId: null,
    linkedAt: null,
    completedAt: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
  };
  const mission = {
    id: "mission-1",
    title: "Ship missions",
    notes: "",
    projectId: null,
    completedAt: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
  };
  const decodeTodo = Schema.decodeUnknownSync(Todo);
  const decodeEvent = Schema.decodeUnknownSync(TodoStreamEvent);

  it("decodes to-dos with and without the mission fields", () => {
    expect(decodeTodo(legacyTodo)).not.toHaveProperty("missionId");
    expect(decodeTodo({ ...legacyTodo, missionId: null, result: null })).toMatchObject({
      missionId: null,
      result: null,
    });
    const result = {
      summary: "Done",
      turnId: "turn-1",
      recordedAt: "2026-12-08T11:00:00.000Z",
    };
    expect(decodeTodo({ ...legacyTodo, missionId: "mission-1", result })).toMatchObject({
      missionId: "mission-1",
      result,
    });
  });

  it("caps the recorded result summary", () => {
    const result = {
      summary: "x".repeat(TODO_RESULT_SUMMARY_MAX_LENGTH + 1),
      turnId: null,
      recordedAt: "2026-12-08T11:00:00.000Z",
    };
    expect(() => decodeTodo({ ...legacyTodo, result })).toThrow();
  });

  it("decodes snapshots with and without missions, and the mission events", () => {
    expect(decodeEvent({ type: "snapshot", todos: [legacyTodo] })).not.toHaveProperty("missions");
    expect(decodeEvent({ type: "snapshot", todos: [], missions: [mission] })).toMatchObject({
      missions: [mission],
    });
    expect(decodeEvent({ type: "mission-upserted", mission })).toMatchObject({ mission });
    expect(decodeEvent({ type: "mission-deleted", missionId: "mission-1" })).toMatchObject({
      missionId: "mission-1",
    });
  });

  it("defaults the optional mission create fields", () => {
    expect(
      Schema.decodeUnknownSync(TodoMissionCreateInput)({ id: "mission-1", title: "Ship" }),
    ).toEqual({ id: "mission-1", title: "Ship", notes: "", projectId: null });
    expect(
      Schema.decodeUnknownSync(TodoCreateInput)({ id: "todo-1", title: "A", missionId: "m" }),
    ).toMatchObject({ missionId: "m" });
  });
});
