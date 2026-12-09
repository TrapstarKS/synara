import {
  COMPUTER_WS_METHODS,
  COORDINATION_WS_METHODS,
  DEVICE_WS_METHODS,
  ORCHESTRATION_WS_METHODS,
  WS_METHODS,
} from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  isPeerMaintenanceMethod,
  isPeerMethodAllowed,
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
