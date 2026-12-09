import { EnvironmentId, type PeersListResult, type PeerSummary } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../wsTransport", () => ({
  WsTransport: vi.fn(),
  rawSocketUrl: () => "ws://127.0.0.1:58091/ws?client=test",
}));

import { resetEnvironmentRegistry, useEnvironmentRegistry } from "./environmentRegistry";
import { selectOnlinePeerEnvironmentIds, startPeersListSync } from "./PeerEnvironmentSubscriptions";

const PEER_A = EnvironmentId.makeUnsafe("env-peer-a");
const PEER_B = EnvironmentId.makeUnsafe("env-peer-b");

function peer(id: string, environmentId: EnvironmentId, state: PeerSummary["state"]) {
  return {
    id,
    name: `Computer ${id}`,
    os: "darwin",
    route: "tailnet",
    environmentId,
    state,
    lastSeenAt: null,
  } as PeerSummary;
}

const listOf = (...peers: PeerSummary[]): PeersListResult => ({ peers });
const onlineIds = () => selectOnlinePeerEnvironmentIds(useEnvironmentRegistry.getState());

describe("startPeersListSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetEnvironmentRegistry();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetEnvironmentRegistry();
    vi.restoreAllMocks();
  });

  it("loads the registry at boot and follows later list changes", async () => {
    const listPeers = vi
      .fn<() => Promise<PeersListResult>>()
      .mockResolvedValueOnce(listOf(peer("a", PEER_A, "online")))
      .mockResolvedValueOnce(listOf(peer("a", PEER_A, "offline"), peer("b", PEER_B, "online")));
    const stop = startPeersListSync(listPeers, 1_000);

    await vi.advanceTimersByTimeAsync(0);
    expect(onlineIds()).toEqual([PEER_A]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(onlineIds()).toEqual([PEER_B]);
    stop();
  });

  it("keeps the last list on failure, never overlaps, and stops applying after stop", async () => {
    let resolveSlow: (result: PeersListResult) => void = () => undefined;
    const listPeers = vi
      .fn<() => Promise<PeersListResult>>()
      .mockResolvedValueOnce(listOf(peer("a", PEER_A, "online")))
      .mockRejectedValueOnce(new Error("companion unavailable"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlow = resolve;
          }),
      );
    const stop = startPeersListSync(listPeers, 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onlineIds()).toEqual([PEER_A]);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(listPeers).toHaveBeenCalledTimes(3);

    stop();
    resolveSlow(listOf(peer("b", PEER_B, "online")));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onlineIds()).toEqual([PEER_A]);
    expect(listPeers).toHaveBeenCalledTimes(3);
  });
});
