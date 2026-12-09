import { OrchestrationCommandInternalError } from "../orchestration/Errors";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  MessageId,
  ThreadId,
  type ChatAttachment,
  type HubWorkRecord,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
  type RuntimeMode,
  type SynaraCreateThreadsInput,
} from "@synara/contracts";
import {
  pinClaudeAutoCompactWindow,
  setAutoCompactWindowModelDefaults,
} from "@synara/shared/model";
import { Effect, Layer, Option } from "effect";

import type { ServerConfigShape } from "../config.ts";
import type { GitCoreShape } from "../git/Services/GitCore.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { HubWorkRepositoryLive } from "../persistence/Layers/HubWorkRepository.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { HubWorkRepository } from "../persistence/Services/HubWorkRepository.ts";
import type { ProviderDiscoveryServiceShape } from "../provider/Services/ProviderDiscoveryService.ts";
import { makeCreateThreadsHandler, type GatewayCreationContext } from "./creationCoordinator.ts";
import { AgentGatewayOperationRepositoryLive } from "./Layers/AgentGatewayOperationRepository.ts";
import { AgentGatewayOperationRepository } from "./Services/AgentGatewayOperationRepository.ts";
import { GatewayToolError } from "./toolRuntime.ts";

const NOW = "2026-10-02T10:00:00.000Z";
const PROJECT_ID = ProjectId.makeUnsafe("hub-saga");
const CALLER_ID = ThreadId.makeUnsafe("hub-coordinator");
const WORK_ID = "hub-saga-work";
const TARGET = { provider: "codex", model: "gpt-5.5" } as const;
const INPUT: typeof SynaraCreateThreadsInput.Type = {
  requestId: "hub-saga-request",
  threads: [{ prompt: "Implement the original human task", target: TARGET }],
};

const caller: OrchestrationThreadShell = {
  id: CALLER_ID,
  projectId: PROJECT_ID,
  title: "Hub coordinator",
  modelSelection: TARGET,
  runtimeMode: "approval-required",
  interactionMode: "default",
  envMode: "local",
  branch: null,
  worktreePath: null,
  associatedWorktreePath: null,
  associatedWorktreeBranch: null,
  associatedWorktreeRef: null,
  createBranchFlowCompleted: false,
  isPinned: false,
  parentThreadId: null,
  subagentAgentId: null,
  subagentNickname: null,
  subagentRole: null,
  forkSourceThreadId: null,
  sidechatSourceThreadId: null,
  lastKnownPr: null,
  latestTurn: null,
  latestUserMessageAt: null,
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
  handoff: null,
  session: null,
};

function work(workId: string): HubWorkRecord {
  return {
    id: workId,
    projectId: PROJECT_ID,
    targetProjectId: PROJECT_ID,
    sourceThreadId: CALLER_ID,
    sourceMessageId: null,
    title: "Original human task",
    workerThreadId: null,
    state: "starting",
    queueReason: null,
    resultSummary: null,
    progress: null,
    requestId: `${INPUT.requestId}:${workId}`,
    scopeKey: `hub-saga-source:${workId}`,
    fingerprint: "hub-saga-plan",
    taskIndex: 0,
    creationSpec: INPUT.threads[0]!,
    sourceMessages: [],
    slotHeld: true,
    admittedAt: NOW,
    admissionCommandId: null,
    admissionMessageId: null,
    admissionPreviousState: null,
    admissionPreviousSlotHeld: false,
    revision: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const CLAUDE_TARGET = { provider: "claudeAgent", model: "claude-opus-5-5" } as const;
const HAIKU_TARGET = { provider: "claudeAgent", model: "claude-haiku-4-5" } as const;
const windowOf = (selection: ModelSelection) =>
  (selection.options as { autoCompactWindow?: string } | undefined)?.autoCompactWindow;

const makeFixture = Effect.fn(function* (
  scenario: string,
  runtimeMode: RuntimeMode = "approval-required",
  hubWindow?: string,
  callerSelection: ModelSelection = TARGET,
) {
  const workId = `${WORK_ID}:${scenario}`;
  const operationRepository = yield* AgentGatewayOperationRepository;
  const hubWork = yield* HubWorkRepository;
  yield* hubWork.submit({
    projectId: work(workId).projectId,
    requestId: work(workId).requestId,
    scopeKey: work(workId).scopeKey,
    fingerprint: work(workId).fingerprint,
    records: [work(workId)],
  });
  const commands: OrchestrationCommand[] = [];
  const prepareCalls: Array<{ threadId: string; messageId: string }> = [];
  let authorized = true;
  let revokeDuringPreparation = false;
  let failAfterLink = false;
  let failCleanup = false;
  let linkCount = 0;
  const attachments: readonly ChatAttachment[] = [
    {
      type: "assistant-selection",
      id: "source-quote",
      text: "Quoted evidence",
      assistantMessageId: MessageId.makeUnsafe("assistant-source"),
    },
  ];
  const dispatch: OrchestrationEngineShape["dispatch"] = (command) =>
    Effect.gen(function* () {
      if (failCleanup && command.type === "thread.delete")
        return yield* Effect.fail(
          new OrchestrationCommandInternalError({
            commandId: command.commandId,
            commandType: command.type,
            detail: "Cannot stop worker",
          }),
        );
      commands.push(command);
      return { sequence: commands.length };
    });
  const handler = yield* makeCreateThreadsHandler({
    operationRepository,
    orchestrationEngine: { dispatch } as OrchestrationEngineShape,
    snapshotQuery: {
      getProjectShellById: () =>
        Effect.succeed(
          Option.some({
            id: PROJECT_ID,
            kind: "project",
            title: "Hub",
            workspaceRoot: "/tmp/hub-saga",
            defaultModelSelection: null,
            scripts: [],
            isPinned: false,
            createdAt: NOW,
            updatedAt: NOW,
          }),
        ),
    } as unknown as ProjectionSnapshotQueryShape,
    providerDiscovery: {
      listModels: () =>
        Effect.succeed({
          models: [
            { slug: TARGET.model, name: TARGET.model },
            {
              slug: CLAUDE_TARGET.model,
              name: CLAUDE_TARGET.model,
              contextWindowOptions: [
                { value: "200k", label: "200k" },
                { value: "400k", label: "400k" },
              ],
            },
            {
              slug: HAIKU_TARGET.model,
              name: HAIKU_TARGET.model,
              contextWindowOptions: [{ value: "200k", label: "200k" }],
            },
          ],
        }),
    } as unknown as ProviderDiscoveryServiceShape,
    git: {} as GitCoreShape,
    serverConfig: { worktreesDir: "/tmp/hub-saga-worktrees" } as ServerConfigShape,
    loadProviderAvailabilities: Effect.succeed(new Map()),
    requireThreadShell: () =>
      Effect.succeed({ ...caller, runtimeMode, modelSelection: callerSelection }),
    resolveHubWorkerAutoCompactWindow: (callerThreadId) =>
      Effect.succeed(callerThreadId === CALLER_ID ? hubWindow : undefined),
  });
  const context: GatewayCreationContext = {
    kind: "hub-work",
    batchId: "hub-work-batch:fixture",
    callerThreadId: CALLER_ID,
    workItemId: workId,
    sourceTurnId: null,
    assertAuthority: () =>
      authorized
        ? Effect.void
        : Effect.fail(new GatewayToolError("capability_denied", "Hub authority was revoked")),
    prepareAttachments: (threadId, messageId) =>
      Effect.sync(() => {
        prepareCalls.push({ threadId, messageId });
        if (revokeDuringPreparation) authorized = false;
        return attachments;
      }),
    recordWorker: (threadId) =>
      Effect.gen(function* () {
        const record = yield* hubWork.get(workId);
        assert.isNotNull(record);
        yield* hubWork.save({
          record: {
            ...record!,
            workerThreadId: threadId,
            state: "working",
            revision: record!.revision + 1,
          },
          expectedRevision: record!.revision,
        });
        linkCount += 1;
        if (failAfterLink) return yield* Effect.fail(new Error("link transaction interrupted"));
      }),
  };
  return {
    handler,
    context,
    commands,
    prepareCalls,
    attachments,
    hubWork,
    operationRepository,
    workId,
    revokeDuringPreparation: () => {
      revokeDuringPreparation = true;
    },
    failCleanup: () => {
      failCleanup = true;
    },
    failAfterLink: () => {
      failAfterLink = true;
    },
    linkCount: () => linkCount,
    getOperation: () =>
      operationRepository.getByScope({
        callerThreadId: CALLER_ID,
        callerTurnId: `hub-work:${workId}`,
        operationKind: "create_threads",
      }),
  };
});

const layer = it.layer(
  Layer.mergeAll(AgentGatewayOperationRepositoryLive, HubWorkRepositoryLive).pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
  ),
);

layer("Hub work creation saga", (it) => {
  for (const { target, explicit, expected } of [
    { target: TARGET, explicit: undefined, expected: "auto" },
    { target: TARGET, explicit: "approval-required", expected: "approval-required" },
    {
      target: { provider: "devin", model: TARGET.model },
      explicit: undefined,
      expected: "approval-required",
    },
    {
      target: { provider: "claudeAgent", model: TARGET.model },
      explicit: undefined,
      expected: "approval-required",
    },
  ] as const) {
    it.effect(
      `uses ${expected} for ${target.provider} Hub workers with ${explicit ?? "inherited Auto"}`,
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeFixture(`mode-${target.provider}-${explicit}`, "auto");
          const result = yield* fixture.handler(
            {
              ...INPUT,
              threads: [
                { ...INPUT.threads[0]!, target, ...(explicit ? { runtimeMode: explicit } : {}) },
              ],
            },
            { ...fixture.context, inheritedRuntimeMode: "auto" } as GatewayCreationContext,
          );
          assert.notEqual(result.isError, true);
          const create = fixture.commands.find((command) => command.type === "thread.create");
          const start = fixture.commands.find((command) => command.type === "thread.turn.start");
          assert.equal(create?.runtimeMode, expected);
          assert.equal(start?.runtimeMode, expected);
        }),
    );
  }

  for (const { name, target, hubWindow, expected } of [
    {
      name: "hub worker inherits the hub auto-compact window",
      target: CLAUDE_TARGET,
      hubWindow: "400k",
      expected: "400k",
    },
    {
      name: "explicit window wins",
      target: { ...CLAUDE_TARGET, options: { autoCompactWindow: "200k" } },
      hubWindow: "400k",
      expected: "200k",
    },
    {
      name: "unsupported hub window is ignored without error",
      target: CLAUDE_TARGET,
      hubWindow: "1m",
      expected: undefined,
    },
    {
      name: "non-Claude target ignores the window",
      target: TARGET,
      hubWindow: "400k",
      expected: undefined,
    },
  ] as const) {
    it.effect(name, () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture(`window-${name}`, "approval-required", hubWindow);
        const result = yield* fixture.handler(
          { ...INPUT, threads: [{ ...INPUT.threads[0]!, target }] },
          fixture.context,
        );
        assert.notEqual(result.isError, true);
        const create = fixture.commands.find((command) => command.type === "thread.create");
        if (create?.type !== "thread.create") throw new Error("missing worker create");
        assert.equal(create.modelSelection.provider, target.provider);
        assert.equal(
          (create.modelSelection.options as { autoCompactWindow?: string } | undefined)
            ?.autoCompactWindow,
          expected,
        );
      }),
    );
  }

  // MOD-06: explicit > hub role > model default > global > catalog; children
  // never copy the parent's window.
  for (const {
    name,
    target,
    hubWindow,
    modelDefault,
    caller: callerSelection,
    created,
    pinned,
  } of [
    {
      name: "Haiku worker with a 400k hub window starts at its own 200k",
      target: HAIKU_TARGET,
      hubWindow: "400k",
      modelDefault: undefined,
      caller: undefined,
      created: undefined,
      pinned: "200k",
    },
    {
      name: "Opus 5.5 worker with a 400k hub window starts at 400k over its model default",
      target: CLAUDE_TARGET,
      hubWindow: "400k",
      modelDefault: "1m",
      caller: undefined,
      created: "400k",
      pinned: "400k",
    },
    {
      name: "explicit window beats the hub window and the model default",
      target: { ...CLAUDE_TARGET, options: { autoCompactWindow: "200k" } },
      hubWindow: "400k",
      modelDefault: "1m",
      caller: undefined,
      created: "200k",
      pinned: "200k",
    },
    {
      name: "child of a 1m parent on another model starts at its own model window",
      target: HAIKU_TARGET,
      hubWindow: undefined,
      modelDefault: undefined,
      caller: { ...CLAUDE_TARGET, options: { autoCompactWindow: "1m" } },
      created: undefined,
      pinned: "200k",
    },
  ] as const) {
    it.effect(name, () =>
      Effect.gen(function* () {
        setAutoCompactWindowModelDefaults(
          modelDefault ? { [CLAUDE_TARGET.model]: { autoCompactWindow: modelDefault } } : null,
        );
        const fixture = yield* makeFixture(
          `precedence-${name}`,
          "approval-required",
          hubWindow,
          callerSelection,
        );
        const context: GatewayCreationContext = callerSelection
          ? {
              kind: "provider-session",
              callerThreadId: CALLER_ID,
              callerTurnId: "parent-turn",
              assertAuthority: () => Effect.void,
            }
          : fixture.context;
        const result = yield* fixture.handler(
          { ...INPUT, threads: [{ ...INPUT.threads[0]!, target }] },
          context,
        );
        assert.notEqual(result.isError, true, JSON.stringify(result));
        const create = fixture.commands.find((command) => command.type === "thread.create");
        if (create?.type !== "thread.create") throw new Error("missing worker create");
        assert.equal(create.modelSelection.model, target.model);
        assert.equal(windowOf(create.modelSelection), created);
        assert.equal(windowOf(pinClaudeAutoCompactWindow(create.modelSelection)), pinned);
      }).pipe(Effect.ensuring(Effect.sync(() => setAutoCompactWindowModelDefaults(null)))),
    );
  }

  it.effect("applies the Hub worker runtime default below an explicit mode", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture("worker-default", "full-access");
      const context = {
        ...fixture.context,
        inheritedRuntimeMode: "full-access",
        workerRuntimeMode: "approval-required",
      } as GatewayCreationContext;
      const result = yield* fixture.handler(INPUT, context);
      assert.notEqual(result.isError, true);
      const create = fixture.commands.find((command) => command.type === "thread.create");
      assert.equal(create?.runtimeMode, "approval-required");

      const explicitFixture = yield* makeFixture("worker-default-explicit", "full-access");
      const explicit = yield* explicitFixture.handler(
        { ...INPUT, threads: [{ ...INPUT.threads[0]!, runtimeMode: "full-access" }] },
        { ...explicitFixture.context, workerRuntimeMode: "approval-required" },
      );
      assert.notEqual(explicit.isError, true);
      const explicitCreate = explicitFixture.commands.find(
        (command) => command.type === "thread.create",
      );
      assert.equal(explicitCreate?.runtimeMode, "full-access");
    }),
  );

  it.effect("worker runtime default cannot exceed the coordinator mode", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture("worker-default-ceiling");
      const result = yield* fixture.handler(INPUT, {
        ...fixture.context,
        inheritedRuntimeMode: "approval-required",
        workerRuntimeMode: "full-access",
      } as GatewayCreationContext);
      assert.equal(result.isError, true);
      const content = result.content[0];
      assert.include(content?.type === "text" ? content.text : "", "workerRouting.runtimeMode");
      assert.isUndefined(fixture.commands.find((command) => command.type === "thread.create"));
    }),
  );

  it.effect("keeps approval-required as the default outside Hub work for an Auto caller", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture("non-hub-mode", "auto");
      const result = yield* fixture.handler(INPUT, {
        kind: "provider-session",
        callerThreadId: CALLER_ID,
        callerTurnId: "ordinary-turn",
        assertAuthority: () => Effect.void,
      });
      assert.notEqual(result.isError, true);
      const create = fixture.commands.find((command) => command.type === "thread.create");
      assert.equal(create?.runtimeMode, "approval-required");
    }),
  );

  it.effect(
    "creates from a durable Hub task without a provider turn and replays the committed worker link",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture("replay");
        const result = yield* fixture.handler(INPUT, fixture.context);
        assert.notEqual(result.isError, true);
        const start = fixture.commands.find((command) => command.type === "thread.turn.start");
        assert.isDefined(start);
        if (start?.type !== "thread.turn.start") throw new Error("missing worker start");
        assert.deepEqual(start.message.attachments, fixture.attachments);
        assert.deepEqual(fixture.prepareCalls, [
          { threadId: start.threadId, messageId: start.message.messageId },
        ]);
        const record = yield* fixture.hubWork.get(fixture.workId);
        assert.equal(record?.workerThreadId, start.threadId);
        assert.equal(record?.state, "working");
        assert.equal((yield* fixture.getOperation())?.status, "completed");
        const replay = yield* fixture.handler(INPUT, fixture.context);
        assert.deepEqual(replay, result);
        assert.deepEqual(
          fixture.commands.map((command) => command.type),
          ["thread.create", "thread.turn.start"],
        );
        assert.equal(fixture.linkCount(), 1);
        assert.equal(fixture.prepareCalls.length, 1);

        const inactive = yield* fixture.handler(INPUT, {
          kind: "provider-session",
          callerThreadId: CALLER_ID,
          callerTurnId: null,
          assertAuthority: () => Effect.void,
        });
        assert.equal(inactive.isError, true);
        assert.include(JSON.stringify(inactive), "caller_turn_inactive");
        assert.equal(fixture.commands.length, 2);
      }),
  );

  it.effect(
    "compensates the created shell when authority is revoked during attachment preparation",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture("revoked");
        fixture.revokeDuringPreparation();
        const result = yield* fixture.handler(INPUT, fixture.context);
        assert.equal(result.isError, true);
        assert.equal(fixture.prepareCalls.length, 1);
        assert.deepEqual(
          fixture.commands.map((command) => command.type),
          ["thread.create", "thread.delete"],
        );
        assert.equal(fixture.linkCount(), 0);
        assert.isNull((yield* fixture.hubWork.get(fixture.workId))?.workerThreadId);
        assert.equal((yield* fixture.getOperation())?.status, "failed");
      }),
  );

  it.effect("keeps a started worker operation nonterminal when linking and cleanup both fail", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture("cleanup-pending");
      fixture.failAfterLink();
      fixture.failCleanup();
      const result = yield* fixture.handler(INPUT, fixture.context);
      assert.equal(result.isError, true);
      assert.include(JSON.stringify(result), "compensationPending");
      assert.equal((yield* fixture.getOperation())?.status, "compensating");
      assert.isNull((yield* fixture.hubWork.get(fixture.workId))?.workerThreadId);
      assert.deepEqual(
        fixture.commands.map((command) => command.type),
        ["thread.create", "thread.turn.start"],
      );
    }),
  );

  it.effect(
    "rolls back the Hub worker link on commit failure and refuses replacement dispatch on replay",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture("link-failed");
        fixture.failAfterLink();
        const result = yield* fixture.handler(INPUT, fixture.context);
        assert.equal(result.isError, true);
        assert.equal(fixture.linkCount(), 1);
        const record = yield* fixture.hubWork.get(fixture.workId);
        assert.isNull(record?.workerThreadId);
        assert.equal(record?.state, "starting");
        assert.equal(record?.revision, 0);
        assert.equal((yield* fixture.getOperation())?.status, "failed");
        assert.deepEqual(
          fixture.commands.map((command) => command.type),
          ["thread.create", "thread.turn.start", "thread.delete"],
        );
        const replay = yield* fixture.handler(INPUT, fixture.context);
        assert.equal(replay.isError, true);
        assert.include(JSON.stringify(replay), "operation_failed");
        assert.equal(fixture.commands.length, 3);
        assert.equal(fixture.prepareCalls.length, 1);
        assert.equal(fixture.linkCount(), 1);
      }),
  );
});
