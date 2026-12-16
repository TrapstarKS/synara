import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  OrchestrationMarkThreadSeenInput,
  OrchestrationShellStreamItem,
  ClientOrchestrationCommand,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ModelSelection,
  OrchestrationCommand,
  OrchestrationEvent,
  OrchestrationGetTurnDiffInput,
  OrchestrationReadModel,
  OrchestrationShellSnapshot,
  ProjectCreatedPayload,
  ProviderStartOptions,
  OrchestrationProposedPlan,
  OrchestrationSession,
  OrchestrationThreadPullRequest,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProjectCreateCommand,
  THREAD_NOTES_MAX_CHARS,
  THREAD_GOAL_BLOCK_ATTEMPT_LIMIT,
  THREAD_GOAL_MAX_CHARS,
  ThreadMetaUpdatedPayload,
  OrchestrationThread,
  OrchestrationThreadShell,
  ThreadTurnStartCommand,
  ThreadCreatedPayload,
  ThreadTurnDiff,
  ThreadHandoff,
  ThreadTurnStartRequestedPayload,
  ThreadTurnInterruptRequestedPayload,
} from "./orchestration";
import {
  CLAUDE_AUTO_MODEL_SLUG,
  MODEL_OPTIONS_BY_PROVIDER,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
} from "./model";
import { ModelAutoRoutedPayload } from "./modelRouting";

const decodeTurnDiffInput = Schema.decodeUnknownEffect(OrchestrationGetTurnDiffInput);
const decodeThreadTurnDiff = Schema.decodeUnknownEffect(ThreadTurnDiff);
const decodeProjectCreateCommand = Schema.decodeUnknownEffect(ProjectCreateCommand);
const decodeProjectCreatedPayload = Schema.decodeUnknownEffect(ProjectCreatedPayload);
const decodeThreadTurnStartCommand = Schema.decodeUnknownEffect(ThreadTurnStartCommand);

const decodeThreadTurnStartRequestedPayload = Schema.decodeUnknownEffect(
  ThreadTurnStartRequestedPayload,
);
const decodeOrchestrationProposedPlan = Schema.decodeUnknownEffect(OrchestrationProposedPlan);
const decodeOrchestrationSession = Schema.decodeUnknownEffect(OrchestrationSession);
const decodeThreadCreatedPayload = Schema.decodeUnknownEffect(ThreadCreatedPayload);
const decodeThreadMetaUpdatedPayload = Schema.decodeUnknownEffect(ThreadMetaUpdatedPayload);
const decodeOrchestrationThreadShell = Schema.decodeUnknownEffect(OrchestrationThreadShell);
const decodeProviderStartOptions = Schema.decodeUnknownEffect(ProviderStartOptions);
const decodeClientOrchestrationCommand = Schema.decodeUnknownEffect(ClientOrchestrationCommand);
const decodeOrchestrationCommand = Schema.decodeUnknownEffect(OrchestrationCommand);
const decodeOrchestrationEvent = Schema.decodeUnknownEffect(OrchestrationEvent);
const decodeThreadPullRequest = Schema.decodeUnknownEffect(OrchestrationThreadPullRequest);
const decodeModelSelection = Schema.decodeUnknownEffect(ModelSelection);

it.effect(
  "preserves explicit interrupt provenance and accepts historical requests without it",
  () =>
    Effect.gen(function* () {
      const input = {
        type: "thread.turn.interrupt",
        commandId: "stop-command",
        threadId: "thread-1",
        turnId: "turn-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        requestedBy: "user",
      };
      const command = yield* decodeClientOrchestrationCommand(input);
      assert.deepStrictEqual(command, input);
      const payload = {
        threadId: input.threadId,
        turnId: input.turnId,
        createdAt: input.createdAt,
        requestedBy: "user",
      };
      assert.deepStrictEqual(
        yield* Schema.decodeUnknownEffect(ThreadTurnInterruptRequestedPayload)(payload),
        payload,
      );
      const { requestedBy: _actor, ...legacy } = input;
      assert.deepStrictEqual(yield* decodeClientOrchestrationCommand(legacy), legacy);
    }),
);

it.effect("preserves account-scoped model selections through the JSON codec", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(ModelSelection);
    const selection = { provider: "codex", instanceId: "codex_work", model: "gpt-5.5" };
    const wire = JSON.parse(JSON.stringify(Schema.encodeUnknownSync(codec)(selection)));
    assert.deepStrictEqual(wire, selection);
    const decoded = yield* Schema.decodeUnknownEffect(codec)(wire);
    assert.deepStrictEqual(decoded, selection);
  }),
);

it.effect("decodes persisted continuous provider handoff events", () =>
  Effect.gen(function* () {
    const event = yield* decodeOrchestrationEvent({
      sequence: 1,
      eventId: "event-provider-handoff",
      aggregateKind: "thread",
      aggregateId: "thread-1",
      type: "thread.provider-handoff-requested",
      occurredAt: "2026-09-10T10:00:00.000Z",
      commandId: "cmd-provider-handoff",
      causationEventId: null,
      correlationId: "cmd-provider-handoff",
      metadata: {},
      payload: {
        threadId: "thread-1",
        sourceModelSelection: { provider: "claudeAgent", model: "claude-sonnet" },
        targetModelSelection: { provider: "grok", model: "grok-code" },
        createdAt: "2026-09-10T10:00:00.000Z",
      },
    });
    assert.equal(event.type, "thread.provider-handoff-requested");
  }),
);

it.effect("decodes last-known PRs persisted before draft/mergeability/diff fields existed", () =>
  Effect.gen(function* () {
    const legacy = yield* decodeThreadPullRequest({
      number: 42,
      title: "Legacy PR",
      url: "https://github.com/o/r/pull/42",
      baseBranch: "main",
      headBranch: "feature/legacy",
      state: "open",
    });
    assert.equal(legacy.number, 42);
    assert.equal(legacy.isDraft, undefined);
    assert.equal(legacy.mergeability, undefined);

    const enriched = yield* decodeThreadPullRequest({
      number: 43,
      title: "Enriched PR",
      url: "https://github.com/o/r/pull/43",
      baseBranch: "main",
      headBranch: "feature/enriched",
      state: "open",
      isDraft: true,
      mergeability: "conflicting",
      additions: 38,
      deletions: 36,
      changedFiles: 3,
    });
    assert.equal(enriched.isDraft, true);
    assert.equal(enriched.mergeability, "conflicting");
    assert.equal(enriched.additions, 38);
  }),
);

it.effect("preserves thread activity payloads through the RPC JSON codec", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(OrchestrationReadModel);
    const readModel = {
      snapshotSequence: 1,
      spaces: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
      projects: [],
      threads: [
        {
          id: "thread-1",
          codexThreadId: null,
          projectId: "project-1",
          title: "Thread 1",
          modelSelection: {
            provider: "codex",
            model: "gpt-5.5",
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          envMode: "local",
          branch: null,
          worktreePath: null,
          associatedWorktreePath: null,
          associatedWorktreeBranch: null,
          associatedWorktreeRef: null,
          createBranchFlowCompleted: false,
          parentThreadId: null,
          subagentAgentId: null,
          subagentNickname: null,
          subagentRole: null,
          forkSourceThreadId: null,
          sidechatSourceThreadId: null,
          lastKnownPr: null,
          handoff: null,
          latestTurn: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          archivedAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: [
            {
              id: "activity-1",
              tone: "tool",
              kind: "tool.completed",
              summary: "Ran command",
              payload: {
                itemType: "command_execution",
                data: {
                  item: {
                    command: "git status --short",
                  },
                },
              },
              turnId: null,
              sequence: 1,
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          checkpoints: [],
          session: null,
        },
      ],
    };

    const encoded = yield* Schema.encodeUnknownEffect(codec)(readModel);
    const decoded = yield* Schema.decodeUnknownEffect(codec)(encoded);
    const activity = decoded.threads[0]?.activities[0];

    assert.deepStrictEqual(activity?.payload, {
      itemType: "command_execution",
      data: {
        item: {
          command: "git status --short",
        },
      },
    });
  }),
);

it.effect("preserves provider instance ids when decoding model selections", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      provider: "claudeAgent",
      instanceId: "claude_work",
      model: "claude-sonnet-4-6",
    });

    assert.deepStrictEqual(parsed, {
      provider: "claudeAgent",
      instanceId: "claude_work",
      model: "claude-sonnet-4-6",
    });
  }),
);

it.effect("claude auto selection decodes", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      provider: "claudeAgent",
      model: CLAUDE_AUTO_MODEL_SLUG,
    });

    assert.deepStrictEqual(parsed, {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "auto",
    });
    const auto = MODEL_OPTIONS_BY_PROVIDER.claudeAgent.find(
      (option) => option.slug === CLAUDE_AUTO_MODEL_SLUG,
    );
    assert.equal(auto?.name, "Auto");
    assert.deepStrictEqual(auto?.capabilities.reasoningEffortLevels, []);
    assert.equal("auto" in MODEL_SLUG_ALIASES_BY_PROVIDER.claudeAgent, false);
  }),
);

it.effect("other providers unchanged", () =>
  Effect.gen(function* () {
    for (const provider of ["droid", "cursor"] as const) {
      const parsed = yield* decodeModelSelection({ provider, model: "auto" });
      assert.deepStrictEqual(parsed, { provider, instanceId: provider, model: "auto" });
      assert.equal(MODEL_OPTIONS_BY_PROVIDER[provider][0]?.slug, "auto");
    }
  }),
);

it("model auto-routed payload rejects extra fields", () => {
  const payload = {
    slot: "heavy",
    model: "claude-opus-5-5",
    effort: "high",
    autoCompactWindow: "auto",
    reasons: ["R4"],
    source: "rules",
    confidence: 0.8,
    role: "main",
    usage: { remainingPercent: 42, fresh: true },
  };
  const decode = Schema.decodeUnknownSync(ModelAutoRoutedPayload);
  assert.deepStrictEqual(decode(payload), payload);
  assert.throws(() => decode({ ...payload, prompt: "secret" }));
  assert.throws(() => decode({ ...payload, usage: { fresh: true, prompt: "secret" } }));
  assert.throws(() => decode({ ...payload, effort: "max" }));
  // Basic and the R10 rule, and what judged an uncertain decision.
  const basic = {
    ...payload,
    slot: "basic",
    reasons: ["R10"],
    source: "classifier",
    classifierLatencyMs: 120,
    judge: "resolver",
  };
  assert.deepStrictEqual(decode(basic), basic);
  assert.throws(() => decode({ ...basic, judge: "oracle" }));
});

it.effect("drops removed fork Codex profiles onto the default Codex instance", () =>
  Effect.gen(function* () {
    const profileId = "4ae646ed-62ad-4e45-965a-d11cd459a853";
    const legacy = yield* decodeModelSelection({ provider: "codex", model: "gpt-5.5", profileId });
    const explicit = yield* decodeModelSelection({
      provider: "codex",
      instanceId: "codex_work",
      model: "gpt-5.5",
      profileId,
    });

    assert.deepStrictEqual(legacy, {
      provider: "codex",
      instanceId: "codex",
      model: "gpt-5.5",
    });
    assert.deepStrictEqual(explicit, {
      provider: "codex",
      instanceId: "codex_work",
      model: "gpt-5.5",
    });
  }),
);

it.effect("normalizes mixed legacy option payloads when decoding model selections", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      provider: "claudeAgent",
      model: "claude-sonnet-4-6",
      options: {
        effort: "max",
        fastMode: true,
        budget: 12,
        nullish: null,
        nested: { foo: 1 },
      },
    });

    assert.deepStrictEqual(parsed, {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      options: { effort: "max", fastMode: true },
    });
  }),
);

it.effect("decodes providerless instance-id model selections from instance-id payloads", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      instanceId: "claude_work",
      model: "claude-sonnet-4-6",
    });

    assert.deepStrictEqual(parsed, {
      provider: "claudeAgent",
      instanceId: "claude_work",
      model: "claude-sonnet-4-6",
    });
  }),
);

it.effect("infers Claude for providerless opaque Sonnet instance selections", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      instanceId: "work",
      model: "sonnet-4",
    });

    assert.deepStrictEqual(parsed, {
      provider: "claudeAgent",
      instanceId: "work",
      model: "sonnet-4",
    });
  }),
);

it.effect("infers OpenCode for providerless OpenCode model selections", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      instanceId: "work",
      model: "opencode/minimax-m2.5-free",
    });

    assert.deepStrictEqual(parsed, {
      provider: "opencode",
      instanceId: "work",
      model: "opencode/minimax-m2.5-free",
    });
  }),
);

it.effect("decodes providerless Codex account selections from instance-id payloads", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      instanceId: "codex_personal",
      model: "gpt-5.4",
    });

    assert.deepStrictEqual(parsed, {
      provider: "codex",
      instanceId: "codex_personal",
      model: "gpt-5.4",
    });
  }),
);

it.effect("preserves Pi model selections through the JSON codec", () =>
  Effect.gen(function* () {
    const codec = Schema.fromJsonString(ModelSelection);
    const parsed = yield* Schema.decodeUnknownEffect(codec)(
      JSON.stringify({
        provider: "pi",
        model: "openai/gpt-5.5",
      }),
    );

    assert.deepStrictEqual(parsed, {
      provider: "pi",
      instanceId: "pi",
      model: "openai/gpt-5.5",
    });
  }),
);

it.effect("rejects turn diff input when fromTurnCount > toTurnCount", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeTurnDiffInput({
        threadId: "thread-1",
        fromTurnCount: 3,
        toTurnCount: 2,
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("rejects thread turn diff when fromTurnCount > toTurnCount", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeThreadTurnDiff({
        threadId: "thread-1",
        fromTurnCount: 3,
        toTurnCount: 2,
        diff: "patch",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("keeps generic conversation rollback internal-only", () =>
  Effect.gen(function* () {
    const rollbackCommand = {
      type: "thread.conversation.rollback",
      commandId: "cmd-rollback",
      threadId: "thread-1",
      messageId: "message-1",
      numTurns: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const clientResult = yield* Effect.exit(decodeClientOrchestrationCommand(rollbackCommand));
    assert.strictEqual(clientResult._tag, "Failure");

    const parsedInternal = yield* decodeOrchestrationCommand(rollbackCommand);
    assert.strictEqual(parsedInternal.type, "thread.conversation.rollback");
  }),
);

it.effect("trims branded ids and command string fields at decode boundaries", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreateCommand({
      type: "project.create",
      commandId: " cmd-1 ",
      projectId: " project-1 ",
      title: " Project Title ",
      workspaceRoot: " /tmp/workspace ",
      defaultModelSelection: {
        provider: "codex",
        model: " gpt-5.2 ",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.commandId, "cmd-1");
    assert.strictEqual(parsed.projectId, "project-1");
    assert.strictEqual(parsed.title, "Project Title");
    assert.strictEqual(parsed.workspaceRoot, "/tmp/workspace");
    assert.deepStrictEqual(parsed.defaultModelSelection, {
      provider: "codex",
      instanceId: "codex",
      model: "gpt-5.2",
    });
  }),
);

it.effect("decodes historical project.created payloads with a default provider", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreatedPayload({
      projectId: "project-1",
      title: "Project Title",
      workspaceRoot: "/tmp/workspace",
      defaultModelSelection: {
        provider: "codex",
        model: "gpt-5.4",
      },
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.defaultModelSelection?.provider, "codex");
    assert.strictEqual(parsed.isPinned, false);
  }),
);

it.effect("rejects command fields that become empty after trim", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeProjectCreateCommand({
        type: "project.create",
        commandId: "cmd-1",
        projectId: "project-1",
        title: "  ",
        workspaceRoot: "/tmp/workspace",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("decodes thread.turn.start defaults for provider, runtime mode, and dispatch mode", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-1",
      threadId: "thread-1",
      message: {
        messageId: "msg-1",
        role: "user",
        text: "hello",
        attachments: [],
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.modelSelection, undefined);
    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
    assert.strictEqual(parsed.interactionMode, DEFAULT_PROVIDER_INTERACTION_MODE);
    assert.strictEqual(parsed.dispatchMode, "queue");
  }),
);

it.effect("bounds initial turn text while preserving attachment-only turns", () =>
  Effect.gen(function* () {
    const command = (text: string, attachments: ReadonlyArray<unknown> = []) => ({
      type: "thread.turn.start",
      commandId: "cmd-turn-input-limit",
      threadId: "thread-1",
      message: { messageId: "msg-input-limit", role: "user", text, attachments },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const exact = yield* decodeThreadTurnStartCommand(
      command("x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
    );
    assert.strictEqual(exact.message.text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);

    const overLimit = yield* Effect.exit(
      decodeThreadTurnStartCommand(command("x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1))),
    );
    assert.strictEqual(overLimit._tag, "Failure");

    const whitespaceOnly = yield* Effect.exit(decodeThreadTurnStartCommand(command("   ")));
    assert.strictEqual(whitespaceOnly._tag, "Failure");

    const attachmentOnly = yield* decodeThreadTurnStartCommand(
      command("", [
        {
          type: "image",
          id: "thread-1-11111111-1111-4111-8111-111111111111",
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 1,
        },
      ]),
    );
    assert.strictEqual(attachmentOnly.message.attachments.length, 1);
  }),
);

it.effect("decodes thread.created runtime mode for historical events", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadCreatedPayload({
      threadId: "thread-1",
      projectId: "project-1",
      title: "Thread title",
      modelSelection: {
        provider: "codex",
        model: "gpt-5.4",
      },
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
    assert.strictEqual(parsed.modelSelection.provider, "codex");
  }),
);

it.effect("strips client-sent dispatchOrigin from thread.turn.start commands", () =>
  Effect.gen(function* () {
    const command = yield* decodeClientOrchestrationCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-start-origin",
      threadId: "thread-1",
      message: {
        messageId: "message-1",
        role: "user",
        text: "hello",
        attachments: [],
      },
      dispatchMode: "queue",
      dispatchOrigin: "automation",
      initialGoalStartedAt: "2026-01-01T00:00:00.000Z",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(command.type, "thread.turn.start");
    assert.strictEqual("dispatchOrigin" in command, false);
    assert.strictEqual("initialGoalStartedAt" in command, false);
  }),
);

it.effect("keeps the approved Plan turn ID internal to the server", () =>
  Effect.gen(function* () {
    const input = {
      type: "thread.interaction-mode.set",
      commandId: "cmd-interaction-mode-reason",
      threadId: "thread-1",
      interactionMode: "default",
      planApprovalTurnId: "turn-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    assert.deepStrictEqual(yield* decodeOrchestrationCommand(input), input);
    const clientCommand = yield* decodeClientOrchestrationCommand(input);
    assert.strictEqual(clientCommand.type, "thread.interaction-mode.set");
    assert.strictEqual("planApprovalTurnId" in clientCommand, false);
  }),
);

it.effect("rejects oversized thread notes payloads", () =>
  Effect.gen(function* () {
    const failed = yield* decodeThreadMetaUpdatedPayload({
      threadId: "thread-1",
      notes: "x".repeat(THREAD_NOTES_MAX_CHARS + 1),
      updatedAt: "2026-01-01T00:00:00.000Z",
    }).pipe(
      Effect.match({
        onFailure: () => true,
        onSuccess: () => false,
      }),
    );
    assert.strictEqual(failed, true);
  }),
);

it.effect("rejects oversized thread goal payloads", () =>
  Effect.gen(function* () {
    const failed = yield* decodeThreadMetaUpdatedPayload({
      threadId: "thread-1",
      goal: "x".repeat(THREAD_GOAL_MAX_CHARS + 1),
      updatedAt: "2026-01-01T00:00:00.000Z",
    }).pipe(
      Effect.match({
        onFailure: () => true,
        onSuccess: () => false,
      }),
    );
    assert.strictEqual(failed, true);
  }),
);

it.effect("decodes durable goal blocker commands and projection payloads", () =>
  Effect.gen(function* () {
    assert.strictEqual(THREAD_GOAL_BLOCK_ATTEMPT_LIMIT, 8);
    const command = yield* decodeOrchestrationCommand({
      type: "thread.meta.update",
      commandId: "cmd-goal-block-attempt",
      threadId: "thread-1",
      agentCallerThreadId: "thread-1",
      agentCallerTurnId: "turn-goal-block-attempt",
      goalBlockAttempt: true,
      goalBlockTurnId: "turn-goal-block-attempt",
    });
    assert.strictEqual(command.type, "thread.meta.update");
    if (command.type !== "thread.meta.update") return;
    assert.strictEqual(command.agentCallerThreadId, "thread-1");
    assert.strictEqual(command.agentCallerTurnId, "turn-goal-block-attempt");
    assert.strictEqual(command.goalBlockAttempt, true);
    assert.strictEqual(command.goalBlockTurnId, "turn-goal-block-attempt");

    const payload = yield* decodeThreadMetaUpdatedPayload({
      threadId: "thread-1",
      goalBlockCount: 3,
      goalBlockLastTurnId: "turn-goal-block-attempt",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(payload.goalBlockCount, 3);
    assert.strictEqual(payload.goalBlockLastTurnId, "turn-goal-block-attempt");
  }),
);

it.effect("strips internal goal blocker mutations from client meta commands", () =>
  Effect.gen(function* () {
    const command = yield* decodeClientOrchestrationCommand({
      type: "thread.meta.update",
      commandId: "cmd-client-goal-block-spoof",
      threadId: "thread-1",
      goalBlockAttempt: true,
      goalBlockTurnId: "turn-spoofed",
      goalBlockReset: true,
      agentCallerThreadId: "thread-attacker",
      agentCallerTurnId: "turn-attacker",
    });
    assert.strictEqual(command.type, "thread.meta.update");
    assert.strictEqual("goalBlockAttempt" in command, false);
    assert.strictEqual("goalBlockTurnId" in command, false);
    assert.strictEqual("goalBlockReset" in command, false);
    assert.strictEqual("agentCallerThreadId" in command, false);
    assert.strictEqual("agentCallerTurnId" in command, false);

    const archive = yield* decodeClientOrchestrationCommand({
      type: "thread.archive",
      commandId: "cmd-client-archive-spoof",
      threadId: "thread-1",
      agentCallerThreadId: "thread-attacker",
      agentCallerTurnId: "turn-attacker",
    });
    assert.strictEqual(archive.type, "thread.archive");
    assert.strictEqual("agentCallerThreadId" in archive, false);
    assert.strictEqual("agentCallerTurnId" in archive, false);

    const interrupt = yield* decodeClientOrchestrationCommand({
      type: "thread.turn.interrupt",
      commandId: "cmd-client-interrupt-spoof",
      threadId: "thread-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      agentCallerThreadId: "thread-attacker",
      agentCallerTurnId: "turn-attacker",
    });
    assert.strictEqual(interrupt.type, "thread.turn.interrupt");
    assert.strictEqual("agentCallerThreadId" in interrupt, false);
    assert.strictEqual("agentCallerTurnId" in interrupt, false);
  }),
);

it.effect("rejects normalized thread.turn.start commands with too many attachments", () =>
  Effect.gen(function* () {
    const failed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-too-many-attachments",
      threadId: "thread-1",
      message: {
        messageId: "msg-too-many-attachments",
        role: "user",
        text: "hello",
        attachments: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1 }, (_, index) => ({
          type: "image",
          id: `attachment-${index}`,
          name: `image-${index}.png`,
          mimeType: "image/png",
          sizeBytes: 1,
        })),
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    }).pipe(
      Effect.match({
        onFailure: () => true,
        onSuccess: () => false,
      }),
    );
    assert.strictEqual(failed, true);
  }),
);

it.effect("rejects client thread.turn.start commands with too many upload attachments", () =>
  Effect.gen(function* () {
    const failed = yield* decodeClientOrchestrationCommand({
      type: "thread.turn.start",
      commandId: "cmd-client-turn-too-many-attachments",
      threadId: "thread-1",
      message: {
        messageId: "msg-client-too-many-attachments",
        role: "user",
        text: "hello",
        attachments: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1 }, (_, index) => ({
          type: "image",
          id: `thread-1-00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          name: `image-${index}.png`,
          mimeType: "image/png",
          sizeBytes: 1,
        })),
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    }).pipe(
      Effect.match({
        onFailure: () => true,
        onSuccess: () => false,
      }),
    );
    assert.strictEqual(failed, true);
  }),
);

it.effect(
  "decodes thread.turn-start-requested defaults for provider, runtime mode, and interaction mode",
  () =>
    Effect.gen(function* () {
      const parsed = yield* decodeThreadTurnStartRequestedPayload({
        threadId: "thread-1",
        messageId: "msg-1",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      assert.strictEqual(parsed.modelSelection, undefined);
      assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
      assert.strictEqual(parsed.interactionMode, DEFAULT_PROVIDER_INTERACTION_MODE);
      assert.strictEqual(parsed.dispatchMode, "queue");
      assert.strictEqual(parsed.sourceProposedPlan, undefined);
    }),
);

it.effect("decodes thread.turn.start with and without trapFastMode", () =>
  Effect.gen(function* () {
    const base = {
      type: "thread.turn.start",
      commandId: "cmd-fast-1",
      threadId: "thread-1",
      message: { messageId: "msg-fast-1", role: "user", text: "hi", attachments: [] },
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    assert.strictEqual((yield* decodeThreadTurnStartCommand(base)).trapFastMode, undefined);
    assert.strictEqual(
      (yield* decodeThreadTurnStartCommand({ ...base, trapFastMode: true })).trapFastMode,
      true,
    );
    const client = yield* decodeClientOrchestrationCommand({ ...base, trapFastMode: false });
    assert.strictEqual(client.type === "thread.turn.start" && client.trapFastMode, false);
    const legacyClient = yield* decodeClientOrchestrationCommand(base);
    assert.strictEqual(
      legacyClient.type === "thread.turn.start" ? legacyClient.trapFastMode : null,
      undefined,
    );
  }),
);

it.effect("old event reads absent trapFastMode", () =>
  Effect.gen(function* () {
    const payload = {
      threadId: "thread-1",
      messageId: "msg-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    assert.strictEqual(
      (yield* decodeThreadTurnStartRequestedPayload(payload)).trapFastMode,
      undefined,
    );
    assert.strictEqual(
      (yield* decodeThreadTurnStartRequestedPayload({ ...payload, trapFastMode: true }))
        .trapFastMode,
      true,
    );
  }),
);

it.effect("decodes orchestration session runtime mode defaults", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationSession({
      threadId: "thread-1",
      status: "idle",
      providerName: null,
      providerSessionId: null,
      providerThreadId: null,
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
  }),
);

it.effect("defaults proposed plan implementation metadata for historical rows", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationProposedPlan({
      id: "plan-1",
      turnId: "turn-1",
      planMarkdown: "# Plan",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.implementedAt, null);
    assert.strictEqual(parsed.implementationThreadId, null);
  }),
);

it.effect("preserves user-input answer values through the RPC JSON codec", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(ClientOrchestrationCommand);
    const wire = {
      type: "thread.user-input.respond",
      commandId: "cmd-1",
      threadId: "thread-1",
      requestId: "req-1",
      answers: {
        single: "Purple",
        multi: ["Reading", "Coding"],
        skipped: null,
      },
      createdAt: "2026-05-19T16:14:28.202Z",
    };
    const decoded = yield* Schema.decodeUnknownEffect(codec)(wire);
    assert.deepStrictEqual(
      (decoded as Extract<typeof decoded, { type: "thread.user-input.respond" }>).answers,
      {
        single: "Purple",
        multi: ["Reading", "Coding"],
        skipped: null,
      },
    );
  }),
);

const decodeThreadHandoff = Schema.decodeUnknownEffect(ThreadHandoff);

it.effect("ThreadHandoff decodes legacy provider names instead of failing the row", () =>
  Effect.gen(function* () {
    const handoff = yield* decodeThreadHandoff({
      sourceThreadId: "thread-src",
      sourceProvider: "kilo",
      importedAt: "2026-01-01T00:00:00Z",
      bootstrapStatus: "completed",
    });
    assert.equal(handoff.sourceProvider, "opencode");

    const renamed = yield* decodeThreadHandoff({
      sourceThreadId: "thread-src",
      sourceProvider: "gemini",
      importedAt: "2026-01-01T00:00:00Z",
      bootstrapStatus: "completed",
    });
    assert.equal(renamed.sourceProvider, "antigravity");

    const current = yield* decodeThreadHandoff({
      sourceThreadId: "thread-src",
      sourceProvider: "codex",
      importedAt: "2026-01-01T00:00:00Z",
      bootstrapStatus: "completed",
    });
    assert.equal(current.sourceProvider, "codex");
  }),
);

it.effect("preserves optional empty thread shell verification across versions", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownEffect(OrchestrationShellSnapshot);
    const snapshot = {
      snapshotSequence: 0,
      spaces: [],
      projects: [],
      threads: [],
      updatedAt: "2026-10-13T10:00:00.000Z",
    };
    assert.deepStrictEqual(yield* decode(snapshot), snapshot);
    for (const emptyThreadShellVerified of [true, false]) {
      const input = { ...snapshot, emptyThreadShellVerified };
      assert.deepStrictEqual(yield* decode(input), input);
    }
    for (const emptyThreadShellVerified of ["true", 1, null]) {
      assert.equal(
        yield* decode({ ...snapshot, emptyThreadShellVerified }).pipe(Effect.isFailure),
        true,
      );
    }
  }),
);

it.effect("old thread shells decode with orchestraWorker null", () =>
  Effect.gen(function* () {
    const shell = yield* decodeOrchestrationThreadShell({
      id: "thread-1",
      projectId: "project-1",
      title: "Old thread",
      modelSelection: { provider: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      session: null,
    });
    assert.strictEqual(shell.orchestraWorker, null);
    assert.strictEqual(shell.orchestraRole, null);
  }),
);

it.effect("client meta update rejects orchestraRole", () =>
  Effect.gen(function* () {
    const command = yield* decodeClientOrchestrationCommand({
      type: "thread.meta.update",
      commandId: "cmd-client-orchestra-role-spoof",
      threadId: "thread-1",
      orchestraWorker: { provider: "claudeAgent", model: "claude-opus-4-6" },
      orchestraRole: "worker",
    });
    assert.strictEqual(command.type, "thread.meta.update");
    if (command.type !== "thread.meta.update") return;
    assert.strictEqual("orchestraRole" in command, false);
    assert.strictEqual(command.orchestraWorker?.provider, "claudeAgent");

    const disabled = yield* decodeClientOrchestrationCommand({
      type: "thread.meta.update",
      commandId: "cmd-client-orchestra-off",
      threadId: "thread-1",
      orchestraWorker: null,
    });
    if (disabled.type !== "thread.meta.update") return;
    assert.strictEqual(disabled.orchestraWorker, null);
  }),
);

it.effect("client thread create drops orchestraRole", () =>
  Effect.gen(function* () {
    const command = yield* decodeClientOrchestrationCommand({
      type: "thread.create",
      commandId: "cmd-client-create-orchestra-role-spoof",
      threadId: "thread-1",
      projectId: "project-1",
      title: "Spoof",
      modelSelection: { provider: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
      orchestraRole: "worker",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(command.type, "thread.create");
    assert.strictEqual("orchestraRole" in command, false);
  }),
);

it.effect("old snapshot reads trapFastMode false", () =>
  Effect.gen(function* () {
    const oldShell = {
      id: "thread-1",
      projectId: "project-1",
      title: "Old thread",
      modelSelection: { provider: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      session: null,
    };
    assert.strictEqual((yield* decodeOrchestrationThreadShell(oldShell)).trapFastMode, false);
    assert.strictEqual(
      (yield* decodeOrchestrationThreadShell({ ...oldShell, trapFastMode: true })).trapFastMode,
      true,
    );
    const oldThread = {
      ...oldShell,
      deletedAt: null,
      messages: [],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
    };
    const decodeThread = Schema.decodeUnknownEffect(OrchestrationThread);
    assert.strictEqual((yield* decodeThread(oldThread)).trapFastMode, false);
    assert.strictEqual(
      (yield* decodeThread({ ...oldThread, trapFastMode: true })).trapFastMode,
      true,
    );
  }),
);

it.effect("thread meta update carries optional trapFastMode", () =>
  Effect.gen(function* () {
    const base = { type: "thread.meta.update", commandId: "cmd-fast", threadId: "thread-1" };
    const absent = yield* decodeClientOrchestrationCommand(base);
    assert.strictEqual(absent.type === "thread.meta.update" && absent.trapFastMode, undefined);
    const on = yield* decodeClientOrchestrationCommand({ ...base, trapFastMode: true });
    assert.strictEqual(on.type === "thread.meta.update" && on.trapFastMode, true);

    assert.strictEqual(
      (yield* decodeThreadMetaUpdatedPayload({
        threadId: "thread-1",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })).trapFastMode,
      undefined,
    );
    assert.strictEqual(
      (yield* decodeThreadMetaUpdatedPayload({
        threadId: "thread-1",
        trapFastMode: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      })).trapFastMode,
      false,
    );
  }),
);

it.effect("preserves OpenCode runtime credentials in provider start options", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProviderStartOptions({
      opencode: {
        binaryPath: "/custom/bin/opencode",
        serverUrl: "http://127.0.0.1:4096",
        serverPassword: "legacy-opencode-secret",
      },
    });

    assert.deepStrictEqual(parsed, {
      opencode: {
        binaryPath: "/custom/bin/opencode",
        serverUrl: "http://127.0.0.1:4096",
        serverPassword: "legacy-opencode-secret",
      },
    });
  }),
);

it.effect("preserves the per-thread computer-control opt-in", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-computer-1",
      threadId: "thread-1",
      message: {
        messageId: "msg-computer-1",
        role: "user",
        text: "use the desktop",
        attachments: [],
      },
      enableComputerControl: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.enableComputerControl, true);
  }),
);

it.effect("preserves debug mode in thread turns and interaction-mode commands", () =>
  Effect.gen(function* () {
    const turn = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-debug-turn",
      threadId: "thread-1",
      message: {
        messageId: "msg-debug-turn",
        role: "user",
        text: "debug the failing request",
        attachments: [],
      },
      interactionMode: "debug",
      createdAt: "2026-08-11T00:00:00.000Z",
    });
    const modeChange = yield* decodeClientOrchestrationCommand({
      type: "thread.interaction-mode.set",
      commandId: "cmd-debug-mode",
      threadId: "thread-1",
      interactionMode: "debug",
      createdAt: "2026-08-11T00:00:00.000Z",
    });

    assert.strictEqual(turn.interactionMode, "debug");
    assert.strictEqual(modeChange.type, "thread.interaction-mode.set");
    if (modeChange.type === "thread.interaction-mode.set") {
      assert.strictEqual(modeChange.interactionMode, "debug");
    }
  }),
);

it.effect("strips client-sent agent dispatchOrigin from thread.turn.start commands", () =>
  Effect.gen(function* () {
    // The "agent" origin is reserved for turns dispatched through the Synara
    // agent gateway; WS clients must not be able to spoof it either.
    const command = yield* decodeClientOrchestrationCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-start-agent-origin",
      threadId: "thread-1",
      message: {
        messageId: "message-1",
        role: "user",
        text: "hello",
        attachments: [],
      },
      dispatchMode: "queue",
      dispatchOrigin: "agent",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(command.type, "thread.turn.start");
    assert.strictEqual("dispatchOrigin" in command, false);
  }),
);

it("carries an optional cleared-notification key on a thread read and its signal", () => {
  const read = { threadId: "thread-1", seenAt: "2026-12-11T10:00:00.000Z" };
  assert.deepStrictEqual(Schema.decodeUnknownSync(OrchestrationMarkThreadSeenInput)(read), read);
  assert.deepStrictEqual(
    Schema.decodeUnknownSync(OrchestrationMarkThreadSeenInput)({
      ...read,
      dismissedStatusKey: "Error:turn-1:boom",
    }),
    { ...read, dismissedStatusKey: "Error:turn-1:boom" },
  );
  assert.deepStrictEqual(
    Schema.decodeUnknownSync(OrchestrationShellStreamItem)({
      kind: "thread-seen",
      ...read,
      dismissedStatusKey: "Error:turn-1:boom",
    }),
    { kind: "thread-seen", ...read, dismissedStatusKey: "Error:turn-1:boom" },
  );
  assert.throws(() =>
    Schema.decodeUnknownSync(OrchestrationMarkThreadSeenInput)({ ...read, dismissedStatusKey: "" }),
  );
  assert.throws(() =>
    Schema.decodeUnknownSync(OrchestrationMarkThreadSeenInput)({
      ...read,
      dismissedStatusKey: "x".repeat(1025),
    }),
  );
});
