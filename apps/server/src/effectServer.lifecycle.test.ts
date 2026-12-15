import { ProjectId, ThreadId, TurnId, type OrchestrationCommand } from "@synara/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Clock, Effect, Fiber, Logger, Scope } from "effect";
import { TestClock } from "effect/testing";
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
    let providerDrains = 0;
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
        orchestrationReactor: {
          drainProviderCommands: Effect.sync(() => {
            expect(terminalAccepted).toBe(providerDrains > 0);
            expect(terminalPersisted).toBe(false);
            order.push(
              providerDrains++ === 0
                ? "provider-commands-drained-before-close"
                : "provider-commands-drained",
            );
          }),
        },
        subscriptionsScope,
      }),
    );

    expect(order).toEqual([
      "engine-quiesced",
      "admitted-commands-drained",
      "provider-commands-drained-before-close",
      "provider-terminal-events-fenced",
      "provider-commands-drained",
      "reactors-drained-and-persisted",
      "managed-attachments-drained",
      "engine-stopped",
    ]);
  });

  it("shares the drain deadline and continues cleanup from a scope finalizer", async () => {
    const order: string[] = [];
    const startedAt = performance.now();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const subscriptionsScope = yield* Scope.make("sequential");
          yield* Effect.addFinalizer(() =>
            closeServerRuntimePipeline({
              orchestrationEngine: {
                quiesce: Effect.void,
                drain: Effect.void,
                stop: Effect.sync(() => void order.push("engine")),
              },
              orchestrationReactor: {
                drainProviderCommands: Effect.sync(() => order.push("drain")).pipe(
                  Effect.andThen(Effect.never),
                ),
              },
              providerService: {
                closeRuntimeEvents: Effect.sync(() => order.push("provider")).pipe(
                  Effect.andThen(Effect.sleep("500 millis")),
                ),
              },
              managedAttachmentCleanup: { drain: Effect.void },
              subscriptionsScope,
            }),
          );
        }),
      ),
    );
    expect(order).toEqual(["drain", "provider", "drain", "engine"]);
    // Independent per-pass timers would exceed this even without scheduling jitter.
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  }, 10_000);

  it.each([
    {
      outcome: "persists terminal output",
      beforeDrainMs: null,
      finalDrainMs: 250,
      shutdownMs: 3_750,
      deadlinePhases: ["before-close"],
    },
    {
      outcome: "reuses the remaining drain time",
      beforeDrainMs: 250,
      finalDrainMs: 1_500,
      shutdownMs: 4_250,
      deadlinePhases: [],
    },
    {
      outcome: "warns when terminal output cannot drain",
      beforeDrainMs: null,
      finalDrainMs: null,
      shutdownMs: 4_500,
      deadlinePhases: ["before-close", "after-close"],
    },
  ])(
    "$outcome after slow provider teardown",
    async ({ beforeDrainMs, finalDrainMs, shutdownMs, deadlinePhases }) => {
      const phases: string[] = [];
      const warnings: unknown[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });
      let elapsedMs = 0;
      let terminalOutput: string | undefined;
      let journaledOutput: string | undefined;

      await Effect.runPromise(
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          const subscriptionsScope = yield* Scope.make("sequential");
          yield* Scope.addFinalizer(
            subscriptionsScope,
            Effect.sync(() => void phases.push("subscriptions closed")),
          );
          const shutdown = yield* closeServerRuntimePipeline({
            orchestrationEngine: {
              quiesce: Effect.void,
              drain: Effect.void,
              stop: Effect.gen(function* () {
                elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
                phases.push("engine stopped");
              }),
            },
            orchestrationReactor: {
              drainProviderCommands: Effect.suspend(() => {
                if (terminalOutput === undefined) {
                  return beforeDrainMs === null ? Effect.never : Effect.sleep(beforeDrainMs);
                }
                phases.push("terminal drain started");
                if (finalDrainMs === null) return Effect.never;
                return Effect.sleep(finalDrainMs).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      journaledOutput = terminalOutput;
                    }),
                  ),
                );
              }),
            },
            providerService: {
              closeRuntimeEvents: Effect.sleep("2500 millis").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    terminalOutput = "final assistant output";
                    phases.push("provider closed");
                  }),
                ),
              ),
            },
            managedAttachmentCleanup: { drain: Effect.void },
            subscriptionsScope,
          }).pipe(Effect.forkChild);
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.join(shutdown);
        }).pipe(
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.scoped,
          Effect.timeout("5 seconds"),
        ),
      );

      expect(phases).toEqual([
        "provider closed",
        "terminal drain started",
        "subscriptions closed",
        "engine stopped",
      ]);
      expect(journaledOutput).toBe(finalDrainMs === null ? undefined : "final assistant output");
      expect(elapsedMs).toBe(shutdownMs);
      expect(warnings).toEqual(
        deadlinePhases.map((phase) => ["provider shutdown drain reached its deadline", { phase }]),
      );
    },
  );

  it("still closes the provider, subscribers and engine when the journal cannot drain", async () => {
    const order: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const subscriptionsScope = yield* Scope.make("sequential");
        yield* Scope.addFinalizer(
          subscriptionsScope,
          Effect.sync(() => void order.push("scope")),
        );
        yield* closeServerRuntimePipeline({
          orchestrationEngine: {
            quiesce: Effect.void,
            drain: Effect.void,
            stop: Effect.sync(() => void order.push("engine")),
          },
          orchestrationReactor: { drainProviderCommands: Effect.die("journal cursor blocked") },
          providerService: { closeRuntimeEvents: Effect.sync(() => void order.push("provider")) },
          managedAttachmentCleanup: { drain: Effect.void },
          subscriptionsScope,
        });
      }),
    );
    expect(order).toEqual(["provider", "scope", "engine"]);
  });

  it("finishes shutdown and preserves defects from provider and subscriber teardown", async () => {
    const order: string[] = [];
    const subscriptionsScope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(
      Scope.addFinalizer(
        subscriptionsScope,
        Effect.sync(() => {
          order.push("scope");
          throw new Error("subscriber cleanup failed");
        }),
      ),
    );
    const outcome = await Effect.runPromise(
      closeServerRuntimePipeline({
        orchestrationEngine: {
          quiesce: Effect.void,
          drain: Effect.void,
          stop: Effect.sync(() => void order.push("engine")),
        },
        orchestrationReactor: {
          drainProviderCommands: Effect.sync(() => void order.push("drain")),
        },
        providerService: {
          closeRuntimeEvents: Effect.sync(() => {
            order.push("provider");
            throw new Error("provider cleanup failed");
          }),
        },
        managedAttachmentCleanup: { drain: Effect.sync(() => void order.push("attachments")) },
        subscriptionsScope,
      }).pipe(Effect.exit),
    );
    expect(order).toEqual(["drain", "provider", "drain", "scope", "attachments", "engine"]);
    if (outcome._tag !== "Failure") throw new Error("Expected shutdown defects");
    expect(Cause.prettyErrors(outcome.cause).map((error) => error.message)).toEqual([
      "provider cleanup failed",
      "subscriber cleanup failed",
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
