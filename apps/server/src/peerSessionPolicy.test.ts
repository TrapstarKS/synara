import {
  COMPUTER_WS_METHODS,
  COORDINATION_WS_METHODS,
  ClientOrchestrationCommand,
  DEVICE_WS_METHODS,
  MateCardKind,
  ORCHESTRATION_WS_METHODS,
  OrchestrationCommand,
  ThreadId,
  WS_METHODS,
} from "@synara/contracts";
import { Effect, Exit, Option, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  isPeerCommandTypeAllowed,
  isPeerHumanOnlyMethod,
  makePeerMateCardKindLookup,
  PEER_MATE_CARD_DENIED_MESSAGE,
  PEER_MATE_CARD_KIND_ACCESS,
  type PeerMateCardKindLookup,
  requirePeerMateCardActionAllowed,
  limitPeerSettleCommand,
  isPeerMaintenanceMethod,
  isPeerMethodAllowed,
  PEER_COMMAND_DENIED_MESSAGE,
  PEER_COMMAND_TYPE_ACCESS,
  PEER_ACCEPT_FOR_SESSION_DENIED_MESSAGE,
  PEER_ACCOUNT_HANDOFF_DENIED_MESSAGE,
  PEER_HUMAN_ONLY_THREAD_ACTION_MESSAGE,
  PEER_ORCHESTRATION_METHOD_ACCESS,
  PEER_STALE_INTERACTION_MESSAGE,
  PEER_WORKSPACE_DENIED_MESSAGE,
  PEER_WS_METHOD_ACCESS,
  type PeerPendingInteractionLookup,
  requirePeerCommandTypeAllowed,
  sanitizePeerDispatchCommand,
} from "./peerSessionPolicy";
import { stripPeerDispatchCommandPrivileges } from "./orchestration/dispatchCommandNormalization";
import type { ProjectionPendingInteraction } from "./persistence/Services/ProjectionPendingInteractions";
import {
  CurrentWsPeerActor,
  CurrentWsSessionRole,
  type WsSessionRole,
} from "./wsConnectionSessions";

describe("peerSessionPolicy", () => {
  it("every ws method is classified", () => {
    expect(Object.keys(PEER_WS_METHOD_ACCESS).toSorted()).toEqual(
      Object.keys(WS_METHODS).toSorted(),
    );
    expect(Object.keys(PEER_ORCHESTRATION_METHOD_ACCESS).toSorted()).toEqual(
      Object.keys(ORCHESTRATION_WS_METHODS).toSorted(),
    );
  });

  it("allows exactly the D5 methods", () => {
    const allowed = [
      ...Object.values(WS_METHODS),
      ...Object.values(ORCHESTRATION_WS_METHODS),
    ].filter((method) => isPeerMethodAllowed(method));
    expect(allowed.toSorted()).toEqual(
      [
        WS_METHODS.serverGetEnvironment,
        WS_METHODS.serverReadAttachment,
        WS_METHODS.serverUploadAttachment,
        WS_METHODS.serverGetRuntimeStatus,
        WS_METHODS.providerListModels,
        WS_METHODS.providerGetComposerCapabilities,
        WS_METHODS.providerListCommands,
        WS_METHODS.gitStatus,
        WS_METHODS.gitReadWorkingTreeDiff,
        WS_METHODS.serverReadThreadDiagnostics,
        ORCHESTRATION_WS_METHODS.getShellSnapshot,
        ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot,
        ORCHESTRATION_WS_METHODS.searchThreads,
        ORCHESTRATION_WS_METHODS.subscribeShell,
        ORCHESTRATION_WS_METHODS.unsubscribeShell,
        ORCHESTRATION_WS_METHODS.subscribeThread,
        ORCHESTRATION_WS_METHODS.unsubscribeThread,
        ORCHESTRATION_WS_METHODS.getTurnDiff,
        ORCHESTRATION_WS_METHODS.getFullThreadDiff,
        ORCHESTRATION_WS_METHODS.listProviderDeliveryBlockers,
        ORCHESTRATION_WS_METHODS.dispatchCommand,
        ORCHESTRATION_WS_METHODS.settleTurnDispatch,
        // BOTN-D08: Mates reading, chat and stopping work.
        WS_METHODS.matesList,
        WS_METHODS.subscribeMatesEvents,
        WS_METHODS.matesMarkRead,
        WS_METHODS.matesReact,
        WS_METHODS.matesCardAction,
        WS_METHODS.matesCancelDelegation,
        WS_METHODS.matesStopAll,
        WS_METHODS.matesMergeProof,
        // The composer catalog, seen state and Hub reads (owner decision, 2026-12-10).
        WS_METHODS.serverGetComposerCatalog,
        // Owner usage windows without identity, and the owner's own recap generation (2026-12-10).
        WS_METHODS.serverReadProviderUsageSummary,
        WS_METHODS.serverGenerateThreadRecap,
        ORCHESTRATION_WS_METHODS.markThreadSeen,
        WS_METHODS.projectAgentGetOverview,
        WS_METHODS.projectAgentListSummaries,
        WS_METHODS.projectAgentListProposals,
        // Hub and connector proposal cards in a peer transcript (owner decision, 2026-12-10).
        WS_METHODS.projectAgentResolveProposal,
        WS_METHODS.serverGetMcpConnectorProposal,
        WS_METHODS.serverResolveMcpConnectorProposal,
        WS_METHODS.projectAgentListTasks,
        WS_METHODS.projectAgentListEvidence,
        WS_METHODS.projectAgentListThreadIndex,
        WS_METHODS.projectAgentListActivity,
        WS_METHODS.projectAgentListDocuments,
        WS_METHODS.projectAgentReadDocument,
        WS_METHODS.subscribeProjectAgentEvents,
        // Read-only file access between paired computers (owner decision, 2026-12-11).
        WS_METHODS.projectsReadFile,
        WS_METHODS.projectsCreateLocalFilePreviewGrant,
        WS_METHODS.projectsResolveEntry,
        WS_METHODS.serverReadFileImage,
      ].toSorted(),
    );
  });

  it("denies everything outside the classified groups", () => {
    for (const method of [
      ...Object.values(COMPUTER_WS_METHODS),
      ...Object.values(DEVICE_WS_METHODS),
      ...Object.values(COORDINATION_WS_METHODS),
      "unknown.method",
      "",
    ]) {
      expect(isPeerMethodAllowed(method), method).toBe(false);
    }
  });

  it("every command type is classified", () => {
    const keys = Object.keys(PEER_COMMAND_TYPE_ACCESS).toSorted();
    expect(keys).toEqual(commandTypes(OrchestrationCommand));
    // The wire union (dispatchCommand input) is fully covered too.
    for (const type of commandTypes(ClientOrchestrationCommand)) {
      expect(keys, type).toContain(type);
    }
  });

  it("allows exactly the D5 command types", () => {
    expect(commandTypes(OrchestrationCommand).filter(isPeerCommandTypeAllowed)).toEqual(
      [
        "thread.create",
        "thread.turn.start",
        "thread.turn.interrupt",
        "thread.approval.respond",
        "thread.user-input.respond",
        "thread.async-user-input.dismiss",
        "thread.runtime-mode.set",
        "thread.interaction-mode.set",
        // Thread management from a paired computer (owner decision, 2026-12-10).
        "thread.meta.update",
        "thread.archive",
        "thread.unarchive",
        "thread.delete",
        "thread.pinned-message.add",
        "thread.pinned-message.remove",
        "thread.pinned-message.done.set",
        "thread.pinned-message.label.set",
        "thread.task.stop",
        "thread.task.background",
        "thread.session.stop",
        // Everything the owner can do in a thread (owner decision, 2026-12-10).
        "thread.turn.resume",
        "thread.claude-cache.respond",
        "thread.checkpoint.revert",
        "thread.message.edit-and-resend",
      ].toSorted(),
    );
    for (const type of ["unknown.type", "", "toString", "__proto__", "constructor"]) {
      expect(isPeerCommandTypeAllowed(type), type).toBe(false);
    }
  });

  describe("dispatchCommand guard", () => {
    const run = (role: WsSessionRole, type: string) =>
      Effect.runSyncExit(
        requirePeerCommandTypeAllowed({ type }).pipe(
          Effect.provideService(CurrentWsSessionRole, role),
        ),
      );
    const allowed = Object.entries(PEER_COMMAND_TYPE_ACCESS)
      .filter(([, access]) => access === "allow")
      .map(([type]) => type);
    const denied = Object.entries(PEER_COMMAND_TYPE_ACCESS)
      .filter(([, access]) => access === "deny")
      .map(([type]) => type);

    it.each(allowed)("peer may dispatch %s", (type) => {
      expect(Exit.isSuccess(run("peer", type))).toBe(true);
    });

    it.each(["project", "space", "thread", "unknown"])(
      "peer is refused every denied %s.* type",
      (group) => {
        const types =
          group === "unknown"
            ? ["unknown.type", "__proto__", ""]
            : denied.filter((type) => type.startsWith(`${group}.`));
        expect(types.length).toBeGreaterThan(0);
        for (const type of types) {
          const exit = run("peer", type);
          expect(Exit.isFailure(exit), type).toBe(true);
          expect(JSON.stringify(exit), type).toContain(PEER_COMMAND_DENIED_MESSAGE);
        }
      },
    );

    it("owner and client are not narrowed", () => {
      for (const role of ["owner", "client"] as const) {
        for (const type of denied) expect(Exit.isSuccess(run(role, type)), type).toBe(true);
      }
    });
  });

  describe("dispatchCommand payload guard (DEV-27)", () => {
    const now = "2026-12-09T00:00:00.000Z";
    const threadCreate = Schema.decodeUnknownSync(ClientOrchestrationCommand)({
      type: "thread.create",
      commandId: "cmd-create",
      threadId: "thread-1",
      projectId: "project-1",
      title: "Peer thread",
      modelSelection: { provider: "codex", model: "gpt-5" },
      runtimeMode: "approval-required",
      branch: null,
      worktreePath: null,
      createdAt: now,
    });
    const approval = (overrides: Record<string, unknown> = {}) =>
      Schema.decodeUnknownSync(ClientOrchestrationCommand)({
        type: "thread.approval.respond",
        commandId: "cmd-approval",
        threadId: "thread-1",
        requestId: "request-1",
        lifecycleGeneration: "generation-2",
        decision: "accept",
        createdAt: now,
        ...overrides,
      });
    const userInput = (overrides: Record<string, unknown> = {}) =>
      Schema.decodeUnknownSync(ClientOrchestrationCommand)({
        type: "thread.user-input.respond",
        commandId: "cmd-user-input",
        threadId: "thread-1",
        requestId: "request-1",
        lifecycleGeneration: "generation-2",
        answers: { q: "yes" },
        createdAt: now,
        ...overrides,
      });
    const row = (
      interactionKind: ProjectionPendingInteraction["interactionKind"],
      lifecycleGeneration: string | null,
    ) =>
      ({
        interactionKind,
        requestId: "request-1",
        threadId: "thread-1",
        turnId: null,
        lifecycleGeneration,
        status: "pending",
        decision: null,
        responseCommandId: null,
        responseRequestedAt: null,
        createdAt: now,
        resolvedAt: null,
      }) as ProjectionPendingInteraction;
    const lookupReturning =
      (current: ProjectionPendingInteraction | null): PeerPendingInteractionLookup =>
      (input) =>
        Effect.succeed(
          current !== null &&
            current.interactionKind === input.interactionKind &&
            current.requestId === input.requestId &&
            current.threadId === input.threadId
            ? Option.some(current)
            : Option.none(),
        );
    const run = (
      role: WsSessionRole,
      command: ClientOrchestrationCommand,
      lookup: PeerPendingInteractionLookup | undefined = lookupReturning(null),
      actor: "human" | "agent" = "agent",
    ) =>
      Effect.runSyncExit(
        sanitizePeerDispatchCommand(command, lookup).pipe(
          Effect.provideService(CurrentWsSessionRole, role),
          Effect.provideService(CurrentWsPeerActor, actor),
        ),
      );
    const expectDenied = (exit: Exit.Exit<unknown, unknown>, message: string, label: string) => {
      expect(Exit.isFailure(exit), label).toBe(true);
      expect(JSON.stringify(exit), label).toContain(message);
    };

    it("peer may create a local thread without workspace paths", () => {
      const exit = run("peer", threadCreate);
      expect(Exit.isSuccess(exit) && exit.value).toEqual(threadCreate);
    });

    const handoff = (overrides: Record<string, unknown> = {}) =>
      Schema.decodeUnknownSync(ClientOrchestrationCommand)({
        type: "thread.meta.update",
        commandId: "cmd-switch",
        threadId: "thread-1",
        providerHandoff: true,
        expectedModelSelection: { provider: "codex", model: "gpt-5" },
        modelSelection: { provider: "codex", instanceId: "work", model: "gpt-5" },
        ...overrides,
      });

    it.each(["codex", "claudeAgent"])(
      "preserves a person's %s account switch without granting other metadata privileges",
      (provider) => {
        const expectedModelSelection = { provider, instanceId: "work", model: "source" };
        const modelSelection = { provider, instanceId: provider, model: "target" };
        const command = handoff({ expectedModelSelection, modelSelection, worktreePath: "/tmp" });
        const exit = run("peer", command, undefined, "human");
        expect(
          Exit.isSuccess(exit) && stripPeerDispatchCommandPrivileges(exit.value, "human"),
        ).toEqual(handoff({ expectedModelSelection, modelSelection }));
        expectDenied(run("peer", command), PEER_ACCOUNT_HANDOFF_DENIED_MESSAGE, "agent");
        expect(stripPeerDispatchCommandPrivileges(command)).not.toHaveProperty("providerHandoff");
      },
    );

    it.each([
      ["missing source", { expectedModelSelection: undefined }],
      ["missing target", { modelSelection: undefined }],
      ["same account", { modelSelection: { provider: "codex", model: "another" } }],
      ["cross-provider", { modelSelection: { provider: "claudeAgent", model: "target" } }],
      ["stopping background work", { providerHandoffStopsBackgroundTasks: true }],
      [
        "unsupported provider",
        {
          expectedModelSelection: { provider: "cursor", model: "source" },
          modelSelection: { provider: "cursor", instanceId: "work", model: "target" },
        },
      ],
    ] as const)("rejects a peer handoff with %s before writing the model", (label, overrides) => {
      const command = handoff(overrides);
      expectDenied(
        run("peer", command, undefined, "human"),
        PEER_ACCOUNT_HANDOFF_DENIED_MESSAGE,
        label,
      );
      expect(Exit.isSuccess(run("owner", command))).toBe(true);
      const stripped = stripPeerDispatchCommandPrivileges(command, "human");
      expect(stripped).not.toHaveProperty("providerHandoff");
      expect(stripped).not.toHaveProperty("providerHandoffStopsBackgroundTasks");
    });

    it.each([
      ["workingDirectory", { workingDirectory: "/tmp/elsewhere" }],
      ["worktreePath", { worktreePath: "/tmp/worktree" }],
      ["associatedWorktreePath", { associatedWorktreePath: "/tmp/worktree" }],
      ["associatedWorktreeBranch", { associatedWorktreeBranch: "feature" }],
      ["associatedWorktreeRef", { associatedWorktreeRef: "abc123" }],
      ["envMode worktree", { envMode: "worktree" }],
    ] as const)("peer thread.create with %s is refused", (label, overrides) => {
      const command = { ...threadCreate, ...overrides } as ClientOrchestrationCommand;
      expectDenied(run("peer", command), PEER_WORKSPACE_DENIED_MESSAGE, label);
      expect(Exit.isSuccess(run("owner", command)), label).toBe(true);
    });

    it.each(["agent", "system", undefined] as const)(
      "peer interrupt with requestedBy %s is recorded as the user",
      (requestedBy) => {
        const command = Schema.decodeUnknownSync(ClientOrchestrationCommand)({
          type: "thread.turn.interrupt",
          commandId: "cmd-interrupt",
          threadId: "thread-1",
          ...(requestedBy ? { requestedBy } : {}),
          createdAt: now,
        });
        const exit = run("peer", command);
        expect(Exit.isSuccess(exit) && exit.value).toEqual({ ...command, requestedBy: "user" });
        const ownerExit = run("owner", command);
        expect(Exit.isSuccess(ownerExit) && ownerExit.value).toBe(command);
      },
    );

    it("peer acceptForSession is refused even for the current generation", () => {
      const command = approval({ decision: "acceptForSession" });
      const lookup = lookupReturning(row("approval", "generation-2"));
      expectDenied(run("peer", command, lookup), PEER_ACCEPT_FOR_SESSION_DENIED_MESSAGE, "peer");
      expect(Exit.isSuccess(run("owner", command, lookup))).toBe(true);
    });

    describe.each([
      ["thread.approval.respond", approval, "approval"],
      ["thread.user-input.respond", userInput, "userInput"],
    ] as const)("%s lifecycleGeneration", (_type, make, kind) => {
      it("passes with the current generation", () => {
        const command = make();
        const exit = run("peer", command, lookupReturning(row(kind, "generation-2")));
        expect(Exit.isSuccess(exit) && exit.value).toBe(command);
      });

      it("is refused without a generation", () => {
        const command = make({ lifecycleGeneration: undefined });
        const lookup = lookupReturning(row(kind, "generation-2"));
        expectDenied(run("peer", command, lookup), PEER_STALE_INTERACTION_MESSAGE, "missing");
        expect(Exit.isSuccess(run("owner", command, lookup))).toBe(true);
      });

      it("is refused with a stale generation", () => {
        const lookup = lookupReturning(row(kind, "generation-1"));
        expectDenied(run("peer", make(), lookup), PEER_STALE_INTERACTION_MESSAGE, "stale");
      });

      it("is refused when the row has no generation, is unknown, or cannot be read", () => {
        expectDenied(
          run("peer", make(), lookupReturning(row(kind, null))),
          PEER_STALE_INTERACTION_MESSAGE,
          "null row generation",
        );
        expectDenied(
          run("peer", make(), lookupReturning(null)),
          PEER_STALE_INTERACTION_MESSAGE,
          "unknown",
        );
        expectDenied(run("peer", make(), undefined), PEER_STALE_INTERACTION_MESSAGE, "no lookup");
        const failing: PeerPendingInteractionLookup = () =>
          Effect.fail({ _tag: "ProjectionRepositoryError" } as never);
        expectDenied(run("peer", make(), failing), PEER_STALE_INTERACTION_MESSAGE, "lookup error");
      });
    });

    // The person at the paired computer may rewrite their thread's history (owner decision,
    // 2026-12-10); another computer's agent relayed over the same bridge may not.
    it.each([
      [
        "thread.message.edit-and-resend",
        {
          type: "thread.message.edit-and-resend",
          commandId: "cmd-edit",
          threadId: "thread-1",
          messageId: "message-1",
          text: "Edited",
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: now,
        },
      ],
      [
        "thread.checkpoint.revert",
        {
          type: "thread.checkpoint.revert",
          commandId: "cmd-revert",
          threadId: "thread-1",
          turnCount: 1,
          scope: "files",
          createdAt: now,
        },
      ],
    ] as const)("peer %s needs the paired computer's own window", (label, input) => {
      const command = Schema.decodeUnknownSync(ClientOrchestrationCommand)(input);
      const human = run("peer", command, undefined, "human");
      expect(Exit.isSuccess(human) && human.value, label).toBe(command);
      expectDenied(run("peer", command), PEER_HUMAN_ONLY_THREAD_ACTION_MESSAGE, label);
      expect(Exit.isSuccess(run("owner", command)), label).toBe(true);
    });

    it("peer resume and cold-cache choice pass unchanged for any actor", () => {
      for (const input of [
        {
          type: "thread.turn.resume",
          commandId: "cmd-resume",
          threadId: "thread-1",
          createdAt: now,
        },
        {
          type: "thread.claude-cache.respond",
          commandId: "cmd-cache",
          threadId: "thread-1",
          messageId: "message-1",
          reviewId: "review-1",
          decision: "continue",
          createdAt: now,
        },
      ]) {
        const command = Schema.decodeUnknownSync(ClientOrchestrationCommand)(input);
        const exit = run("peer", command);
        expect(Exit.isSuccess(exit) && exit.value, input.type).toBe(command);
      }
    });

    it("leaves other allowed peer commands untouched", () => {
      const command = Schema.decodeUnknownSync(ClientOrchestrationCommand)({
        type: "thread.interaction-mode.set",
        commandId: "cmd-mode",
        threadId: "thread-1",
        interactionMode: "plan",
        createdAt: now,
      });
      const exit = run("peer", command);
      expect(Exit.isSuccess(exit) && exit.value).toBe(command);
    });

    // wsRpc dispatchCommand runs the DEV-27 policy, then the DEV-26 strip for peers.
    it("composes with the DEV-26 strip: both guarantees hold for a peer", () => {
      const withPrivileges = {
        ...threadCreate,
        runtimeMode: "full-access",
        providerOptions: { claudeAgent: { permissionMode: "bypassPermissions" } },
      } as ClientOrchestrationCommand;
      const exit = run("peer", withPrivileges);
      expect(Exit.isSuccess(exit)).toBe(true);
      const stripped = stripPeerDispatchCommandPrivileges(
        Exit.isSuccess(exit) ? exit.value : threadCreate,
      );
      expect("providerOptions" in stripped).toBe(false);
      expect(stripped).toMatchObject({ type: "thread.create", runtimeMode: "full-access" });

      const withWorkspace = { ...withPrivileges, workingDirectory: "/tmp/elsewhere" };
      expectDenied(run("peer", withWorkspace), PEER_WORKSPACE_DENIED_MESSAGE, "workspace");
    });
  });
});

describe("peer thread.meta.update limits", () => {
  it("keeps presentation and Orchestra fields and drops paths, links and handoffs", () => {
    const command = Schema.decodeUnknownSync(ClientOrchestrationCommand)({
      type: "thread.meta.update",
      commandId: "cmd-meta",
      threadId: "thread-1",
      title: "Renamed",
      isPinned: true,
      orchestraWorker: { provider: "claudeAgent", model: "claude-opus-5-5" },
      snoozedUntil: null,
      worktreePath: "/tmp/elsewhere",
      workingDirectory: "/tmp/elsewhere",
      branch: "main",
      parentThreadId: "thread-0",
      providerHandoff: true,
    });
    const stripped = stripPeerDispatchCommandPrivileges(command) as Record<string, unknown>;
    expect(stripped).toMatchObject({
      type: "thread.meta.update",
      threadId: "thread-1",
      title: "Renamed",
      isPinned: true,
      orchestraWorker: { provider: "claudeAgent", model: "claude-opus-5-5" },
      snoozedUntil: null,
    });
    for (const field of [
      "worktreePath",
      "workingDirectory",
      "branch",
      "parentThreadId",
      "providerHandoff",
    ]) {
      expect(field in stripped, field).toBe(false);
    }
  });
});

describe("settleTurnDispatch guard (DEV-51)", () => {
  const turnStart = Schema.decodeUnknownSync(ClientOrchestrationCommand)({
    type: "thread.turn.start",
    commandId: "cmd-settle",
    threadId: "thread-1",
    message: { messageId: "msg-settle", role: "user", text: "hello", attachments: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-12-09T00:00:00.000Z",
  });
  const run = (role: WsSessionRole) =>
    Effect.runSync(
      limitPeerSettleCommand(turnStart).pipe(Effect.provideService(CurrentWsSessionRole, role)),
    );

  it("a peer settles the same limited command its dispatch fingerprinted", () => {
    const settled = run("peer");
    expect(settled).toEqual(stripPeerDispatchCommandPrivileges(turnStart));
    expect(settled).toMatchObject({ runtimeMode: "approval-required", dispatchOrigin: "agent" });
  });

  it("a human peer settles the command its human dispatch fingerprinted (no origin)", () => {
    const settled = Effect.runSync(
      limitPeerSettleCommand(turnStart).pipe(
        Effect.provideService(CurrentWsSessionRole, "peer"),
        Effect.provideService(CurrentWsPeerActor, "human"),
      ),
    );
    expect(settled).toEqual(stripPeerDispatchCommandPrivileges(turnStart, "human"));
    expect(settled).toMatchObject({ runtimeMode: "approval-required" });
    expect("dispatchOrigin" in settled).toBe(false);
  });

  it("owner and client settle the command unchanged", () => {
    expect(run("owner")).toBe(turnStart);
    expect(run("client")).toBe(turnStart);
  });

  it("puts exactly the four maintenance methods in the grant-gated class", () => {
    const maintenance = [
      ...Object.values(WS_METHODS),
      ...Object.values(ORCHESTRATION_WS_METHODS),
    ].filter(isPeerMaintenanceMethod);
    expect(maintenance.toSorted()).toEqual(
      [
        WS_METHODS.serverGetMaintenanceInventory,
        WS_METHODS.serverDesktopUpdateStatus,
        WS_METHODS.serverDesktopUpdate,
        WS_METHODS.serverUpdateProvider,
      ].toSorted(),
    );
    for (const method of maintenance) expect(isPeerMethodAllowed(method), method).toBe(false);
  });
});

/** Collects every `type` literal of a (possibly nested) union of command structs. */
function commandTypes(schema: Schema.Top): string[] {
  return [...new Set(literalTypes(schema))].toSorted();
}

function literalTypes(node: unknown): string[] {
  const s = node as { members?: readonly unknown[]; fields?: { type: { literal: string } } };
  return s.members ? s.members.flatMap(literalTypes) : [s.fields!.type.literal];
}

const activity = (kind: string, payload: unknown) => ({ kind, payload });

describe("Mates policy (BOTN-D08)", () => {
  const MANAGEMENT = [
    WS_METHODS.matesEnsureMain,
    WS_METHODS.matesCreate,
    WS_METHODS.matesUpdate,
    WS_METHODS.matesRemove,
    WS_METHODS.matesUpdateSettings,
    WS_METHODS.matesSuggest,
    WS_METHODS.matesMerge,
    WS_METHODS.matesUpdateBranch,
    WS_METHODS.matesApplyLocal,
    WS_METHODS.matesAddRule,
    WS_METHODS.matesRemoveRule,
  ];

  it("classifies every mates.* method as allow or human, never left unreviewed", () => {
    const mates = Object.entries(WS_METHODS).filter(([, method]) => method.startsWith("mates."));
    expect(mates.length).toBeGreaterThan(0);
    for (const [key, method] of mates) {
      const access = PEER_WS_METHOD_ACCESS[key as keyof typeof WS_METHODS];
      expect(["allow", "human"], method).toContain(access);
    }
  });

  it("limits human access to composer predictions and protected requests", () => {
    const humanOnly = [
      ...Object.values(WS_METHODS),
      ...Object.values(ORCHESTRATION_WS_METHODS),
    ].filter(isPeerHumanOnlyMethod);
    const allowed = [
      WS_METHODS.serverGenerateComposerPrediction,
      WS_METHODS.secretRequestFulfill,
      WS_METHODS.secretRequestCancel,
      WS_METHODS.subscribeSecretRequestEvents,
    ];
    expect(humanOnly.toSorted()).toEqual([...MANAGEMENT, ...allowed].toSorted());
    expect(humanOnly.filter((method) => isPeerMethodAllowed(method, "human")).toSorted()).toEqual(
      allowed.toSorted(),
    );
    expect(isPeerMethodAllowed(WS_METHODS.secretRequestAnswer, "human")).toBe(false);
    for (const method of humanOnly) {
      expect(isPeerMethodAllowed(method), method).toBe(false);
      expect(isPeerMaintenanceMethod(method), method).toBe(false);
    }
  });

  it("classifies every card kind and lets a peer answer only delegation cards", () => {
    expect(Object.keys(PEER_MATE_CARD_KIND_ACCESS).toSorted()).toEqual(
      [...MateCardKind.literals].toSorted(),
    );
    expect(
      Object.entries(PEER_MATE_CARD_KIND_ACCESS)
        .filter(([, access]) => access === "allow")
        .map(([kind]) => kind),
    ).toEqual(["delegation-start"]);
  });

  describe("cardAction guard", () => {
    const input = { threadId: ThreadId.makeUnsafe("thread-mate"), cardId: "card-1" };
    const lookupOf =
      (kind: MateCardKind | null): PeerMateCardKindLookup =>
      () =>
        Effect.succeed(kind ? Option.some(kind) : Option.none());
    const run = (role: WsSessionRole, lookup: PeerMateCardKindLookup | undefined) =>
      Effect.runSyncExit(
        requirePeerMateCardActionAllowed(input, lookup).pipe(
          Effect.provideService(CurrentWsSessionRole, role),
        ),
      );
    const expectDenied = (exit: Exit.Exit<void, unknown>, label: string) => {
      expect(Exit.isFailure(exit), label).toBe(true);
      expect(JSON.stringify(exit), label).toContain(PEER_MATE_CARD_DENIED_MESSAGE);
    };

    it("lets a peer start or turn down a delegation", () => {
      expect(Exit.isSuccess(run("peer", lookupOf("delegation-start")))).toBe(true);
    });

    it.each(["mate-suggestions", "mate-proposal", "git-init"] as const)(
      "refuses a peer answering a %s card",
      (kind) => {
        expectDenied(run("peer", lookupOf(kind)), kind);
      },
    );

    it("fails closed on an unknown card, a missing lookup or a failed read", () => {
      expectDenied(run("peer", lookupOf(null)), "unknown card");
      expectDenied(run("peer", undefined), "no lookup");
      expectDenied(
        run("peer", () => Effect.fail(new Error("read failed"))),
        "failed read",
      );
    });

    it("does not narrow owner or client sessions, nor read the card for them", () => {
      const lookup: PeerMateCardKindLookup = () => Effect.die("must not be called");
      expect(Exit.isSuccess(run("owner", lookup))).toBe(true);
      expect(Exit.isSuccess(run("client", lookup))).toBe(true);
    });
  });

  describe("card kind lookup", () => {
    const threadId = ThreadId.makeUnsafe("thread-mate");
    const lookupWith = (activities: ReadonlyArray<{ kind: string; payload: unknown }>) =>
      makePeerMateCardKindLookup(() => Effect.succeed(Option.some({ activities } as never)));
    const read = (lookup: PeerMateCardKindLookup, cardId: string) =>
      Effect.runSync(lookup(threadId, cardId));

    it("reads the kind of the matching mates.card activity", () => {
      const lookup = lookupWith([
        activity("mates.card", { id: "card-a", kind: "git-init" }),
        activity("mates.card", { id: "card-b", kind: "delegation-start" }),
      ]);
      expect(read(lookup, "card-b")).toEqual(Option.some("delegation-start"));
      expect(read(lookup, "card-a")).toEqual(Option.some("git-init"));
    });

    it("ignores other activity kinds, unknown kinds and missing cards or threads", () => {
      const lookup = lookupWith([
        activity("tool.completed", { id: "card-a", kind: "delegation-start" }),
        activity("mates.card", { id: "card-b", kind: "something-else" }),
        activity("mates.card", null),
      ]);
      expect(read(lookup, "card-a")).toEqual(Option.none());
      expect(read(lookup, "card-b")).toEqual(Option.none());
      expect(read(lookup, "card-c")).toEqual(Option.none());
      const noThread = makePeerMateCardKindLookup(() => Effect.succeed(Option.none()));
      expect(read(noThread, "card-a")).toEqual(Option.none());
    });
  });
});
