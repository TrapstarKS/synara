import { ProjectId, ThreadId, TurnId, type OrchestrationCommand } from "@synara/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Scope } from "effect";
import { describe, expect, it } from "vitest";

import {
  closeServerRuntimePipeline,
  resumeInterruptedWorkAfterBoot,
  startServerRuntimePipeline,
} from "./effectServer.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";

describe("server runtime pipeline shutdown", () => {
  it("persists accepted provider terminal work before the engine stops", async () => {
    const order: string[] = [];
    let terminalAccepted = false;
    let terminalPersisted = false;
    let attachmentsDrained = false;
    const subscriptionsScope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(
      Scope.addFinalizer(
        subscriptionsScope,
        Effect.sync(() => {
          expect(terminalAccepted).toBe(true);
          terminalPersisted = true;
          order.push("reactors-drained-and-persisted");
        }),
      ),
    );

    await Effect.runPromise(
      closeServerRuntimePipeline({
        orchestrationEngine: {
          quiesce: Effect.sync(() => order.push("engine-quiesced")),
          drain: Effect.sync(() => order.push("admitted-commands-drained")),
          stop: Effect.sync(() => {
            expect(terminalPersisted).toBe(true);
            expect(attachmentsDrained).toBe(true);
            order.push("engine-stopped");
          }),
        },
        providerService: {
          closeRuntimeEvents: Effect.sync(() => {
            terminalAccepted = true;
            order.push("provider-terminal-events-fenced");
          }),
        },
        managedAttachmentCleanup: {
          drain: Effect.sync(() => {
            expect(terminalPersisted).toBe(true);
            attachmentsDrained = true;
            order.push("managed-attachments-drained");
          }),
        },
        subscriptionsScope,
      }),
    );

    expect(order).toEqual([
      "engine-quiesced",
      "admitted-commands-drained",
      "provider-terminal-events-fenced",
      "reactors-drained-and-persisted",
      "managed-attachments-drained",
      "engine-stopped",
    ]);
  });
});

describe("server runtime pipeline startup", () => {
  it("settles restart-orphaned turns before background reactors start", async () => {
    const order: string[] = [];
    const reactor = (name: string) => ({
      start: () => Effect.sync(() => void order.push(`${name}-started`)),
    });
    const subscriptionsScope = await Effect.runPromise(Scope.make("sequential"));

    await Effect.runPromise(
      startServerRuntimePipeline({
        orchestrationReactor: {
          start: Effect.sync(() => void order.push("runtime-journal-replayed")),
          reconcileSettledOpenTurns: Effect.sync(() => void order.push("open-turn-ledger-pruned")),
        },
        reconcileRestartStuckTurns: Effect.sync(() => void order.push("restart-turns-settled")),
        reactors: [reactor("automation-scheduler"), reactor("provider-runtime-reconciler")],
        subscriptionsScope,
      }),
    );

    expect(order).toEqual([
      "runtime-journal-replayed",
      "restart-turns-settled",
      "open-turn-ledger-pruned",
      "automation-scheduler-started",
      "provider-runtime-reconciler-started",
    ]);
  });
});

type ResumeCommand = Extract<OrchestrationCommand, { readonly type: "thread.turn.resume" }>;

describe("server boot resume", () => {
  const PROJECT = ProjectId.makeUnsafe("project-1");
  const RECORDED_AT = "2026-06-14T10:00:00.000Z";
  const interruptedThread = (id: string, running = false) => ({
    id: ThreadId.makeUnsafe(id),
    projectId: PROJECT,
    deletedAt: null,
    archivedAt: null,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    session: null,
    latestTurn: {
      turnId: TurnId.makeUnsafe(running ? `${id}-next` : `${id}-turn`),
      state: running ? ("running" as const) : ("interrupted" as const),
      requestedAt: "2026-06-14T09:00:00.000Z",
      startedAt: "2026-06-14T09:00:01.000Z",
      completedAt: running ? null : "2026-06-14T09:59:00.000Z",
      assistantMessageId: null,
    },
  });

  it("quit-resume and restart continuation never double-resume", async () => {
    const threads = new Map(["quit", "cut"].map((id) => [id, interruptedThread(id)] as const));
    const dispatched: ResumeCommand[] = [];
    const engine = {
      getReadModel: () =>
        Effect.sync(() => ({
          threads: [...threads.values()],
          projects: [{ id: PROJECT, deletedAt: null }],
        })),
      dispatch: (command: ResumeCommand) =>
        Effect.sync(() => {
          dispatched.push(command);
          threads.set(command.threadId, interruptedThread(command.threadId, true));
          return { sequence: dispatched.length };
        }),
    };
    const quitRecord = {
      kind: "record" as const,
      record: {
        version: 1 as const,
        recordId: "quit-1",
        recordedAt: RECORDED_AT,
        continuationPrompt: "Continue where you left off.",
        threads: [
          { threadId: ThreadId.makeUnsafe("quit"), turnId: TurnId.makeUnsafe("quit-turn") },
        ],
      },
    };

    await Effect.runPromise(
      resumeInterruptedWorkAfterBoot({
        quitResumeRecord: quitRecord,
        previousResumeRecord: quitRecord,
        // Restart reconciliation also cut the quit-resumed thread.
        restartContinuations: ["quit", "cut"].map((id) => ({
          threadId: ThreadId.makeUnsafe(id),
          turnId: TurnId.makeUnsafe(`${id}-turn`),
        })),
        continueThreadsAfterRestart: true,
        bootId: "boot-1",
        restartReconciledAt: RECORDED_AT,
      }).pipe(
        Effect.provideService(OrchestrationEngineService, engine as never),
        Effect.provide(SqlitePersistenceMemory),
        Effect.provide(NodeServices.layer),
      ),
    );

    expect(dispatched.map((command) => [command.threadId, command.commandId])).toEqual([
      ["quit", "quit-resume:quit-1:quit"],
      ["cut", "restart-continuation:boot-1:cut"],
    ]);
  });
});
