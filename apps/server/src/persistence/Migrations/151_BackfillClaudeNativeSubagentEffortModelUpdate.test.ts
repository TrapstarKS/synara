import {
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
  type ClaudeModelSelection,
  type ModelSelection,
  type OrchestrationEvent,
  type OrchestrationThreadActivity,
} from "@synara/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { OrchestrationEventStoreLive } from "../Layers/OrchestrationEventStore.ts";
import { OrchestrationEventStore } from "../Services/OrchestrationEventStore.ts";
import {
  ORCHESTRATION_PROJECTOR_NAMES,
  OrchestrationProjectionPipelineLive,
} from "../../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionPipeline } from "../../orchestration/Services/ProjectionPipeline.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import backfill121 from "./121_BackfillClaudeNativeSubagentEffort.ts";
import backfill from "./151_BackfillClaudeNativeSubagentEffortModelUpdate.ts";
import ProjectionThreadsTrapFastModeMigration from "./152_ProjectionThreadsTrapFastMode.ts";
import ProjectionThreadsOrchestraMigration from "./158_ProjectionThreadsOrchestra.ts";

const testLayer = OrchestrationProjectionPipelineLive.pipe(
  Layer.provideMerge(OrchestrationEventStoreLive),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "170-model-update-effort" })),
  Layer.provideMerge(NodeSqliteClient.layerMemory()),
  Layer.provideMerge(NodeServices.layer),
);

const low: ClaudeModelSelection = {
  provider: "claudeAgent",
  model: "claude-opus-4-6",
  options: { effort: "low", fastMode: true },
};
const at = "2026-10-30T10:00:00.000Z";

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* OrchestrationEventStore;
  const pipeline = yield* OrchestrationProjectionPipeline;
  yield* runMigrations({ toMigrationInclusive: 169 });
  // Current projection code writes the columns of migrations 171 and 177; apply them without
  // recording them so 170 still runs next.
  yield* ProjectionThreadsTrapFastModeMigration;
  yield* ProjectionThreadsOrchestraMigration;
  let counter = 0;
  const projectId = ProjectId.makeUnsafe("project-170");
  const base = (threadId: ThreadId, command: string) => ({
    eventId: EventId.makeUnsafe(`event-170-${++counter}`),
    aggregateKind: "thread" as const,
    aggregateId: threadId,
    occurredAt: at,
    commandId: CommandId.makeUnsafe(command),
    causationEventId: null,
    correlationId: null,
    metadata: {},
  });
  const append = (event: Omit<OrchestrationEvent, "sequence">) =>
    store.append(event).pipe(Effect.tap((saved) => pipeline.projectEvent(saved)));

  yield* append({
    ...base(ThreadId.makeUnsafe("unused"), "server:project-170"),
    type: "project.created",
    aggregateKind: "project",
    aggregateId: projectId,
    payload: {
      projectId,
      title: "Project 170",
      workspaceRoot: "/tmp/project-170",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });

  const create = (threadId: ThreadId, parentId: ThreadId | null = null) =>
    append({
      ...base(
        threadId,
        parentId
          ? `provider:spawn-${counter}:subagent-thread-create:${threadId}`
          : `server:create-${threadId}`,
      ),
      type: "thread.created",
      payload: {
        threadId,
        projectId,
        title: "Child",
        modelSelection: low,
        runtimeMode: "full-access",
        interactionMode: "default",
        envMode: "local",
        branch: null,
        worktreePath: null,
        workingDirectory: null,
        associatedWorktreePath: null,
        associatedWorktreeBranch: null,
        associatedWorktreeRef: null,
        createBranchFlowCompleted: false,
        isPinned: false,
        parentThreadId: parentId,
        creationSource: parentId ? "provider_native" : null,
        sourceThreadId: parentId,
        sourceTurnId: null,
        gatewayOperationId: null,
        gatewayOperationIndex: null,
        subagentAgentId: null,
        subagentNickname: null,
        subagentRole: null,
        forkSourceThreadId: null,
        sidechatSourceThreadId: null,
        sidechatLastActivityAt: null,
        sidechatExpiredAt: null,
        lastKnownPr: null,
        handoff: null,
        createdAt: at,
        updatedAt: at,
      },
    });
  // `tag` null = a user's manual selection, not a provider command.
  const meta = (threadId: ThreadId, modelSelection: ModelSelection, tag: string | null) =>
    append({
      ...base(
        threadId,
        tag ? `provider:meta-${counter}:${tag}:${threadId}` : `user:selection-${counter}`,
      ),
      type: "thread.meta-updated",
      payload: { threadId, modelSelection, updatedAt: at },
    });
  const activity = (parentId: ThreadId, data: OrchestrationThreadActivity["payload"]) => {
    const activityId = EventId.makeUnsafe(`runtime-activity-${counter}`);
    return append({
      ...base(
        parentId,
        `provider:${activityId}:thread-activity-append:${parentId}:tool.completed:${activityId}`,
      ),
      type: "thread.activity-appended",
      payload: {
        threadId: parentId,
        activity: {
          id: activityId,
          kind: "tool.completed",
          tone: "tool",
          summary: "Subagent task",
          payload: { itemType: "collab_agent_tool_call", data },
          turnId: null,
          sequence: 900_000 - counter,
          createdAt: at,
        },
      },
    });
  };
  // A native child whose resolved model arrived through the model-update path,
  // carrying the inherited parent effort, plus evidence of its own effort.
  const spawn = (parent: ThreadId, receiver: string, tag: string | null) =>
    Effect.gen(function* () {
      const child = ThreadId.makeUnsafe(`subagent:${parent}:${receiver}`);
      yield* create(parent);
      yield* create(child, parent);
      yield* activity(parent, { receiverThreadId: receiver, effort: "high" });
      yield* meta(child, { ...low, model: "claude-sonnet-4-6" }, tag);
      return child;
    });
  const selection = (threadId: ThreadId) =>
    sql<{ readonly selectionJson: string }>`
      SELECT model_selection_json AS "selectionJson" FROM projection_threads WHERE thread_id = ${threadId}
    `.pipe(
      Effect.map((rows) => {
        const { instanceId: _instanceId, ...rest } = JSON.parse(rows[0]!.selectionJson);
        return rest as ModelSelection;
      }),
    );
  const events = sql`SELECT * FROM orchestration_events ORDER BY sequence`;
  const replay = Effect.gen(function* () {
    yield* sql`DELETE FROM projection_state WHERE projector = ${ORCHESTRATION_PROJECTOR_NAMES.threads}`;
    yield* pipeline.bootstrap;
  });
  return { sql, create, meta, activity, spawn, selection, events, replay };
});

const repaired: ClaudeModelSelection = {
  ...low,
  model: "claude-sonnet-4-6",
  options: { ...low.options, effort: "high" },
};

it.effect("repairs a native model-update child that 121 left blocked, idempotently", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const child = yield* f.spawn(
      ThreadId.makeUnsafe("parent:one"),
      "tool:one",
      "subagent-thread-model-update",
    );
    const before = yield* f.events;
    yield* backfill121;
    assert.deepStrictEqual(yield* f.events, before);

    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 170 }), [
      [170, "BackfillClaudeNativeSubagentEffortModelUpdate"],
    ]);
    assert.deepStrictEqual(yield* f.selection(child), repaired);
    const after = yield* f.events;
    for (let run = 0; run < 2; run++) {
      yield* backfill;
      yield* f.replay;
      assert.deepStrictEqual(yield* f.events, after);
      assert.deepStrictEqual(yield* f.selection(child), repaired);
    }
  }).pipe(Effect.provide(testLayer)),
);

it.effect("leaves a manual selection after native creation blocked", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const child = yield* f.spawn(ThreadId.makeUnsafe("parent:two"), "tool:two", null);
    const before = yield* f.events;
    yield* runMigrations({ toMigrationInclusive: 170 });
    assert.deepStrictEqual(yield* f.events, before);
    assert.deepStrictEqual(yield* f.selection(child), { ...low, model: "claude-sonnet-4-6" });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("leaves an already repaired child intact", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const parent = ThreadId.makeUnsafe("parent:three");
    const child = yield* f.spawn(parent, "tool:three", "subagent-thread-model-update");
    // A later native update already carries the child's own effort.
    yield* f.meta(child, repaired, "subagent-thread-model-update");
    const before = yield* f.events;
    yield* runMigrations({ toMigrationInclusive: 170 });
    assert.deepStrictEqual(yield* f.events, before);
    assert.deepStrictEqual(yield* f.selection(child), repaired);
  }).pipe(Effect.provide(testLayer)),
);
