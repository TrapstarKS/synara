import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationLatestTurn,
  type OrchestrationReadModel,
} from "@synara/contracts";
import { Effect } from "effect";
import { expect, it } from "vitest";

import { decideOrchestrationCommand } from "./decider.ts";
import { THREAD_AWAIT_DEFERRED } from "./threadAwaitGuard.ts";

const NOW = "2026-07-19T00:00:00.000Z";
const THREAD_ID = ThreadId.makeUnsafe("thread-await");
const SOURCE_TURN_ID = TurnId.makeUnsafe("turn-source");

const latestTurn = (
  state: OrchestrationLatestTurn["state"],
  turnId: TurnId = SOURCE_TURN_ID,
): OrchestrationLatestTurn => ({
  turnId,
  state,
  requestedAt: NOW,
  startedAt: NOW,
  completedAt: state === "running" ? null : NOW,
  assistantMessageId: null,
});

const readModel = (
  thread: Partial<OrchestrationReadModel["threads"][number]> = {},
): OrchestrationReadModel => ({
  snapshotSequence: 1,
  updatedAt: NOW,
  spaces: [],
  projects: [],
  threads: [
    {
      id: THREAD_ID,
      projectId: ProjectId.makeUnsafe("project-await"),
      title: "Await",
      modelSelection: { provider: "codex", model: "gpt-5-codex" },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
      createdAt: NOW,
      updatedAt: NOW,
      latestTurn: latestTurn("completed"),
      latestUserMessageAt: null,
      handoff: null,
      messages: [],
      session: null,
      activities: [],
      proposedPlans: [],
      checkpoints: [],
      deletedAt: null,
      ...thread,
    },
  ],
});

const resume = (
  command: Partial<Extract<OrchestrationCommand, { type: "thread.turn.start" }>> = {},
): OrchestrationCommand => ({
  type: "thread.turn.start",
  commandId: CommandId.makeUnsafe("wait-await:resume"),
  threadId: THREAD_ID,
  message: {
    messageId: MessageId.makeUnsafe("wait-await:message"),
    role: "user",
    text: "Synara thread wait completed.",
    attachments: [],
  },
  dispatchMode: "queue",
  dispatchOrigin: "agent",
  interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  runtimeMode: "full-access",
  awaitPrecondition: {
    waitId: "wait-await",
    sourceTurnId: SOURCE_TURN_ID,
    registeredSequence: 1,
  },
  createdAt: NOW,
  ...command,
});

const decide = (command: OrchestrationCommand, model: OrchestrationReadModel) =>
  Effect.runPromise(Effect.result(decideOrchestrationCommand({ command, readModel: model })));

it("transient precondition returns the deferred prefix", async () => {
  expect(await decide(resume(), readModel())).toMatchObject({ _tag: "Success" });
  for (const thread of [
    // A newer turn (the user's, D1) the guard has not re-anchored on yet.
    { latestTurn: latestTurn("completed", TurnId.makeUnsafe("turn-newer")) },
    // An errored or interrupted turn without Stop waits for the next completed turn (D2).
    { latestTurn: latestTurn("error") },
    { latestTurn: latestTurn("interrupted") },
    { latestTurn: null },
  ]) {
    const result = await decide(resume(), readModel(thread));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "OrchestrationCommandInvariantError" },
    });
    if (result._tag !== "Failure" || !("detail" in result.failure))
      throw new Error("Expected detail");
    expect(result.failure.detail.startsWith(THREAD_AWAIT_DEFERRED)).toBe(true);
  }
});

it("structural precondition stays final", async () => {
  for (const [command, thread] of [
    [resume(), { archivedAt: NOW }],
    [resume(), { parentThreadId: ThreadId.makeUnsafe("thread-parent") }],
    [resume({ dispatchOrigin: "user" }), {}],
    [resume({ dispatchMode: "steer" }), {}],
    [resume({ resumePrecondition: { recordedTurnId: SOURCE_TURN_ID, recordedAt: NOW } }), {}],
  ] as const) {
    expect(await decide(command, readModel(thread))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OrchestrationCommandInvariantError",
        detail: "The saved wait cannot resume this thread.",
      },
    });
  }
});
