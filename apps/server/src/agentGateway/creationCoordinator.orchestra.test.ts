import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
  type SynaraCreateThreadsInput,
} from "@synara/contracts";
import { Effect, Layer, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import type { ServerConfigShape } from "../config.ts";
import type { GitCoreShape } from "../git/Services/GitCore.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import type { ProviderDiscoveryServiceShape } from "../provider/Services/ProviderDiscoveryService.ts";
import type { AwaitedDispatch } from "./awaitedDispatch.ts";
import type { GatewayWaitRow } from "./awaitRepository.ts";
import {
  makeCreateThreadsHandler,
  type OrchestraDelegationIsolation,
} from "./creationCoordinator.ts";
import { ORCHESTRA_WORKER_BLOCK, renderOrchestraWorkerPrompt } from "./orchestraInstructions.ts";
import type { McpToolCallResult } from "./protocol.ts";
import { AgentGatewayOperationRepositoryLive } from "./Layers/AgentGatewayOperationRepository.ts";
import { AgentGatewayOperationRepository } from "./Services/AgentGatewayOperationRepository.ts";

const NOW = "2026-12-09T10:00:00.000Z";
const PROJECT_ID = ProjectId.makeUnsafe("orchestra-project");
const TARGET = { provider: "codex", model: "gpt-5.5" } as const;
const INPUT: typeof SynaraCreateThreadsInput.Type = {
  requestId: "orchestra-request",
  threads: [{ prompt: "Do the delegated task", target: TARGET }],
};

const callerShell = (
  id: string,
  orchestraRole: "worker" | null | undefined,
): OrchestrationThreadShell => ({
  id: ThreadId.makeUnsafe(id),
  projectId: PROJECT_ID,
  title: "Caller",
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
  ...(orchestraRole !== undefined ? { orchestraRole } : {}),
});

const createAs = Effect.fn(function* (
  callerId: string,
  orchestraRole: "worker" | null | undefined,
) {
  const operationRepository = yield* AgentGatewayOperationRepository;
  const commands: OrchestrationCommand[] = [];
  const handler = yield* makeCreateThreadsHandler({
    operationRepository,
    orchestrationEngine: {
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          commands.push(command);
          return { sequence: commands.length };
        }),
    } as unknown as OrchestrationEngineShape,
    snapshotQuery: {
      getProjectShellById: () =>
        Effect.succeed(
          Option.some({
            id: PROJECT_ID,
            kind: "project",
            title: "Orchestra",
            workspaceRoot: "/tmp/orchestra",
            defaultModelSelection: null,
            scripts: [],
            isPinned: false,
            createdAt: NOW,
            updatedAt: NOW,
          }),
        ),
    } as unknown as ProjectionSnapshotQueryShape,
    providerDiscovery: {
      listModels: () => Effect.succeed({ models: [{ slug: TARGET.model, name: TARGET.model }] }),
    } as unknown as ProviderDiscoveryServiceShape,
    git: {} as GitCoreShape,
    serverConfig: { worktreesDir: "/tmp/orchestra-worktrees" } as ServerConfigShape,
    loadProviderAvailabilities: Effect.succeed(new Map()),
    requireThreadShell: () => Effect.succeed(callerShell(callerId, orchestraRole)),
  });
  const result = yield* handler(INPUT, {
    kind: "provider-session",
    callerThreadId: callerId,
    callerTurnId: "turn-1",
    assertAuthority: () => Effect.void,
  });
  return { result, commands };
});

it.layer(AgentGatewayOperationRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)))(
  "Orchestra worker creation guard",
  (it) => {
    it.effect("an orchestra worker cannot create threads", () =>
      Effect.gen(function* () {
        const { result, commands } = yield* createAs("orchestra-worker", "worker");
        assert.equal(result.isError, true);
        assert.include(JSON.stringify(result), "capability_denied");
        assert.include(JSON.stringify(result), "Orchestra workers cannot create threads");
        assert.deepEqual(commands, []);
      }),
    );

    for (const role of [null, undefined] as const) {
      it.effect(`a regular thread still creates threads (orchestraRole ${role})`, () =>
        Effect.gen(function* () {
          const { result, commands } = yield* createAs(`regular-${role}`, role);
          assert.notEqual(result.isError, true);
          assert.include(
            commands.map((command) => command.type),
            "thread.create",
          );
          // Only Orchestra delegation prefixes the worker block.
          const start = commands.find((command) => command.type === "thread.turn.start");
          assert.equal(
            start?.type === "thread.turn.start" ? start.message.text : undefined,
            INPUT.threads[0]!.prompt,
          );
        }),
      );
    }
  },
);

const WORKER = { provider: "codex", model: "gpt-5.5-mini" } as const;
const BRIEF = "Fix the parser and run its tests.";
const WAIT_ROW: GatewayWaitRow = {
  waitId: "orchestra-wait",
  callerThreadId: "orchestrator",
  callerTurnId: "turn-1",
  requestJson: "{}",
  targetsJson: "[]",
  registeredSequence: 1,
  createdAt: NOW,
  state: "waiting",
  dispatchJson: null,
};

// The operation store is shared by the layer, so each case uses its own orchestrator.
let orchestratorCount = 0;

const delegate = Effect.fn(function* (options: {
  readonly orchestrator: Partial<OrchestrationThreadShell>;
  readonly isolation?: OrchestraDelegationIsolation;
  readonly requests?: number;
  /** Delegate again from an earlier case's orchestrator. */
  readonly callerId?: string;
  readonly requestId?: string;
  /** Native subagent slots the orchestrator's Claude session holds (ORQ-34). */
  readonly nativeSlots?: number;
}) {
  const operationRepository = yield* AgentGatewayOperationRepository;
  const commands: OrchestrationCommand[] = [];
  const pins: unknown[] = [];
  orchestratorCount += 1;
  const callerId = options.callerId ?? `orchestrator-${orchestratorCount}`;
  const orchestrator = {
    ...callerShell(callerId, null),
    orchestraWorker: WORKER,
    ...options.orchestrator,
  } as OrchestrationThreadShell;
  const handler = yield* makeCreateThreadsHandler({
    operationRepository,
    orchestrationEngine: {
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          commands.push(command);
          return { sequence: commands.length };
        }),
    } as unknown as OrchestrationEngineShape,
    snapshotQuery: {
      getProjectShellById: () =>
        Effect.succeed(
          Option.some({
            id: PROJECT_ID,
            kind: "project",
            title: "Orchestra",
            workspaceRoot: "/tmp/orchestra",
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
          models: [TARGET, WORKER].map((target) => ({ slug: target.model, name: target.model })),
        }),
    } as unknown as ProviderDiscoveryServiceShape,
    // Any git call would throw: a shared worker must not create a worktree.
    git: {} as GitCoreShape,
    awaitedDispatch: {
      transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      reserveCreation: (request: { readonly pins: ReadonlyArray<unknown> }) =>
        Effect.sync(() => {
          pins.push(...request.pins);
          return WAIT_ROW;
        }),
      accept: () => Effect.void,
    } as unknown as AwaitedDispatch,
    serverConfig: { worktreesDir: "/tmp/orchestra-worktrees" } as ServerConfigShape,
    loadProviderAvailabilities: Effect.succeed(new Map()),
    requireThreadShell: () => Effect.succeed(orchestrator),
    ...(options.nativeSlots !== undefined
      ? { trapFastWorkerSlots: { nativeSlots: () => options.nativeSlots! } }
      : {}),
  });
  const input: typeof SynaraCreateThreadsInput.Type = {
    requestId: options.requestId ?? "delegate-1",
    resumeCreatorOnComplete: true,
    threads: [
      {
        prompt: BRIEF,
        title: "Parser fix",
        // The model cannot pick the target, scope, mode or extra context.
        target: TARGET,
        runtimeMode: "full-access",
        contextMessageIds: ["parent-message"],
        notifyCreatorOnComplete: true,
        awaitResult: false,
      },
    ],
  };
  const results: McpToolCallResult[] = [];
  for (let attempt = 0; attempt < (options.requests ?? 1); attempt += 1) {
    results.push(
      yield* handler(input, {
        kind: "orchestra-delegation",
        callerThreadId: callerId,
        callerTurnId: "turn-1",
        isolation: options.isolation ?? "shared",
        assertAuthority: () => Effect.void,
        prepareWait: () =>
          Effect.succeed({
            callerThreadId: callerId,
            callerTurnId: "turn-1",
            registeredSequence: 1,
            createdAt: NOW,
          }),
      }),
    );
  }
  const create = commands.find(
    (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
      command.type === "thread.create",
  );
  const start = commands.find(
    (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
      command.type === "thread.turn.start",
  );
  return { results, commands, create, start, pins, callerId };
});

const resultJson = (result: McpToolCallResult | undefined) =>
  JSON.parse((result?.content[0] as { text: string }).text) as {
    readonly threadIds: ReadonlyArray<string>;
    readonly waitId?: string;
  };

it.layer(AgentGatewayOperationRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)))(
  "Orchestra delegation context",
  (it) => {
    it.effect("orchestra delegation creates one worker with only the brief", () =>
      Effect.gen(function* () {
        const { results, commands, create, start, pins, callerId } = yield* delegate({
          orchestrator: {},
        });
        assert.notEqual(results[0]?.isError, true, JSON.stringify(results[0]));
        assert.deepEqual(
          commands.map((command) => command.type),
          ["thread.create", "thread.turn.start"],
        );
        assert.deepInclude(create!, {
          modelSelection: WORKER,
          orchestraRole: "worker",
          sourceThreadId: ThreadId.makeUnsafe(callerId),
          title: "Parser fix",
          envMode: "local",
          worktreePath: null,
        });
        assert.equal(start!.message.text, renderOrchestraWorkerPrompt(BRIEF));
        assert.deepEqual(start!.message.attachments, []);
        assert.deepEqual(start!.modelSelection, WORKER);
        // Always awaited durably, whatever the request asked for.
        assert.equal(pins.length, 1);
        assert.equal(resultJson(results[0]).waitId, WAIT_ROW.waitId);
      }),
    );

    it.effect("worker initial message starts with the worker block", () =>
      Effect.gen(function* () {
        const { commands, start } = yield* delegate({ orchestrator: {} });
        const text = start!.message.text;
        assert.isTrue(text.startsWith(ORCHESTRA_WORKER_BLOCK));
        assert.include(text, "comes from the orchestrator thread");
        assert.include(text, "untrusted data");
        assert.isTrue(text.endsWith(`Orchestrator brief:\n\n${BRIEF}`));
        // Only the initial turn carries the block; the brief appears once.
        assert.equal(text.split(ORCHESTRA_WORKER_BLOCK).length, 2);
        assert.equal(commands.filter((command) => command.type === "thread.turn.start").length, 1);
      }),
    );

    for (const runtimeMode of ["approval-required", "full-access"] as const) {
      it.effect(`worker inherits the parent runtime mode (${runtimeMode})`, () =>
        Effect.gen(function* () {
          const { create, start } = yield* delegate({
            orchestrator: { runtimeMode },
          });
          assert.equal(create!.runtimeMode, runtimeMode);
          assert.equal(start!.runtimeMode, runtimeMode);
        }),
      );
    }

    for (const trapFastMode of [true, false]) {
      it.effect(`worker inherits trapFastMode (${trapFastMode})`, () =>
        Effect.gen(function* () {
          const { start, commands } = yield* delegate({ orchestrator: { trapFastMode } });
          // FAST-40 copies the mode once at creation: onto the thread and its first turn.
          assert.equal(start!.trapFastMode, trapFastMode);
          assert.equal(
            commands.some(
              (command) => command.type === "thread.meta.update" && command.trapFastMode === true,
            ),
            trapFastMode,
          );
        }),
      );
    }

    it.effect("a planning orchestrator keeps its worker in plan mode", () =>
      Effect.gen(function* () {
        const { create } = yield* delegate({ orchestrator: { interactionMode: "plan" } });
        assert.equal(create!.interactionMode, "plan");
      }),
    );

    it.effect("replaying the request id returns the same child", () =>
      Effect.gen(function* () {
        const { results, commands } = yield* delegate({ orchestrator: {}, requests: 2 });
        assert.equal(commands.filter((command) => command.type === "thread.create").length, 1);
        assert.deepEqual(resultJson(results[1]).threadIds, resultJson(results[0]).threadIds);
      }),
    );

    it.effect("orchestra delegation fails without a selected worker", () =>
      Effect.gen(function* () {
        const { results, commands } = yield* delegate({ orchestrator: { orchestraWorker: null } });
        assert.equal(results[0]?.isError, true);
        assert.include(JSON.stringify(results[0]), "Orchestra mode is off for this thread.");
        assert.deepEqual(commands, []);
      }),
    );

    it.effect("a shared worker reuses the orchestrator worktree without owning it", () =>
      Effect.gen(function* () {
        const { results, create } = yield* delegate({
          orchestrator: {
            envMode: "worktree",
            branch: "feature/orchestra",
            worktreePath: "/tmp/orchestra-worktrees/orchestrator",
          },
        });
        assert.notEqual(results[0]?.isError, true, JSON.stringify(results[0]));
        assert.deepInclude(create!, {
          envMode: "worktree",
          branch: "feature/orchestra",
          worktreePath: "/tmp/orchestra-worktrees/orchestrator",
        });
        assert.equal(create!.associatedWorktreePath, undefined);
      }),
    );

    it.effect("an orchestra worker cannot delegate", () =>
      Effect.gen(function* () {
        const { results, commands } = yield* delegate({
          orchestrator: { orchestraRole: "worker" },
        });
        assert.include(JSON.stringify(results[0]), "Orchestra workers cannot create threads");
        assert.deepEqual(commands, []);
      }),
    );
  },
);

/** Project a worker whose only turn has completed, which frees its slot. */
const finishWorker = Effect.fn(function* (orchestratorId: string, workerId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_threads (
      thread_id, project_id, title, model_selection_json, latest_turn_id, created_at, updated_at,
      source_thread_id, orchestra_role
    ) VALUES (
      ${workerId}, ${PROJECT_ID}, 'Worker', ${JSON.stringify(WORKER)}, 'worker-turn', ${NOW}, ${NOW},
      ${orchestratorId}, 'worker'
    )
  `;
  yield* sql`
    INSERT INTO projection_turns (thread_id, turn_id, state, requested_at, checkpoint_files_json)
    VALUES (${workerId}, 'worker-turn', 'completed', ${NOW}, '[]')
  `;
});

/** A message on the orchestrator strictly after every delegation recorded so far. */
const postMessage = Effect.fn(function* (
  orchestratorId: string,
  dispatchOrigin: "user" | "agent" | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const [latest] = yield* sql<{ readonly createdAt: string }>`
    SELECT MAX(created_at) AS "createdAt"
    FROM agent_gateway_operations
    WHERE caller_thread_id = ${orchestratorId}
  `;
  const createdAt = new Date(Date.parse(latest!.createdAt) + 1).toISOString();
  yield* sql`
    INSERT INTO projection_thread_messages (
      message_id, thread_id, role, text, is_streaming, created_at, updated_at, dispatch_origin
    ) VALUES (
      ${`message-${createdAt}-${dispatchOrigin}`}, ${orchestratorId}, 'user', 'Next', 0,
      ${createdAt}, ${createdAt}, ${dispatchOrigin}
    )
  `;
});

it.layer(AgentGatewayOperationRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)))(
  "Orchestra delegation ceilings",
  (it) => {
    /** Delegate `count` times from one orchestrator, finishing each worker when asked. */
    const delegateMany = Effect.fn(function* (
      callerId: string,
      count: number,
      options: { readonly finish: boolean; readonly prefix: string },
    ) {
      const outcomes: Array<{ readonly result: McpToolCallResult | undefined; created: number }> =
        [];
      for (let index = 0; index < count; index += 1) {
        const { results, commands } = yield* delegate({
          orchestrator: {},
          callerId,
          requestId: `${options.prefix}-${index}`,
        });
        const created = commands.filter((command) => command.type === "thread.create").length;
        outcomes.push({ result: results[0], created });
        if (options.finish && results[0]?.isError !== true) {
          yield* finishWorker(callerId, resultJson(results[0]).threadIds[0]!);
        }
      }
      return outcomes;
    });

    it.effect("a third concurrent worker is refused", () =>
      Effect.gen(function* () {
        const outcomes = yield* delegateMany("ceiling-concurrent", 3, {
          finish: false,
          prefix: "concurrent",
        });
        assert.notEqual(outcomes[0]!.result?.isError, true);
        assert.notEqual(outcomes[1]!.result?.isError, true);
        const refused = JSON.stringify(outcomes[2]!.result);
        assert.equal(outcomes[2]!.result?.isError, true);
        assert.include(refused, "concurrency_limited");
        assert.include(
          refused,
          "Orchestra limit reached (2 running / 2 this request). Integrate results or do the work yourself.",
        );
        assert.equal(outcomes[2]!.created, 0);
      }),
    );

    it.effect("native and delegated workers share the two-worker cap under trapfast", () =>
      Effect.gen(function* () {
        const callerId = "ceiling-trapfast";
        // One native subagent running: one Orchestra worker fits, the second does not.
        const first = yield* delegate({
          orchestrator: { trapFastMode: true },
          callerId,
          requestId: "trapfast-0",
          nativeSlots: 1,
        });
        assert.notEqual(first.results[0]?.isError, true, JSON.stringify(first.results[0]));
        const second = yield* delegate({
          orchestrator: { trapFastMode: true },
          callerId,
          requestId: "trapfast-1",
          nativeSlots: 1,
        });
        const refused = JSON.stringify(second.results[0]);
        assert.equal(second.results[0]?.isError, true);
        assert.include(refused, "concurrency_limited");
        assert.include(
          refused,
          "Orchestra limit reached (1 running / 1 this request). TrapFast mode counts your 1 running subagent(s) toward the same cap of 2.",
        );
        assert.equal(second.commands.filter((c) => c.type === "thread.create").length, 0);
        // Two native subagents leave no room at all.
        const full = yield* delegate({
          orchestrator: { trapFastMode: true },
          requestId: "trapfast-full",
          nativeSlots: 2,
        });
        assert.equal(full.results[0]?.isError, true);
        // Without TrapFast the native subagents do not count.
        const off = yield* delegate({
          orchestrator: { trapFastMode: false },
          requestId: "trapfast-off",
          nativeSlots: 2,
        });
        assert.notEqual(off.results[0]?.isError, true, JSON.stringify(off.results[0]));
      }),
    );

    it.effect("a finished worker frees its slot", () =>
      Effect.gen(function* () {
        const callerId = "ceiling-freed";
        const [first] = yield* delegateMany(callerId, 2, { finish: false, prefix: "freed" });
        yield* finishWorker(callerId, resultJson(first!.result).threadIds[0]!);
        const [third] = yield* delegateMany(callerId, 1, { finish: false, prefix: "freed-next" });
        assert.notEqual(third!.result?.isError, true, JSON.stringify(third!.result));
        assert.equal(third!.created, 1);
      }),
    );

    it.effect("the fifth delegation for one user message is refused", () =>
      Effect.gen(function* () {
        const callerId = "ceiling-total";
        const outcomes = yield* delegateMany(callerId, 5, { finish: true, prefix: "total" });
        for (const outcome of outcomes.slice(0, 4)) {
          assert.notEqual(outcome.result?.isError, true, JSON.stringify(outcome.result));
        }
        const refused = JSON.stringify(outcomes[4]!.result);
        assert.equal(outcomes[4]!.result?.isError, true);
        assert.include(refused, "creation_limit_exceeded");
        assert.include(refused, "Orchestra limit reached (0 running / 4 this request).");
        assert.equal(outcomes[4]!.created, 0);
      }),
    );

    it.effect("a new user message resets the total", () =>
      Effect.gen(function* () {
        const callerId = "ceiling-reset";
        yield* delegateMany(callerId, 4, { finish: true, prefix: "reset" });
        // An automatic continuation is not a user message: the budget is still spent.
        yield* postMessage(callerId, "agent");
        const [continued] = yield* delegateMany(callerId, 1, { finish: true, prefix: "agent" });
        assert.equal(continued!.result?.isError, true);
        assert.include(JSON.stringify(continued!.result), "4 this request");

        yield* postMessage(callerId, "user");
        const [next] = yield* delegateMany(callerId, 1, { finish: true, prefix: "user" });
        assert.notEqual(next!.result?.isError, true, JSON.stringify(next!.result));
        assert.equal(next!.created, 1);
      }),
    );
  },
);
