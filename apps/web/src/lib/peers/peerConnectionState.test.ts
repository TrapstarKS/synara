import { EnvironmentId } from "@synara/contracts";
import { describe, expect, it } from "vitest";
import {
  PEER_OFFLINE_AFTER_MS,
  PeerConnectionTracker,
  derivePeerConnectionState,
  type PeerConnectionClock,
  type PeerConnectionSignals,
  type PeerConnectionState,
} from "./peerConnectionState";

const PEER = EnvironmentId.makeUnsafe("env-peer-a");
const OTHER = EnvironmentId.makeUnsafe("env-peer-b");

/** A clock the test moves by hand. */
function createControlledClock() {
  let now = 1_000;
  const timers = new Map<number, { at: number; callback: () => void }>();
  let nextId = 1;
  const clock: PeerConnectionClock & { advance(ms: number): void; pending(): number } = {
    now: () => now,
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { at: now + delayMs, callback });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .toSorted((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    },
    pending: () => timers.size,
  };
  return clock;
}

function createTracker() {
  const clock = createControlledClock();
  const changes: Array<[EnvironmentId, PeerConnectionState]> = [];
  const tracker = new PeerConnectionTracker({
    clock,
    onChange: (environmentId, state) => changes.push([environmentId, state]),
  });
  const statesOf = (environmentId: EnvironmentId) =>
    changes.filter(([id]) => id === environmentId).map(([, state]) => state);
  return { clock, tracker, changes, statesOf };
}

const signals = (patch: Partial<PeerConnectionSignals>): PeerConnectionSignals => ({
  listed: true,
  link: "online",
  transport: null,
  relayOpened: false,
  refusal: null,
  lastOnlineAtMs: null,
  ...patch,
});

describe("derivePeerConnectionState", () => {
  it.each<[Partial<PeerConnectionSignals>, PeerConnectionState]>([
    [{ link: null }, "connecting"],
    [{ link: "connecting" }, "connecting"],
    [{ link: "online" }, "online"],
    [{ link: "online", transport: "open" }, "online"],
    [{ link: "online", transport: "connecting" }, "online"],
    [{ link: "online", transport: "connecting", relayOpened: true }, "connecting"],
    [{ link: "online", transport: "closed" }, "connecting"],
    [{ link: "online", transport: "closed", lastOnlineAtMs: 0 }, "reconnecting"],
    [{ link: "offline" }, "offline"],
    [{ link: "offline", lastOnlineAtMs: 0 }, "reconnecting"],
    [{ link: "reconnecting", lastOnlineAtMs: 0 }, "reconnecting"],
    [{ link: "unauthorized" }, "unauthorized"],
    [{ link: "expired", transport: "open" }, "expired"],
    [{ transport: "incompatible" }, "incompatible"],
    [{ refusal: "identity-mismatch", transport: "open" }, "identity-mismatch"],
    [{ listed: false, refusal: "expired" }, "removed"],
  ])("%o is %s", (patch, expected) => {
    expect(derivePeerConnectionState(signals(patch), 1)).toBe(expected);
  });

  it("turns reconnecting into offline once the deadline passes", () => {
    const lost = signals({ link: "offline", lastOnlineAtMs: 0 });
    expect(derivePeerConnectionState(lost, PEER_OFFLINE_AFTER_MS - 1)).toBe("reconnecting");
    expect(derivePeerConnectionState(lost, PEER_OFFLINE_AFTER_MS)).toBe("offline");
  });
});

describe("PeerConnectionTracker", () => {
  it("detects a peer going offline and its return with a controlled clock", () => {
    const { clock, tracker, statesOf } = createTracker();
    tracker.syncPeers([{ environmentId: PEER, link: "online" }]);
    tracker.observeTransport(PEER, "connecting");
    tracker.observeTransport(PEER, "open");
    expect(tracker.get(PEER)).toBe("online");

    // Online for a long while, then the relay drops: the deadline counts from the drop.
    clock.advance(10 * PEER_OFFLINE_AFTER_MS);
    tracker.observeTransport(PEER, "closed");
    expect(tracker.get(PEER)).toBe("reconnecting");
    clock.advance(PEER_OFFLINE_AFTER_MS - 1);
    expect(tracker.get(PEER)).toBe("reconnecting");
    clock.advance(1);
    expect(tracker.get(PEER)).toBe("offline");
    expect(clock.pending()).toBe(0);

    tracker.observeTransport(PEER, "open");
    expect(tracker.get(PEER)).toBe("online");
    expect(statesOf(PEER)).toEqual(["online", "reconnecting", "offline", "online"]);
  });

  it("stays reconnecting when the peer returns within the deadline", () => {
    const { clock, tracker, statesOf } = createTracker();
    tracker.syncPeers([{ environmentId: PEER, link: "online" }]);
    tracker.syncPeers([{ environmentId: PEER, link: "offline" }]);
    clock.advance(PEER_OFFLINE_AFTER_MS / 2);
    tracker.syncPeers([{ environmentId: PEER, link: "online" }]);
    clock.advance(PEER_OFFLINE_AFTER_MS);
    expect(statesOf(PEER)).toEqual(["online", "reconnecting", "online"]);
    expect(clock.pending()).toBe(0);
  });

  it("reports a peer that was never reached as connecting, then offline", () => {
    const { tracker } = createTracker();
    tracker.syncPeers([{ environmentId: PEER, link: "connecting" }]);
    expect(tracker.get(PEER)).toBe("connecting");
    tracker.syncPeers([{ environmentId: PEER, link: "offline" }]);
    expect(tracker.get(PEER)).toBe("offline");
  });

  it("marks a delisted peer removed and starts a re-listed one over", () => {
    const { tracker } = createTracker();
    tracker.syncPeers([
      { environmentId: PEER, link: "online" },
      { environmentId: OTHER, link: "online" },
    ]);
    tracker.reportRefusal(PEER, "identity-mismatch");
    expect(tracker.get(PEER)).toBe("identity-mismatch");
    tracker.syncPeers([{ environmentId: OTHER, link: "online" }]);
    expect(tracker.snapshot()).toEqual({ [PEER]: "removed", [OTHER]: "online" });
    tracker.syncPeers([{ environmentId: PEER, link: "online" }]);
    expect(tracker.get(PEER)).toBe("online");
  });

  it("holds refusals and an incompatible relay over an online link", () => {
    const { tracker } = createTracker();
    tracker.syncPeers([{ environmentId: PEER, link: "online" }]);
    tracker.observeTransport(PEER, "incompatible");
    expect(tracker.get(PEER)).toBe("incompatible");
    tracker.observeTransport(PEER, null);
    tracker.syncPeers([{ environmentId: PEER, link: "expired" }]);
    expect(tracker.get(PEER)).toBe("expired");
    tracker.syncPeers([{ environmentId: PEER, link: "unauthorized" }]);
    expect(tracker.get(PEER)).toBe("unauthorized");
  });

  it("ignores transports of unknown peers and leaves no timers after dispose", () => {
    const { clock, tracker, changes } = createTracker();
    tracker.observeTransport(PEER, "open");
    expect(changes).toEqual([]);
    tracker.syncPeers([{ environmentId: PEER, link: "online" }]);
    tracker.observeTransport(PEER, "closed");
    expect(clock.pending()).toBe(1);
    tracker.dispose();
    expect(clock.pending()).toBe(0);
    tracker.syncPeers([{ environmentId: PEER, link: "online" }]);
    expect(tracker.get(PEER)).toBeUndefined();
  });
});
