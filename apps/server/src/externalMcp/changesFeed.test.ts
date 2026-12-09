import { EventId, ProjectId, ThreadCreatedPayload, ThreadId } from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../persistence/Services/OrchestrationEventStore.ts";
import { readExternalChanges, type ChangesFeedDependencies } from "./changesFeed.ts";

const layer = it.layer(
  OrchestrationEventStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
);
const now = "2026-12-08T12:00:00.000Z";
const allowed = { integrationId: "one", allowedProjectIds: new Set(["allowed"]) };
const key = Effect.succeed(new Uint8Array(32).fill(9));

layer("changesFeed", (it) => {
  it.effect("pages metadata changes, hides other projects and binds the cursor", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore;
      let n = 0;
      const base = (threadId: string) => ({
        eventId: EventId.makeUnsafe(`evt-${++n}`),
        aggregateKind: "thread" as const,
        aggregateId: ThreadId.makeUnsafe(threadId),
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
      });
      const create = (threadId: string, projectId: string) =>
        store.append({
          ...base(threadId),
          type: "thread.created",
          payload: Schema.decodeUnknownSync(ThreadCreatedPayload)({
            threadId,
            projectId,
            title: "SECRET TITLE",
            modelSelection: { provider: "codex", model: "fixture" },
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          }),
        });
      const archive = (threadId: string) =>
        store.append({
          ...base(threadId),
          type: "thread.archived",
          payload: { threadId: ThreadId.makeUnsafe(threadId), archivedAt: now, updatedAt: now },
        });
      const activity = (threadId: string, kind: string) =>
        store.append({
          ...base(threadId),
          type: "thread.activity-appended",
          payload: {
            threadId: ThreadId.makeUnsafe(threadId),
            activity: {
              id: EventId.makeUnsafe(`act-${n}`),
              tone: "approval",
              kind,
              summary: "SECRET SUMMARY",
              payload: { detail: "SECRET PAYLOAD" },
              turnId: null,
              createdAt: now,
            },
          },
        });

      yield* create("mine", "allowed");
      yield* create("theirs", "denied");
      yield* archive("theirs");
      yield* activity("mine", "tool.completed");
      yield* activity("mine", "approval.requested");
      yield* archive("mine");

      const deps: ChangesFeedDependencies = {
        events: store,
        // Only "mine" has a projected shell; "theirs" resolves through its created event.
        snapshot: {
          getThreadShellsByIds: (ids) =>
            Effect.succeed(
              ids
                .filter((id) => id === "mine")
                .map((id) => ({ id, projectId: ProjectId.makeUnsafe("allowed") }) as never),
            ),
        },
        cursorKey: key,
      };

      const first = yield* readExternalChanges(deps, allowed, { limit: 3 });
      assert.deepStrictEqual(
        first.changes.map((change) => [change.kind, change.threadId]),
        [["thread.created", "mine"]],
      );
      assert.isFalse(first.resetRequired);

      const second = yield* readExternalChanges(deps, allowed, { cursor: first.nextCursor });
      assert.deepStrictEqual(
        second.changes.map((change) => [change.kind, change.threadId]),
        [
          ["thread.blocked", "mine"],
          ["thread.updated", "mine"],
        ],
      );
      const json = JSON.stringify([first, second]);
      assert.notInclude(json, "SECRET");
      assert.notInclude(json, "denied");
      assert.notInclude(json, "theirs");

      const empty = yield* readExternalChanges(deps, allowed, { cursor: second.nextCursor });
      assert.lengthOf(empty.changes, 0);

      const onlyCreated = yield* readExternalChanges(deps, allowed, { kinds: ["thread.created"] });
      assert.deepStrictEqual(
        onlyCreated.changes.map((change) => change.threadId),
        ["mine"],
      );

      const foreign = yield* Effect.flip(
        readExternalChanges(
          deps,
          { integrationId: "two", allowedProjectIds: new Set(["allowed"]) },
          { cursor: first.nextCursor },
        ),
      );
      assert.match(String((foreign as Error).message), /not a valid cursor/);
      const otherFilter = yield* Effect.flip(
        readExternalChanges(deps, allowed, {
          cursor: first.nextCursor,
          kinds: ["thread.created"],
        }),
      );
      assert.match(String((otherFilter as Error).message), /not a valid cursor/);
    }),
  );
});
