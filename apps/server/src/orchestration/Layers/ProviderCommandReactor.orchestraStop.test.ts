// FILE: ProviderCommandReactor.orchestraStop.test.ts
// Purpose: ORQ-28 — a user Stop or delete of an Orchestra orchestrator interrupts its
//          running workers, archive stops them through the archived subtree, and
//          stopping a worker never reaches the orchestrator.
// Layer: Orchestration integration tests
// Depends on: providerCommandReactorHarness (ProviderCommandReactorLive with in-memory provider
//             and persistence services).

import type { OrchestrationEvent } from "@synara/contracts";
import { CommandId, DEFAULT_PROVIDER_INTERACTION_MODE, ThreadId } from "@synara/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  asProjectId,
  asTurnId,
  useProviderCommandReactorHarness,
} from "../testing/providerCommandReactorHarness.ts";

type Harness = Awaited<
  ReturnType<ReturnType<typeof useProviderCommandReactorHarness>["createHarness"]>
>;

const orchestrator = ThreadId.makeUnsafe("thread-1");
const runningWorker = ThreadId.makeUnsafe("orchestra-worker-running");
const idleWorker = ThreadId.makeUnsafe("orchestra-worker-idle");
const plainChild = ThreadId.makeUnsafe("plain-child-running");

const createChild = (
  harness: Harness,
  input: { threadId: ThreadId; worker: boolean; running: boolean },
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const createdAt = new Date().toISOString();
      yield* harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.makeUnsafe(`create-${input.threadId}`),
        threadId: input.threadId,
        projectId: asProjectId("project-1"),
        title: input.threadId,
        modelSelection: { provider: "codex", model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        // The gateway records the creator only on gateway-created threads.
        creationSource: "synara_mcp",
        sourceThreadId: orchestrator,
        ...(input.worker ? { orchestraRole: "worker" as const } : {}),
        createdAt,
      });
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.makeUnsafe(`session-${input.threadId}`),
        threadId: input.threadId,
        session: {
          threadId: input.threadId,
          status: input.running ? "running" : "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: input.running ? asTurnId(`turn-${input.threadId}`) : null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      });
    }),
  );

const interruptRequests = async (harness: Harness) => {
  const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
  return Array.from(events).filter(
    (event): event is Extract<OrchestrationEvent, { type: "thread.turn-interrupt-requested" }> =>
      event.type === "thread.turn-interrupt-requested",
  );
};

const interruptedThreads = async (harness: Harness) =>
  (await interruptRequests(harness)).map((event) => event.payload.threadId);

describe("ProviderCommandReactor Orchestra stop cascade", () => {
  const { createHarness } = useProviderCommandReactorHarness();

  const seedOrchestra = async () => {
    const harness = await createHarness();
    await createChild(harness, { threadId: runningWorker, worker: true, running: true });
    await createChild(harness, { threadId: idleWorker, worker: true, running: false });
    await createChild(harness, { threadId: plainChild, worker: false, running: true });
    await harness.drain();
    return harness;
  };

  it("user stop on an orchestrator interrupts its running workers", async () => {
    const harness = await seedOrchestra();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.makeUnsafe("user-stop-orchestrator"),
        threadId: orchestrator,
        requestedBy: "user",
        createdAt: new Date().toISOString(),
      }),
    );
    await harness.drain();

    const requests = await interruptRequests(harness);
    expect(requests.map((event) => event.payload.threadId)).toEqual([orchestrator, runningWorker]);
    expect(requests[1]?.payload.requestedBy).toBe("system");
    expect(requests[1]?.commandId).toMatch(/^server:orchestra-stop-cascade:/);
  });

  it("an agent stop on an orchestrator does not cascade", async () => {
    const harness = await seedOrchestra();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.makeUnsafe("agent-stop-orchestrator"),
        threadId: orchestrator,
        createdAt: new Date().toISOString(),
      }),
    );
    await harness.drain();

    expect(await interruptedThreads(harness)).toEqual([orchestrator]);
  });

  it("stopping a worker does not stop the orchestrator", async () => {
    const harness = await seedOrchestra();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.makeUnsafe("user-stop-worker"),
        threadId: runningWorker,
        requestedBy: "user",
        createdAt: new Date().toISOString(),
      }),
    );
    await harness.drain();

    expect(await interruptedThreads(harness)).toEqual([runningWorker]);
  });

  it("archiving the orchestrator archives and stops its workers", async () => {
    const harness = await seedOrchestra();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.makeUnsafe("archive-orchestrator"),
        threadId: orchestrator,
      }),
    );
    await harness.drain();

    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const archived = Array.from(events)
      .filter((event) => event.type === "thread.archived")
      .map((event) => event.payload.threadId);
    expect(archived).toEqual(
      expect.arrayContaining([orchestrator, runningWorker, idleWorker, plainChild]),
    );
    expect(harness.stopRuntimeSession.mock.calls.map(([call]) => call.threadId)).toContain(
      runningWorker,
    );
  });

  it("deleting the orchestrator interrupts its running workers", async () => {
    const harness = await seedOrchestra();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.makeUnsafe("delete-orchestrator"),
        threadId: orchestrator,
      }),
    );
    await harness.drain();

    expect(await interruptedThreads(harness)).toEqual([runningWorker]);
  });
});
