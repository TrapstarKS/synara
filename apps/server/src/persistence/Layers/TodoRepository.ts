import { Todo, TodoMission, TodoMissionId, TodoResult } from "@synara/contracts";
import { Effect, Layer, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { toPersistenceSqlOrDecodeError } from "../Errors.ts";
import {
  SaveTodoInput,
  SaveTodoMissionInput,
  TodoByIdInput,
  TodoMissionByIdInput,
  TodoRepository,
  type TodoRepositoryShape,
} from "../Services/TodoRepository.ts";

// Rows always carry the mission fields; the result columns read back as one object.
const TodoDbRow = Schema.Struct({
  ...Todo.fields,
  missionId: Schema.NullOr(TodoMissionId),
  result: Schema.NullOr(Schema.fromJsonString(TodoResult)),
});

const mapError = (operation: string, decode = "decodeRow") =>
  Effect.mapError(
    toPersistenceSqlOrDecodeError(
      `TodoRepository.${operation}:query`,
      `TodoRepository.${operation}:${decode}`,
    ),
  );

const makeTodoRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const todoColumns = sql.literal(`
        todo_id AS "id",
        title,
        notes,
        priority,
        project_id AS "projectId",
        due_date AS "dueDate",
        thread_id AS "threadId",
        delegation_base_turn_id AS "delegationBaseTurnId",
        linked_at AS "linkedAt",
        completed_at AS "completedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        mission_id AS "missionId",
        CASE WHEN result_recorded_at IS NULL THEN NULL ELSE json_object(
          'summary', result_summary,
          'turnId', result_turn_id,
          'recordedAt', result_recorded_at
        ) END AS "result"`);
  const missionColumns = sql.literal(`
        mission_id AS "id",
        title,
        notes,
        project_id AS "projectId",
        completed_at AS "completedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt"`);

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: TodoDbRow,
    execute: () => sql`
      SELECT
        ${todoColumns}
      FROM todos
      ORDER BY created_at ASC, todo_id ASC
    `,
  });

  const getRow = SqlSchema.findOneOption({
    Request: TodoByIdInput,
    Result: TodoDbRow,
    execute: ({ id }) => sql`
      SELECT
        ${todoColumns}
      FROM todos
      WHERE todo_id = ${id}
    `,
  });

  const insertRow = SqlSchema.findOneOption({
    Request: Todo,
    Result: TodoDbRow,
    execute: (todo) => sql`
      INSERT INTO todos (
        todo_id,
        title,
        notes,
        priority,
        project_id,
        due_date,
        thread_id,
        delegation_base_turn_id,
        linked_at,
        completed_at,
        created_at,
        updated_at,
        mission_id,
        result_summary,
        result_turn_id,
        result_recorded_at
      )
      VALUES (
        ${todo.id},
        ${todo.title},
        ${todo.notes},
        ${todo.priority},
        ${todo.projectId},
        ${todo.dueDate},
        ${todo.threadId},
        ${todo.delegationBaseTurnId},
        ${todo.linkedAt},
        ${todo.completedAt},
        ${todo.createdAt},
        ${todo.updatedAt},
        ${todo.missionId ?? null},
        ${todo.result?.summary ?? null},
        ${todo.result?.turnId ?? null},
        ${todo.result?.recordedAt ?? null}
      )
      ON CONFLICT (todo_id) DO NOTHING
      RETURNING
        ${todoColumns}
    `,
  });

  const saveRow = SqlSchema.findOneOption({
    Request: SaveTodoInput,
    Result: TodoDbRow,
    execute: ({ todo, expectedUpdatedAt }) => sql`
      UPDATE todos SET
        title = ${todo.title},
        notes = ${todo.notes},
        priority = ${todo.priority},
        project_id = ${todo.projectId},
        due_date = ${todo.dueDate},
        thread_id = ${todo.threadId},
        delegation_base_turn_id = ${todo.delegationBaseTurnId},
        linked_at = ${todo.linkedAt},
        completed_at = ${todo.completedAt},
        updated_at = ${todo.updatedAt},
        mission_id = ${todo.missionId ?? null},
        result_summary = ${todo.result?.summary ?? null},
        result_turn_id = ${todo.result?.turnId ?? null},
        result_recorded_at = ${todo.result?.recordedAt ?? null}
      WHERE todo_id = ${todo.id}
        AND updated_at = ${expectedUpdatedAt}
      RETURNING
        ${todoColumns}
    `,
  });

  const deleteRow = SqlSchema.void({
    Request: TodoByIdInput,
    execute: ({ id }) => sql`
      DELETE FROM todos
      WHERE todo_id = ${id}
    `,
  });

  const listMissionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: TodoMission,
    execute: () => sql`
      SELECT ${missionColumns}
      FROM todo_missions
      ORDER BY created_at ASC, mission_id ASC
    `,
  });

  const getMissionRow = SqlSchema.findOneOption({
    Request: TodoMissionByIdInput,
    Result: TodoMission,
    execute: ({ id }) => sql`
      SELECT ${missionColumns}
      FROM todo_missions
      WHERE mission_id = ${id}
    `,
  });

  const insertMissionRow = SqlSchema.findOneOption({
    Request: TodoMission,
    Result: TodoMission,
    execute: (mission) => sql`
      INSERT INTO todo_missions (
        mission_id, title, notes, project_id, completed_at, created_at, updated_at
      )
      VALUES (
        ${mission.id},
        ${mission.title},
        ${mission.notes},
        ${mission.projectId},
        ${mission.completedAt},
        ${mission.createdAt},
        ${mission.updatedAt}
      )
      ON CONFLICT (mission_id) DO NOTHING
      RETURNING ${missionColumns}
    `,
  });

  const saveMissionRow = SqlSchema.findOneOption({
    Request: SaveTodoMissionInput,
    Result: TodoMission,
    execute: ({ mission, expectedUpdatedAt }) => sql`
      UPDATE todo_missions SET
        title = ${mission.title},
        notes = ${mission.notes},
        project_id = ${mission.projectId},
        completed_at = ${mission.completedAt},
        updated_at = ${mission.updatedAt}
      WHERE mission_id = ${mission.id}
        AND updated_at = ${expectedUpdatedAt}
      RETURNING ${missionColumns}
    `,
  });

  const deleteMissionRow = SqlSchema.void({
    Request: TodoMissionByIdInput,
    execute: ({ id }) => sql`
      DELETE FROM todo_missions
      WHERE mission_id = ${id}
    `,
  });

  return {
    list: () => listRows().pipe(mapError("list", "decodeRows")),
    getById: (input) => getRow(input).pipe(mapError("getById")),
    insert: (todo) => insertRow(todo).pipe(mapError("insert")),
    save: (input) => saveRow(input).pipe(mapError("save")),
    delete: (input) => deleteRow(input).pipe(mapError("delete", "encodeRequest")),
    listMissions: () => listMissionRows().pipe(mapError("listMissions", "decodeRows")),
    getMissionById: (input) => getMissionRow(input).pipe(mapError("getMissionById")),
    insertMission: (mission) => insertMissionRow(mission).pipe(mapError("insertMission")),
    saveMission: (input) => saveMissionRow(input).pipe(mapError("saveMission")),
    deleteMission: (input) =>
      deleteMissionRow(input).pipe(mapError("deleteMission", "encodeRequest")),
  } satisfies TodoRepositoryShape;
});
export const TodoRepositoryLive = Layer.effect(TodoRepository, makeTodoRepository);
