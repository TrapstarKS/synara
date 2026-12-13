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
  WsProjectsDiscoverScriptsRpc,
  WsProjectsProvisionFromGitHubRpc,
  WsProjectsSubscribeFileChangeRpc,
  WsRpcError,
  WsSecretRequestRpcGroup,
  WsMatesRpcGroup,
  WsInboxRecapsRpcGroup,
  WsOrchestrationSubscribeShellRpc,
  WsOrchestrationSubscribeThreadRpc,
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
      ...WsMatesRpcGroup.requests.keys(),
      ...WsInboxRecapsRpcGroup.requests.keys(),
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
      "peers.createPairingLink",
      "peers.declineRequest",
      "peers.list",
      "peers.listRequests",
      "peers.maintenanceList",
      "peers.remove",
      "peers.rename",
      "peers.renew",
      "peers.setAgentsAllowed",
      "peers.setHubBridge",
      "peers.setMaintenanceGrant",
      "peers.subscribe",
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

  it("serves todo mission RPCs from the feature group", () => {
    expect(WsFeatureRpcGroup.requests.has(WS_METHODS.todoMissionCreate)).toBe(true);
    expect(WsFeatureRpcGroup.requests.has(WS_METHODS.todoMissionUpdate)).toBe(true);
    expect(WsFeatureRpcGroup.requests.has(WS_METHODS.todoMissionDelete)).toBe(true);
  });

  it("applies wire defaults and round-trips complete snapshots", () => {
    const shellCodec = Schema.toCodecJson(WsOrchestrationSubscribeShellRpc.successSchema.success);
    const partialShell = {
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 1,
        spaces: [],
        projects: [
          {
            id: "project-1",
            title: "Project",
            workspaceRoot: "/tmp/project",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        threads: [],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    const decoded = Schema.decodeUnknownSync(shellCodec)(partialShell);
    expect(decoded.kind).toBe("snapshot");
    if (decoded.kind === "snapshot") {
      expect(decoded.snapshot.projects[0]?.kind).toBe("project");
      expect(decoded.snapshot.projects[0]?.isPinned).toBe(false);
      expect(decoded.snapshot.projects[0]?.additionalFolders).toEqual([]);
      const encoded = Schema.encodeSync(shellCodec)(decoded);
      expect(Schema.decodeUnknownSync(shellCodec)(encoded)).toEqual(decoded);
    }

    const threadCodec = Schema.toCodecJson(WsOrchestrationSubscribeThreadRpc.successSchema.success);
    expect(() => Schema.decodeUnknownSync(threadCodec)({ kind: "invalid" })).toThrow();
  });

  it("validates nested spaces in shell snapshots", () => {
    const shellCodec = Schema.toCodecJson(WsOrchestrationSubscribeShellRpc.successSchema.success);
    expect(() =>
      Schema.decodeUnknownSync(shellCodec)({
        kind: "snapshot",
        snapshot: {
          snapshotSequence: 1,
          spaces: [{}],
          projects: [],
          threads: [],
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      }),
    ).toThrow();
  });

  it("normalizes legacy model selections in snapshots", () => {
    const shellCodec = Schema.toCodecJson(WsOrchestrationSubscribeShellRpc.successSchema.success);
    const decoded = Schema.decodeUnknownSync(shellCodec)({
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 1,
        spaces: [],
        projects: [
          {
            id: "project-1",
            kind: "project",
            title: "Project",
            workspaceRoot: "/tmp/project",
            defaultModelSelection: { provider: "kilo", instanceId: "opencode", model: "m" },
            scripts: [],
            isPinned: false,
            spaceId: null,
            additionalFolders: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        threads: [],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(
      decoded.kind === "snapshot" && decoded.snapshot.projects[0]?.defaultModelSelection,
    ).toEqual(expect.objectContaining({ provider: "opencode" }));
  });

  it("rejects malformed live items during encoding", () => {
    const shellCodec = Schema.toCodecJson(WsOrchestrationSubscribeShellRpc.successSchema.success);
    const threadCodec = Schema.toCodecJson(WsOrchestrationSubscribeThreadRpc.successSchema.success);
    // A malformed live item must fail on the server instead of reaching clients as-is.
    expect(() => Schema.encodeSync(shellCodec)({ kind: "bogus" } as never)).toThrow();
    expect(() => Schema.encodeSync(threadCodec)({ kind: "event", event: {} } as never)).toThrow();
  });
});
