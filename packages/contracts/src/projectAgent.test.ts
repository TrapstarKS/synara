import { assert, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";

import {
  DEFAULT_PROJECT_AGENT_LIMITS,
  HubConfigPatch,
  HubProposal,
  HubSpec,
  ProjectAgentConfigureInput,
  ProjectAgentListSummariesInput,
  ProjectAgentSummary,
  ProjectAgentWorkerRouting,
  ProjectTaskStatus,
} from "./projectAgent";

const decode = <S extends Schema.Top>(schema: S, input: unknown) =>
  Schema.decodeUnknownEffect(schema as never)(input) as Effect.Effect<
    Schema.Schema.Type<S>,
    Schema.SchemaError,
    never
  >;

it.effect("defaults coordinator limits and capture", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ProjectAgentConfigureInput, {
      requestId: "req-1",
      projectId: "project-1",
      coordinatorModelSelection: { provider: "codex", model: "gpt-5-codex" },
    });
    assert.deepStrictEqual(parsed.limits, { ...DEFAULT_PROJECT_AGENT_LIMITS });
    assert.strictEqual(parsed.captureEnabled, true);
  }),
);

it.effect("keeps review distinct from done", () =>
  Effect.gen(function* () {
    const review = yield* decode(ProjectTaskStatus, "review");
    const done = yield* decode(ProjectTaskStatus, "done");
    assert.notStrictEqual(review, done);
  }),
);

it.effect("accepts an empty listSummaries payload", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ProjectAgentListSummariesInput, {});
    assert.deepStrictEqual(parsed, {});
  }),
);

it.effect("decodes a configured project agent summary", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ProjectAgentSummary, {
      projectId: "project-1",
      configured: true,
      coordinatorName: "Synara Coordinator",
      coordinatorThreadId: "thread-coordinator",
      coordinatorIcon: null,
      coordinatorColor: null,
      coordinatorStatus: "idle",
      revision: 1,
    });
    assert.strictEqual(parsed.configured, true);
    assert.strictEqual(parsed.coordinatorName, "Synara Coordinator");
    assert.strictEqual(parsed.revision, 1);
  }),
);

it.effect("worker routing accepts an auto-compact window", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ProjectAgentWorkerRouting, { autoCompactWindow: "1m" });
    assert.strictEqual(parsed.autoCompactWindow, "1m");
    const absent = yield* decode(ProjectAgentWorkerRouting, {});
    assert.strictEqual(absent.autoCompactWindow, undefined);
    const invalid = yield* Effect.exit(
      decode(ProjectAgentWorkerRouting, { autoCompactWindow: "2m" }),
    );
    assert.isTrue(Exit.isFailure(invalid));
  }),
);

const hubSpec = {
  name: "Research hub",
  coordinatorTarget: {
    provider: "claudeAgent",
    model: "claude-opus-5-5",
    options: { autoCompactWindow: "1m" },
  },
  workerDefaults: { autoCompactWindow: "400k" },
};

it.effect("decodes a hub spec with per-role windows", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(HubSpec, hubSpec);
    assert.strictEqual(parsed.workerDefaults?.autoCompactWindow, "400k");
    assert.deepStrictEqual(parsed.coordinatorTarget.options, { autoCompactWindow: "1m" });
    assert.strictEqual(parsed.maxConcurrentWorkers, 3);
  }),
);

it.effect("rejects maxConcurrentWorkers above 8", () =>
  Effect.gen(function* () {
    const tooMany = yield* Effect.exit(decode(HubSpec, { ...hubSpec, maxConcurrentWorkers: 9 }));
    assert.isTrue(Exit.isFailure(tooMany));
    const atCap = yield* decode(HubSpec, { ...hubSpec, maxConcurrentWorkers: 8 });
    assert.strictEqual(atCap.maxConcurrentWorkers, 8);
  }),
);

it.effect("patch requires expectedRevision", () =>
  Effect.gen(function* () {
    const missing = yield* Effect.exit(decode(HubConfigPatch, { lifecycle: "pause" }));
    assert.isTrue(Exit.isFailure(missing));
    const patch = yield* decode(HubConfigPatch, { lifecycle: "pause", expectedRevision: 2 });
    assert.strictEqual(patch.expectedRevision, 2);
  }),
);

it.effect("ties a proposal payload to its kind", () =>
  Effect.gen(function* () {
    const base = {
      proposalId: "proposal-1",
      state: "pending",
      callerThreadId: "thread-1",
      createdAt: "2026-12-08T00:00:00.000Z",
    };
    const move = yield* decode(HubProposal, {
      ...base,
      kind: "move",
      payload: { kind: "thread", threadId: "thread-2", toProjectId: "project-2" },
    });
    assert.strictEqual(move.kind, "move");
    const mismatched = yield* Effect.exit(
      decode(HubProposal, {
        ...base,
        kind: "create",
        payload: { kind: "thread", threadId: "thread-2", toProjectId: "project-2" },
      }),
    );
    assert.isTrue(Exit.isFailure(mismatched));
  }),
);
