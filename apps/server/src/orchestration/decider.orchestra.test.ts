import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  ProjectId,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { decideOrchestrationCommand } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";

const PROJECT_ID = ProjectId.makeUnsafe("project-orchestra");
const WORKER_THREAD_ID = ThreadId.makeUnsafe("thread-orchestra-worker");
const FORK_THREAD_ID = ThreadId.makeUnsafe("thread-orchestra-fork");
const MODEL_SELECTION = { provider: "claudeAgent" as const, model: "claude-sonnet-4-6" };
const WORKER = { provider: "codex" as const, model: "gpt-5" };
const NOW = "2026-12-09T00:00:00.000Z";

let sequence = 0;
async function apply(readModel: OrchestrationReadModel, command: unknown) {
  const result = await Effect.runPromise(
    decideOrchestrationCommand({ command: command as never, readModel }),
  );
  const events = (Array.isArray(result) ? result : [result]) as OrchestrationEvent[];
  let next = readModel;
  for (const event of events) {
    sequence += 1;
    next = await Effect.runPromise(
      projectEvent(next, { ...event, sequence, eventId: EventId.makeUnsafe(`evt-${sequence}`) }),
    );
  }
  return { events, readModel: next };
}

async function workerThreadReadModel() {
  let readModel = createEmptyReadModel(NOW);
  readModel = (
    await apply(readModel, {
      type: "project.create",
      commandId: CommandId.makeUnsafe("cmd-project"),
      projectId: PROJECT_ID,
      kind: "project",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      createdAt: NOW,
    })
  ).readModel;
  return apply(readModel, {
    type: "thread.create",
    commandId: CommandId.makeUnsafe("cmd-thread"),
    threadId: WORKER_THREAD_ID,
    projectId: PROJECT_ID,
    title: "Worker",
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    envMode: "local",
    branch: null,
    worktreePath: null,
    createBranchFlowCompleted: false,
    isPinned: false,
    parentThreadId: null,
    subagentAgentId: null,
    subagentNickname: null,
    subagentRole: null,
    lastKnownPr: null,
    orchestraRole: "worker",
    createdAt: NOW,
  });
}

const threadOf = (readModel: OrchestrationReadModel, threadId: ThreadId) =>
  readModel.threads.find((thread) => thread.id === threadId);

describe("orchestra thread state", () => {
  it("internal thread.create records orchestraRole", async () => {
    const { events, readModel } = await workerThreadReadModel();
    const created = events[0];
    expect(created?.type === "thread.created" && created.payload.orchestraRole).toBe("worker");
    expect(threadOf(readModel, WORKER_THREAD_ID)?.orchestraRole).toBe("worker");
    expect(threadOf(readModel, WORKER_THREAD_ID)?.orchestraWorker).toBeNull();
  });

  it("meta update stores and clears orchestraWorker", async () => {
    let { readModel } = await workerThreadReadModel();
    const update = (orchestraWorker: typeof WORKER | null, id: string) => ({
      type: "thread.meta.update",
      commandId: CommandId.makeUnsafe(id),
      threadId: WORKER_THREAD_ID,
      orchestraWorker,
    });
    const stored = await apply(readModel, update(WORKER, "cmd-set"));
    const event = stored.events[0];
    expect(event?.type === "thread.meta-updated" && event.payload.orchestraWorker).toEqual(WORKER);
    readModel = stored.readModel;
    expect(threadOf(readModel, WORKER_THREAD_ID)?.orchestraWorker).toMatchObject(WORKER);

    // An unrelated meta update leaves the worker untouched.
    readModel = (
      await apply(readModel, {
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-rename"),
        threadId: WORKER_THREAD_ID,
        title: "Renamed",
      })
    ).readModel;
    expect(threadOf(readModel, WORKER_THREAD_ID)?.orchestraWorker).toMatchObject(WORKER);

    readModel = (await apply(readModel, update(null, "cmd-clear"))).readModel;
    expect(threadOf(readModel, WORKER_THREAD_ID)?.orchestraWorker).toBeNull();
  });

  it("fork does not copy orchestraRole", async () => {
    const { readModel } = await workerThreadReadModel();
    const forked = await apply(readModel, {
      type: "thread.fork.create",
      commandId: CommandId.makeUnsafe("cmd-fork"),
      threadId: FORK_THREAD_ID,
      sourceThreadId: WORKER_THREAD_ID,
      projectId: PROJECT_ID,
      title: "Fork",
      modelSelection: MODEL_SELECTION,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access",
      envMode: "local",
      branch: null,
      worktreePath: null,
      createBranchFlowCompleted: false,
      importedMessages: [],
      createdAt: NOW,
    });
    expect(threadOf(forked.readModel, FORK_THREAD_ID)?.orchestraRole).toBeNull();
  });
});
