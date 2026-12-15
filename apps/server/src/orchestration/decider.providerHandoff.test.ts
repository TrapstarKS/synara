import {
  ClientOrchestrationCommand,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  OrchestrationCommand,
  ProjectId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type OrchestrationReadModel,
} from "@synara/contracts";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { decideOrchestrationCommand } from "./decider.ts";
import { threadModelSelectionChangedDetail } from "./Errors.ts";

const NOW = "2026-10-02T18:00:00.000Z";
const THREAD_ID = ThreadId.makeUnsafe("thread-provider-handoff");
const SOURCE: ModelSelection = { provider: "codex", model: "gpt-5.4" };

function makeReadModel(
  session: OrchestrationReadModel["threads"][number]["session"] = null,
  modelSelection: ModelSelection = SOURCE,
): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: NOW,
    spaces: [],
    projects: [],
    threads: [
      {
        id: THREAD_ID,
        projectId: ProjectId.makeUnsafe("project-provider-handoff"),
        title: "Provider handoff",
        modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: "feature/handoff",
        worktreePath: "/tmp/worktrees/handoff",
        createdAt: NOW,
        updatedAt: NOW,
        latestTurn: null,
        handoff: null,
        messages: [],
        session,
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        deletedAt: null,
      },
    ],
  };
}

const decideHandoff = (modelSelection: ModelSelection, readModel = makeReadModel()) =>
  Effect.runPromise(
    decideOrchestrationCommand({
      command: {
        type: "thread.meta.update",
        commandId: CommandId.makeUnsafe("cmd-provider-handoff"),
        threadId: THREAD_ID,
        modelSelection,
        providerHandoff: true,
      },
      readModel,
    }),
  );

describe("decider same-thread provider handoff", () => {
  it("checks the account at both handoff and follow-up admission after wire decoding", async () => {
    const source = { ...SOURCE, instanceId: "codex" };
    const target = { ...SOURCE, instanceId: "work" };
    const decide = (payload: Record<string, unknown>, selection: ModelSelection) => {
      const client = Schema.decodeUnknownSync(ClientOrchestrationCommand)({
        threadId: THREAD_ID,
        ...payload,
      });
      const command = Schema.decodeUnknownSync(OrchestrationCommand)(client);
      return Effect.runPromise(
        decideOrchestrationCommand({ command, readModel: makeReadModel(null, selection) }),
      );
    };
    const handoff = {
      type: "thread.meta.update",
      commandId: "cmd-switch",
      providerHandoff: true,
      expectedModelSelection: source,
      modelSelection: target,
    };
    const followUp = {
      type: "thread.turn.start",
      commandId: "cmd-follow-up",
      expectedModelSelection: target,
      message: { messageId: "follow-up", role: "user", text: "hello", attachments: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: NOW,
    };
    const changed = threadModelSelectionChangedDetail(THREAD_ID);
    await expect(decide(handoff, source)).resolves.toBeDefined();
    await expect(decide(handoff, target)).rejects.toThrow(changed);
    await expect(decide(followUp, target)).resolves.toBeDefined();
    await expect(decide(followUp, source)).rejects.toThrow(changed);
    const resume = {
      type: "thread.turn.resume",
      commandId: "cmd-resume",
      expectedModelSelection: target,
      createdAt: NOW,
    };
    await expect(decide(resume, target)).resolves.toBeDefined();
    await expect(decide(resume, source)).rejects.toThrow(changed);
    await expect(
      decide(
        {
          ...followUp,
          type: "thread.message.edit-and-resend",
          messageId: "follow-up",
          text: "edited",
        },
        source,
      ),
    ).rejects.toThrow(changed);
  });

  it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
    "refuses an account switch while %s is true",
    async (field) => {
      const model = makeReadModel();
      const threads = model.threads.map((thread) => ({ ...thread, [field]: true }));
      await expect(
        decideHandoff({ ...SOURCE, instanceId: "work" }, { ...model, threads }),
      ).rejects.toThrow(/waiting for an approval or an answer/);
    },
  );

  it("refuses a switch while the session still has an active turn", async () => {
    await expect(
      decideHandoff(
        { ...SOURCE, instanceId: "work" },
        makeReadModel({
          threadId: THREAD_ID,
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: TurnId.makeUnsafe("turn-1"),
          lastError: null,
          updatedAt: NOW,
        }),
      ),
    ).rejects.toThrow(/still has a running turn/);
  });

  it("records the source selection alongside the target selection", async () => {
    const event = await decideHandoff({ provider: "claudeAgent", model: "claude-sonnet-4-6" });
    const single = Array.isArray(event) ? event[0] : event;
    expect(single).toMatchObject({
      type: "thread.meta-updated",
      payload: {
        threadId: THREAD_ID,
        modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
        providerHandoff: { sourceModelSelection: SOURCE },
      },
    });
    // The handoff only rebinds the provider; the workspace stays untouched.
    expect(single?.payload).not.toHaveProperty("worktreePath");
    expect(single?.payload).not.toHaveProperty("branch");
  });

  it("allows native account switches on the same thread", async () => {
    for (const provider of ["codex", "claudeAgent"] as const) {
      const readModel = makeReadModel(null, { provider, model: "source" });
      const event = await decideHandoff(
        {
          provider,
          instanceId: `${provider}-work`,
          model: "target",
        },
        readModel,
      );
      expect(Array.isArray(event) ? event[0]?.type : event.type).toBe("thread.meta-updated");
    }
  });

  it("allows other accounts to start a fresh native session in the thread", async () => {
    await expect(
      decideHandoff(
        { provider: "cursor", instanceId: "cursor-work", model: "target" },
        makeReadModel(null, { provider: "cursor", model: "source" }),
      ),
    ).resolves.toBeDefined();
  });

  it("rejects a handoff to the same account", async () => {
    await expect(
      decideHandoff({
        provider: "codex",
        instanceId: "codex",
        model: "gpt-5.4",
      }),
    ).rejects.toThrow(/hand off to a new thread instead/);
  });

  it("rejects a handoff while the session is running", async () => {
    await expect(
      decideHandoff(
        { provider: "claudeAgent", model: "claude-sonnet-4-6" },
        makeReadModel({
          threadId: THREAD_ID,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: NOW,
        }),
      ),
    ).rejects.toThrow(/still has a running turn/);
  });
});
