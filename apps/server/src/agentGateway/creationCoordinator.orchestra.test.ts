import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
  type SynaraCreateThreadsInput,
} from "@synara/contracts";
import { Effect, Layer, Option } from "effect";

import type { ServerConfigShape } from "../config.ts";
import type { GitCoreShape } from "../git/Services/GitCore.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import type { ProviderDiscoveryServiceShape } from "../provider/Services/ProviderDiscoveryService.ts";
import { makeCreateThreadsHandler } from "./creationCoordinator.ts";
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
        }),
      );
    }
  },
);
