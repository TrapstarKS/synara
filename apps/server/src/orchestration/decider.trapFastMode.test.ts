import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThread,
} from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";

const NOW = "2026-12-09T10:00:00.000Z";
const THREAD_ID = ThreadId.makeUnsafe("trap-fast-thread");

function makeReadModel(patch: Partial<OrchestrationThread> = {}): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: NOW,
    spaces: [],
    projects: [],
    threads: [
      {
        id: THREAD_ID,
        projectId: ProjectId.makeUnsafe("trap-fast-project"),
        title: "Trap fast",
        modelSelection: { provider: "codex", model: "gpt-5-codex" },
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        parentThreadId: null,
        sidechatSourceThreadId: null,
        createdAt: NOW,
        updatedAt: NOW,
        latestTurn: null,
        handoff: null,
        messages: [],
        session: null,
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        deletedAt: null,
        ...patch,
      },
    ],
  };
}

const turnStart = (trapFastMode?: boolean): OrchestrationCommand => ({
  type: "thread.turn.start",
  commandId: CommandId.makeUnsafe(`turn-${String(trapFastMode)}`),
  threadId: THREAD_ID,
  message: {
    messageId: MessageId.makeUnsafe(`message-${String(trapFastMode)}`),
    role: "user",
    text: "Continue",
    attachments: [],
  },
  interactionMode: "default",
  runtimeMode: "full-access",
  ...(trapFastMode !== undefined ? { trapFastMode } : {}),
  createdAt: NOW,
});

async function decide(readModel: OrchestrationReadModel, command: OrchestrationCommand) {
  const result = await Effect.runPromise(decideOrchestrationCommand({ readModel, command }));
  return (Array.isArray(result) ? result : [result]) as OrchestrationEvent[];
}

async function project(readModel: OrchestrationReadModel, events: OrchestrationEvent[]) {
  let next = readModel;
  for (const event of events) {
    next = await Effect.runPromise(
      projectEvent(next, { ...event, sequence: next.snapshotSequence + 1 }),
    );
  }
  return next;
}

const turnRequestedFlag = (events: OrchestrationEvent[]) => {
  const event = events.find((entry) => entry.type === "thread.turn-start-requested");
  return event?.type === "thread.turn-start-requested" ? event.payload.trapFastMode : "missing";
};

describe("trapFastMode decider", () => {
  it.each([true, false])("meta.update applies %s to the thread", async (trapFastMode) => {
    const readModel = makeReadModel({ trapFastMode: !trapFastMode });
    const events = await decide(readModel, {
      type: "thread.meta.update",
      commandId: CommandId.makeUnsafe("meta"),
      threadId: THREAD_ID,
      trapFastMode,
    });
    const next = await project(readModel, events);
    expect(next.threads[0]!.trapFastMode).toBe(trapFastMode);
  });

  it("meta.update without the field leaves the thread value", async () => {
    const readModel = makeReadModel({ trapFastMode: true });
    const events = await decide(readModel, {
      type: "thread.meta.update",
      commandId: CommandId.makeUnsafe("meta-title"),
      threadId: THREAD_ID,
      title: "Renamed",
    });
    expect(events[0]!.payload).not.toHaveProperty("trapFastMode");
    expect((await project(readModel, events)).threads[0]!.trapFastMode).toBe(true);
  });

  it.each([true, false])("absent uses thread value (%s)", async (threadValue) => {
    const events = await decide(makeReadModel({ trapFastMode: threadValue }), turnStart());
    expect(turnRequestedFlag(events)).toBe(threadValue);
  });

  it("thread without a stored value reads false", async () => {
    expect(turnRequestedFlag(await decide(makeReadModel(), turnStart()))).toBe(false);
  });

  it.each([true, false])("explicit wins (%s)", async (explicit) => {
    const events = await decide(makeReadModel({ trapFastMode: !explicit }), turnStart(explicit));
    expect(turnRequestedFlag(events)).toBe(explicit);
  });

  it("replay keeps the recorded value after the thread changes", async () => {
    const readModel = makeReadModel({ trapFastMode: true });
    const turnEvents = await decide(readModel, turnStart());
    const toggledOff = await project(
      readModel,
      await decide(readModel, {
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("meta-off"),
        threadId: THREAD_ID,
        trapFastMode: false,
      }),
    );
    // A turn start never rewrites the thread value, and its event keeps the effective one.
    const replayed = await project(toggledOff, turnEvents);
    expect(replayed.threads[0]!.trapFastMode).toBe(false);
    expect(turnRequestedFlag(turnEvents)).toBe(true);
    expect(turnRequestedFlag(await decide(readModel, turnStart()))).toBe(true);
  });
});
