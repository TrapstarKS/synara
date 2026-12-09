import {
  COMPUTER_WS_METHODS,
  COORDINATION_WS_METHODS,
  ClientOrchestrationCommand,
  DEVICE_WS_METHODS,
  ORCHESTRATION_WS_METHODS,
  OrchestrationCommand,
  WS_METHODS,
} from "@synara/contracts";
import { Effect, Exit, Option, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  isPeerCommandTypeAllowed,
  limitPeerSettleCommand,
  isPeerMaintenanceMethod,
  isPeerMethodAllowed,
  PEER_COMMAND_DENIED_MESSAGE,
  PEER_COMMAND_TYPE_ACCESS,
  PEER_ACCEPT_FOR_SESSION_DENIED_MESSAGE,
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
import { CurrentWsSessionRole, type WsSessionRole } from "./wsConnectionSessions";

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
    ].filter(isPeerMethodAllowed);
    expect(allowed.toSorted()).toEqual(
      [
        WS_METHODS.serverGetEnvironment,
        WS_METHODS.serverReadAttachment,
        WS_METHODS.serverGetRuntimeStatus,
        WS_METHODS.providerListModels,
        WS_METHODS.providerGetComposerCapabilities,
        WS_METHODS.gitStatus,
        WS_METHODS.gitReadWorkingTreeDiff,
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
        "thread.interaction-mode.set",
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
    ) =>
      Effect.runSyncExit(
        sanitizePeerDispatchCommand(command, lookup).pipe(
          Effect.provideService(CurrentWsSessionRole, role),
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
      expect(stripped).toMatchObject({ type: "thread.create", runtimeMode: "approval-required" });

      const withWorkspace = { ...withPrivileges, workingDirectory: "/tmp/elsewhere" };
      expectDenied(run("peer", withWorkspace), PEER_WORKSPACE_DENIED_MESSAGE, "workspace");
    });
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
    expect(settled).toMatchObject({ runtimeMode: "approval-required" });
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
