import {
  CommandId,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  type ClientOrchestrationCommand,
  type OrchestrationSettleTurnDispatchResult,
} from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  composerTurnMayHaveBeenSent,
  dispatchOwnedComposerTurn,
  ownsUnsettledComposerTurn,
  settlePendingComposerTurn,
  type ComposerTurnApi,
} from "./composerTurnSettlement";

// DEV-51: a peer chat's send reuses the local ownership and settlement flow, scoped to the
// peer, so a lost acknowledgement is settled and never sent twice.

const PEER = EnvironmentId.makeUnsafe("env-peer-a");
const OTHER_PEER = EnvironmentId.makeUnsafe("env-peer-b");
const THREAD = ThreadId.makeUnsafe("thread-remote");

function turnStart(id: string) {
  return {
    type: "thread.turn.start",
    commandId: CommandId.makeUnsafe(`cmd-${id}`),
    threadId: THREAD,
    message: {
      messageId: MessageId.makeUnsafe(`msg-${id}`),
      role: "user",
      text: id,
      attachments: [],
    },
    dispatchMode: "queue",
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdAt: "2026-12-09T00:00:00.000Z",
  } as const satisfies ClientOrchestrationCommand;
}

/** The transport's verdict when the send was written but its answer was lost. */
function lostAcknowledgement(code = "WS_REQUEST_RECONNECTED") {
  return Object.assign(new Error("The connection dropped."), {
    _tag: "WsTransportRequestInterruptedError",
    code,
    method: ORCHESTRATION_WS_METHODS.dispatchCommand,
    retryable: false,
    delivery: "unknown",
  });
}

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    key: (index) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
  };
}

function fakeTurnApi() {
  const dispatchCommand =
    vi.fn<(command: ClientOrchestrationCommand) => Promise<{ sequence: number }>>();
  const settleTurnDispatch =
    vi.fn<
      (input: {
        command: ReturnType<typeof turnStart>;
      }) => Promise<OrchestrationSettleTurnDispatchResult>
    >();
  const api = {
    orchestration: { dispatchCommand, settleTurnDispatch },
  } as unknown as ComposerTurnApi;
  return { api, dispatchCommand, settleTurnDispatch };
}

async function sendWithLostAcknowledgement(api: ComposerTurnApi, command = turnStart("first")) {
  const error = await dispatchOwnedComposerTurn(api, command, undefined, PEER).then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(composerTurnMayHaveBeenSent(error)).toBe(true);
  return command;
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  // Without Web Locks the claim is coordinated in this window only, as on plain HTTP.
  vi.stubGlobal("navigator", {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("peer composer turn settlement (DEV-51)", () => {
  it("keeps a send with a lost acknowledgement uncertain, scoped to that computer", async () => {
    const { api, dispatchCommand } = fakeTurnApi();
    dispatchCommand.mockRejectedValueOnce(lostAcknowledgement());
    const command = await sendWithLostAcknowledgement(api);

    const messageId = command.message.messageId;
    expect(ownsUnsettledComposerTurn(THREAD, messageId, PEER)).toBe(true);
    expect(ownsUnsettledComposerTurn(THREAD, messageId)).toBe(false);
    expect(ownsUnsettledComposerTurn(THREAD, messageId, OTHER_PEER)).toBe(false);
  });

  it("stays uncertain and refuses a new send while the peer cannot settle", async () => {
    const { api, dispatchCommand, settleTurnDispatch } = fakeTurnApi();
    dispatchCommand.mockRejectedValueOnce(lostAcknowledgement());
    await sendWithLostAcknowledgement(api);
    settleTurnDispatch.mockRejectedValue(lostAcknowledgement("WS_TURN_SETTLEMENT_UNAVAILABLE"));

    await expect(settlePendingComposerTurn(api, THREAD, undefined, PEER)).resolves.toEqual({
      status: "unknown",
    });
    const blocked = await dispatchOwnedComposerTurn(api, turnStart("second"), undefined, PEER).then(
      () => null,
      (failure: unknown) => failure,
    );
    expect(composerTurnMayHaveBeenSent(blocked)).toBe(true);
    expect(dispatchCommand).toHaveBeenCalledTimes(1);
  });

  it("confirms an accepted send through settlement without sending it again", async () => {
    const { api, dispatchCommand, settleTurnDispatch } = fakeTurnApi();
    dispatchCommand.mockRejectedValueOnce(lostAcknowledgement());
    const command = await sendWithLostAcknowledgement(api);
    settleTurnDispatch.mockResolvedValueOnce({ status: "accepted", sequence: 9 });

    await expect(settlePendingComposerTurn(api, THREAD, undefined, PEER)).resolves.toEqual({
      status: "accepted",
      queuedTurnId: undefined,
      messageId: command.message.messageId,
    });
    expect(settleTurnDispatch).toHaveBeenCalledWith({ command });
    expect(dispatchCommand).toHaveBeenCalledTimes(1);
    await expect(settlePendingComposerTurn(api, THREAD, undefined, PEER)).resolves.toEqual({
      status: "none",
    });
  });

  it("frees the composer for a new send once the peer rejects the original", async () => {
    const { api, dispatchCommand, settleTurnDispatch } = fakeTurnApi();
    dispatchCommand.mockRejectedValueOnce(lostAcknowledgement());
    await sendWithLostAcknowledgement(api);
    settleTurnDispatch.mockResolvedValueOnce({ status: "rejected", message: "Not accepted." });

    await expect(settlePendingComposerTurn(api, THREAD, undefined, PEER)).resolves.toEqual({
      status: "rejected",
    });
    const next = turnStart("second");
    dispatchCommand.mockResolvedValueOnce({ sequence: 10 });
    await dispatchOwnedComposerTurn(api, next, undefined, PEER);
    expect(dispatchCommand).toHaveBeenLastCalledWith(next);
    expect(ownsUnsettledComposerTurn(THREAD, next.message.messageId, PEER)).toBe(false);
  });

  it("clears the record of a plain failure so the person can send again", async () => {
    const { api, dispatchCommand } = fakeTurnApi();
    const command = turnStart("refused");
    dispatchCommand.mockRejectedValueOnce(new Error("This command is not available."));
    await expect(dispatchOwnedComposerTurn(api, command, undefined, PEER)).rejects.toThrow(
      "This command is not available.",
    );
    expect(ownsUnsettledComposerTurn(THREAD, command.message.messageId, PEER)).toBe(false);
  });
});
