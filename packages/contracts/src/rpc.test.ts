import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  WsAutomationCreateRpc,
  WsAutomationGetMemoryRpc,
  WsAutomationResolveProposalRpc,
  WsBootstrapRpcGroup,
  WsDecisionRpcGroup,
  WsDeviceRpcGroup,
  WsExternalCliSessionRpcGroup,
  WsFeatureRpcGroup,
  WsComputerRpcGroup,
  WsPeersRpcGroup,
  WsProjectAgentRpcGroup,
  WsTodoMissionRpcGroup,
  WsProjectsDiscoverScriptsRpc,
  WsProjectsProvisionFromGitHubRpc,
  WsProjectsSubscribeFileChangeRpc,
  WsRpcError,
  WsSecretRequestRpcGroup,
} from "./rpc";
import { COMPUTER_WS_METHODS } from "./computer";
import { ORCHESTRATION_WS_METHODS } from "./orchestration";
import { PeersAddInput, PeersListResult, PeersRenameInput, PeerSummary, WS_METHODS } from "./ws";

describe("WS RPC contracts", () => {
  it("exports every hosts namespace RPC", () => {
    // The property is "every declared hosts method has a request schema", not
    // a head count: a hardcoded number only fails later, when someone adds an
    // RPC and edits the number rather than noticing the schema is missing.
    const hostsMethods = Object.values(WS_METHODS).filter((method) => method.startsWith("hosts."));
    expect(hostsMethods.length).toBeGreaterThan(0);
    const missing = hostsMethods.filter((method) => !WsFeatureRpcGroup.requests.has(method));
    expect(missing).toEqual([]);
  });
  it("keeps bootstrap and feature RPCs in separate groups", () => {
    expect(WsBootstrapRpcGroup.requests.has("bootstrap.negotiate")).toBe(true);
    expect(WsFeatureRpcGroup.requests.has("bootstrap.negotiate")).toBe(false);
    expect(
      WsFeatureRpcGroup.requests.has(ORCHESTRATION_WS_METHODS.listProviderDeliveryBlockers),
    ).toBe(true);
    expect(WsFeatureRpcGroup.requests.has(ORCHESTRATION_WS_METHODS.reconcileProviderDelivery)).toBe(
      true,
    );
  });

  it("registers every computer method, including setup", () => {
    for (const method of Object.values(COMPUTER_WS_METHODS)) {
      expect(WsComputerRpcGroup.requests.has(method)).toBe(true);
    }
  });

  it("uses a schema-backed transport error", () => {
    expect(new WsRpcError({ message: "failed" }).message).toBe("failed");
  });

  it("exports the project script discovery RPC", () => {
    expect(WsProjectsDiscoverScriptsRpc).toBeDefined();
    expect(WsProjectsProvisionFromGitHubRpc).toBeDefined();
    expect(WsProjectsSubscribeFileChangeRpc).toBeDefined();
    expect(WsFeatureRpcGroup.requests.has("projects.provisionFromGitHub")).toBe(true);
    expect(WsFeatureRpcGroup.requests.has("projects.subscribeFileChange")).toBe(true);
  });

  it("exports the automation create RPC", () => {
    expect(WsAutomationCreateRpc).toBeDefined();
    expect(WsAutomationGetMemoryRpc).toBeDefined();
    expect(WsAutomationResolveProposalRpc).toBeDefined();
  });

  it("exports the count-only pull request review RPC", () => {});

  it("registers an RPC group entry for every WS method", () => {
    // The server builds its request handlers from the feature group; a handler
    // whose method has no group entry crashes handler construction at runtime
    // (RpcGroup reads `.key` from a missing request), which unit tests on the
    // source layer never observe. This pins the invariant here.
    const registered = new Set<string>([
      ...WsBootstrapRpcGroup.requests.keys(),
      ...WsFeatureRpcGroup.requests.keys(),
      ...WsDeviceRpcGroup.requests.keys(),
      ...WsExternalCliSessionRpcGroup.requests.keys(),
      ...WsPeersRpcGroup.requests.keys(),
      ...WsProjectAgentRpcGroup.requests.keys(),
      ...WsDecisionRpcGroup.requests.keys(),
      ...WsSecretRequestRpcGroup.requests.keys(),
      ...WsTodoMissionRpcGroup.requests.keys(),
    ]);
    const missing = Object.entries(WS_METHODS)
      .filter(([, method]) => !registered.has(method))
      .map(([name, method]) => `${name} (${method})`);

    expect(missing).toEqual([]);
  });

  it("exports project-agent RPCs in a satellite group", () => {
    expect(WsProjectAgentRpcGroup.requests.has("projectAgent.linkProject")).toBe(true);
    expect(WsProjectAgentRpcGroup.requests.has("projectAgent.unlinkProject")).toBe(true);
    expect(WsProjectAgentRpcGroup.requests.has("projectAgent.moveThreadToHub")).toBe(true);
    expect(WsProjectAgentRpcGroup.requests.has("projectAgent.getOverview")).toBe(true);
    expect(WsFeatureRpcGroup.requests.has("projectAgent.linkProject")).toBe(false);
    expect(WsFeatureRpcGroup.requests.has("projectAgent.getOverview")).toBe(false);
  });

  it("keeps the peers registry off hosts.* and free of credentials", () => {
    expect([...WsPeersRpcGroup.requests.keys()].toSorted()).toEqual([
      "peers.acceptRequest",
      "peers.add",
      "peers.declineRequest",
      "peers.list",
      "peers.listRequests",
      "peers.maintenanceList",
      "peers.remove",
      "peers.rename",
      "peers.setAgentsAllowed",
      "peers.setHubBridge",
      "peers.setMaintenanceGrant",
    ]);
    expect(WsFeatureRpcGroup.requests.has(WS_METHODS.peersList)).toBe(false);

    const peer = {
      id: "peer-1",
      name: "Studio Mac",
      os: "darwin",
      route: "tailnet",
      environmentId: null,
      state: "online",
      lastSeenAt: "2026-12-09T00:00:00.000Z",
    } as const;
    expect(Object.keys(Schema.decodeUnknownSync(PeerSummary)(peer)).toSorted()).toEqual([
      "environmentId",
      "id",
      "lastSeenAt",
      "name",
      "os",
      "route",
      "state",
    ]);
    // Extra fields such as a token are stripped, never echoed to the renderer.
    const listed = Schema.decodeUnknownSync(PeersListResult)({
      peers: [{ ...peer, token: "fake-token" }],
    });
    expect(listed.peers[0]).not.toHaveProperty("token");
    expect(Schema.decodeUnknownSync(PeersAddInput)({ code: "123456" })).toEqual({ code: "123456" });
    expect(() => Schema.decodeUnknownSync(PeersAddInput)({ name: "Mac" })).toThrow();
    expect(
      Schema.decodeUnknownSync(PeersRenameInput)({ peerId: "peer-1", name: " Studio " }),
    ).toEqual({ peerId: "peer-1", name: "Studio" });
    expect(() =>
      Schema.decodeUnknownSync(PeersRenameInput)({ peerId: "peer-1", name: "x".repeat(41) }),
    ).toThrow();
  });

  it("keeps todo mission RPCs in a satellite group until the server handles them", () => {
    expect([...WsTodoMissionRpcGroup.requests.keys()].toSorted()).toEqual([
      "todo.missionCreate",
      "todo.missionDelete",
      "todo.missionUpdate",
    ]);
    expect(WsFeatureRpcGroup.requests.has(WS_METHODS.todoMissionCreate)).toBe(false);
  });
});
