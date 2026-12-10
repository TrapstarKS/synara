import { EnvironmentId, type PeerSummary } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const executionContext = vi.hoisted(() => ({ environmentId: undefined as string | undefined }));

vi.mock("../hosts/executionContext", () => ({
  readExecutionContext: () =>
    executionContext.environmentId
      ? { execution: { environmentId: executionContext.environmentId } }
      : undefined,
}));

import {
  applyPeersList,
  findPeerEnvironment,
  isLocalEnvironment,
  registerLocalEnvironment,
  registerLocalEnvironmentFromExecutionContext,
  resetEnvironmentRegistry,
  selectComputerRefs,
  useEnvironmentRegistry,
} from "./environmentRegistry";

const LOCAL = EnvironmentId.makeUnsafe("env-local");
const PEER_A = EnvironmentId.makeUnsafe("env-peer-a");
const PEER_B = EnvironmentId.makeUnsafe("env-peer-b");

function peer(id: string, environmentId: EnvironmentId | null, extra?: Partial<PeerSummary>) {
  return {
    id,
    name: `Computer ${id}`,
    os: "darwin",
    route: "tailnet",
    environmentId,
    state: "online",
    lastSeenAt: null,
    ...extra,
  } satisfies PeerSummary;
}

const state = () => useEnvironmentRegistry.getState();

beforeEach(() => {
  executionContext.environmentId = undefined;
  resetEnvironmentRegistry();
});

afterEach(() => {
  resetEnvironmentRegistry();
});

describe("environmentRegistry", () => {
  it("lists the local environment first, then the peers", () => {
    registerLocalEnvironment(LOCAL);
    applyPeersList({ peers: [peer("a", PEER_A), peer("b", PEER_B, { route: "hub" })] });

    expect(selectComputerRefs(state())).toEqual([
      { environmentId: LOCAL },
      { environmentId: PEER_A },
      { environmentId: PEER_B },
    ]);
    expect(findPeerEnvironment(state(), PEER_B)).toMatchObject({
      peerId: "b",
      name: "Computer b",
      route: "hub",
      state: "online",
    });
    expect(isLocalEnvironment(state(), LOCAL)).toBe(true);
    expect(isLocalEnvironment(state(), PEER_A)).toBe(false);
  });

  it("skips peers without an environment, duplicates and the local id", () => {
    registerLocalEnvironment(LOCAL);
    applyPeersList({
      peers: [peer("x", null), peer("self", LOCAL), peer("a", PEER_A), peer("a2", PEER_A)],
    });

    expect(state().peers.map((entry) => entry.peerId)).toEqual(["a"]);
  });

  it("lists online peers without an environment as unbound, until they report one", () => {
    applyPeersList({
      peers: [
        peer("new", null),
        peer("asleep", null, { state: "offline" }),
        peer("new", null),
        peer("a", PEER_A),
      ],
    });
    expect(state().unboundPeerIds).toEqual(["new"]);
    expect(state().peers.map((entry) => entry.peerId)).toEqual(["a"]);

    applyPeersList({ peers: [peer("new", PEER_B), peer("a", PEER_A)] });
    expect(state().unboundPeerIds).toEqual([]);
    expect(state().peers.map((entry) => entry.peerId)).toEqual(["new", "a"]);
  });

  it("keeps the bridge readiness the companion reported, and never contacts a peer without one", () => {
    applyPeersList({
      peers: [
        peer("old", null, { bridgeReady: false }),
        peer("a", PEER_A, { bridgeReady: false }),
        peer("b", PEER_B),
      ],
    });

    expect(state().unboundPeerIds).toEqual([]);
    expect(findPeerEnvironment(state(), PEER_A)?.bridgeReady).toBe(false);
    expect(findPeerEnvironment(state(), PEER_B)).not.toHaveProperty("bridgeReady");
  });

  it("replaces peers on every list and keeps the unavailable reason", () => {
    applyPeersList({ peers: [peer("a", PEER_A)] });
    applyPeersList({ peers: [], unavailableReason: "companion-unavailable" });

    expect(state().peers).toEqual([]);
    expect(state().unavailableReason).toBe("companion-unavailable");

    applyPeersList({ peers: [peer("b", PEER_B)] });
    expect(state().unavailableReason).toBeNull();
    expect(selectComputerRefs(state())).toEqual([{ environmentId: PEER_B }]);
  });

  it("keeps the local environment immutable until reset", () => {
    registerLocalEnvironment(LOCAL);
    registerLocalEnvironment(LOCAL);
    expect(() => registerLocalEnvironment(PEER_A)).toThrow(/cannot change/);

    applyPeersList({ peers: [peer("a", PEER_A)] });
    expect(state().local).toEqual({ environmentId: LOCAL });
    expect(Object.isFrozen(state().local)).toBe(true);
  });

  it("drops a peer that turns out to be the local environment", () => {
    applyPeersList({ peers: [peer("a", PEER_A), peer("self", LOCAL)] });
    registerLocalEnvironment(LOCAL);

    expect(selectComputerRefs(state())).toEqual([
      { environmentId: LOCAL },
      { environmentId: PEER_A },
    ]);
  });

  it("reads the local environment from the execution context", () => {
    expect(registerLocalEnvironmentFromExecutionContext()).toBeNull();

    executionContext.environmentId = LOCAL;
    expect(registerLocalEnvironmentFromExecutionContext()).toEqual({ environmentId: LOCAL });
  });

  it("reset clears local, peers, unbound peers and the unavailable reason", () => {
    registerLocalEnvironment(LOCAL);
    applyPeersList({
      peers: [peer("a", PEER_A), peer("new", null)],
      unavailableReason: "companion-unavailable",
    });

    resetEnvironmentRegistry();

    expect(state()).toEqual({
      local: null,
      peers: [],
      unboundPeerIds: [],
      unavailableReason: null,
    });
    expect(selectComputerRefs(state())).toEqual([]);
    registerLocalEnvironment(PEER_B);
    expect(state().local).toEqual({ environmentId: PEER_B });
  });
});
