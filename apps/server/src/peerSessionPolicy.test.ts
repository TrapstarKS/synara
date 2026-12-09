import {
  COMPUTER_WS_METHODS,
  COORDINATION_WS_METHODS,
  ClientOrchestrationCommand,
  DEVICE_WS_METHODS,
  ORCHESTRATION_WS_METHODS,
  OrchestrationCommand,
  WS_METHODS,
} from "@synara/contracts";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  isPeerCommandTypeAllowed,
  isPeerMethodAllowed,
  PEER_COMMAND_TYPE_ACCESS,
  PEER_ORCHESTRATION_METHOD_ACCESS,
  PEER_WS_METHOD_ACCESS,
} from "./peerSessionPolicy";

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
});

/** Collects every `type` literal of a (possibly nested) union of command structs. */
function commandTypes(schema: Schema.Top): string[] {
  return [...new Set(literalTypes(schema))].toSorted();
}

function literalTypes(node: unknown): string[] {
  const s = node as { members?: readonly unknown[]; fields?: { type: { literal: string } } };
  return s.members ? s.members.flatMap(literalTypes) : [s.fields!.type.literal];
}
