import { CommandId, MessageId, ThreadId, type ClientOrchestrationCommand } from "@synara/contracts";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";

import { stripPeerDispatchCommandPrivileges } from "./orchestration/dispatchCommandNormalization";
import { keepPeerTurnRuntimeMode, makePeerThreadRuntimeModeLookup } from "./peerTurnRuntimeMode";
import { CurrentWsSessionRole, type WsSessionRole } from "./wsConnectionSessions";

const threadId = ThreadId.makeUnsafe("thread-1");
const turnStart = {
  type: "thread.turn.start",
  commandId: CommandId.makeUnsafe("cmd-1"),
  threadId,
  message: { messageId: MessageId.makeUnsafe("msg-1"), role: "user", text: "hi", attachments: [] },
  dispatchMode: "steer",
  runtimeMode: "full-access",
  interactionMode: "default",
  createdAt: "2026-12-10T00:00:00.000Z",
} satisfies ClientOrchestrationCommand;

const run = (
  role: WsSessionRole,
  command: ClientOrchestrationCommand,
  mode: Option.Option<"approval-required" | "auto" | "full-access">,
) =>
  Effect.runPromise(
    keepPeerTurnRuntimeMode(
      role === "peer" ? stripPeerDispatchCommandPrivileges(command) : command,
      makePeerThreadRuntimeModeLookup(() =>
        Effect.succeed(Option.map(mode, (runtimeMode) => ({ runtimeMode }))),
      ),
    ).pipe(Effect.provideService(CurrentWsSessionRole, role)),
  );

describe("keepPeerTurnRuntimeMode", () => {
  it.each(["full-access", "auto", "approval-required"] as const)(
    "keeps a %s thread's mode on a peer turn instead of forcing approval-required",
    async (mode) => {
      const result = await run("peer", turnStart, Option.some(mode));
      expect(result).toMatchObject({ type: "thread.turn.start", runtimeMode: mode });
      // The server-only origin the strip sets survives.
      expect((result as unknown as { dispatchOrigin?: string }).dispatchOrigin).toBe("agent");
    },
  );

  it("fails closed to approval-required when the thread cannot be read", async () => {
    expect(await run("peer", turnStart, Option.none())).toMatchObject({
      runtimeMode: "approval-required",
    });
    const failing = await Effect.runPromise(
      keepPeerTurnRuntimeMode(stripPeerDispatchCommandPrivileges(turnStart), () =>
        Effect.fail(new Error("read failed")),
      ).pipe(Effect.provideService(CurrentWsSessionRole, "peer")),
    );
    expect(failing).toMatchObject({ runtimeMode: "approval-required" });
  });

  it("leaves owner turns and other peer commands alone", async () => {
    expect(await run("owner", turnStart, Option.some("approval-required"))).toBe(turnStart);
    const interrupt = {
      type: "thread.turn.interrupt",
      commandId: CommandId.makeUnsafe("cmd-2"),
      threadId,
      createdAt: "2026-12-10T00:00:00.000Z",
    } satisfies ClientOrchestrationCommand;
    expect(await run("peer", interrupt, Option.some("full-access"))).toEqual(interrupt);
  });

  it("keeps an edit-and-resend on the thread's mode and strips its provider options", async () => {
    const edit = {
      type: "thread.message.edit-and-resend",
      commandId: CommandId.makeUnsafe("cmd-edit"),
      threadId,
      messageId: MessageId.makeUnsafe("msg-1"),
      text: "edited",
      providerOptions: { claudeAgent: { permissionMode: "bypassPermissions" } },
      enableComputerControl: true,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: "2026-12-10T00:00:00.000Z",
    } satisfies ClientOrchestrationCommand;
    const kept = await run("peer", edit, Option.some("auto"));
    expect(kept).toMatchObject({ type: "thread.message.edit-and-resend", runtimeMode: "auto" });
    expect("providerOptions" in kept).toBe(false);
    expect("enableComputerControl" in kept).toBe(false);
    // Fail closed: an unreadable thread leaves the forced approval-required.
    expect(await run("peer", edit, Option.none())).toMatchObject({
      runtimeMode: "approval-required",
    });
    expect(await run("owner", edit, Option.some("auto"))).toBe(edit);
  });

  it("gives a send and its settlement the same limited command", async () => {
    const sent = await run("peer", turnStart, Option.some("full-access"));
    const settled = await run("peer", turnStart, Option.some("full-access"));
    expect(settled).toEqual(sent);
  });
});
