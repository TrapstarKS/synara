import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../wsTransport", () => ({
  WsTransport: vi.fn(),
  rawSocketUrl: () => "ws://127.0.0.1:3773/ws?token=local",
}));

import { peerEnvironmentSocketUrl } from "./environmentApi";
import {
  PEER_FIRST_CONTACT_MAX_RETRY_MS,
  PEER_FIRST_CONTACT_RETRY_MS,
  PeerFirstContact,
  type PeerProbe,
} from "./peerFirstContact";

interface FakeProbe {
  readonly peerId: string;
  readonly probe: PeerProbe;
  readonly dispose: ReturnType<typeof vi.fn>;
  resolve(): void;
  reject(): void;
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function makeHarness() {
  let nowMs = 1_000;
  const probes: FakeProbe[] = [];
  const onSettled = vi.fn<(peerId: string) => void>();
  const contact = new PeerFirstContact({
    openProbe: (peerId) => {
      const settled = deferred();
      const dispose = vi.fn();
      const fake: FakeProbe = {
        peerId,
        probe: { contact: () => settled.promise, dispose },
        dispose,
        resolve: () => settled.resolve(),
        reject: () => settled.reject(new Error("unreachable")),
      };
      probes.push(fake);
      return fake.probe;
    },
    onSettled,
    now: () => nowMs,
  });
  return {
    contact,
    probes,
    onSettled,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PeerFirstContact", () => {
  it("contacts each unbound peer once while a contact is in flight", () => {
    const { contact, probes } = makeHarness();
    contact.sync(["new-a", "new-b"]);
    contact.sync(["new-a", "new-b"]);

    expect(probes.map((probe) => probe.peerId)).toEqual(["new-a", "new-b"]);
    contact.dispose();
  });

  it("closes the probe and reports a settled contact, then waits before trying again", async () => {
    const { contact, probes, onSettled, advance } = makeHarness();
    contact.sync(["new-a"]);
    probes[0]!.resolve();
    await flush();

    expect(probes[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith("new-a");

    // Still listed as unbound right after (the list has not caught up): no new contact yet.
    contact.sync(["new-a"]);
    expect(probes).toHaveLength(1);
    advance(PEER_FIRST_CONTACT_RETRY_MS);
    contact.sync(["new-a"]);
    expect(probes).toHaveLength(2);
    contact.dispose();
  });

  it("backs off after each failure up to the ceiling", async () => {
    const { contact, probes, onSettled, advance } = makeHarness();
    const failNext = async () => {
      probes.at(-1)!.reject();
      await flush();
    };

    contact.sync(["new-a"]);
    await failNext();
    expect(onSettled).toHaveBeenCalledTimes(1);

    advance(PEER_FIRST_CONTACT_RETRY_MS - 1);
    contact.sync(["new-a"]);
    expect(probes).toHaveLength(1);
    advance(1);
    contact.sync(["new-a"]);
    expect(probes).toHaveLength(2);

    // Second failure: twice the delay.
    await failNext();
    advance(PEER_FIRST_CONTACT_RETRY_MS);
    contact.sync(["new-a"]);
    expect(probes).toHaveLength(2);
    advance(PEER_FIRST_CONTACT_RETRY_MS);
    contact.sync(["new-a"]);
    expect(probes).toHaveLength(3);

    for (let failure = 0; failure < 10; failure++) {
      await failNext();
      advance(PEER_FIRST_CONTACT_MAX_RETRY_MS);
      contact.sync(["new-a"]);
    }
    expect(probes).toHaveLength(13);
    contact.dispose();
  });

  it("forgets a peer once it is bound, closing its open probe, and starts fresh later", async () => {
    const { contact, probes, onSettled } = makeHarness();
    contact.sync(["new-a"]);
    contact.sync([]);

    expect(probes[0]!.dispose).toHaveBeenCalledTimes(1);
    probes[0]!.resolve();
    await flush();
    expect(onSettled).not.toHaveBeenCalled();
    expect(probes[0]!.dispose).toHaveBeenCalledTimes(1);

    contact.sync(["new-a"]);
    expect(probes).toHaveLength(2);
    contact.dispose();
  });

  it("closes every open probe on dispose and ignores later syncs and answers", async () => {
    const { contact, probes, onSettled } = makeHarness();
    contact.sync(["new-a", "new-b"]);
    contact.dispose();

    expect(probes.every((probe) => probe.dispose.mock.calls.length === 1)).toBe(true);
    probes[0]!.reject();
    probes[1]!.resolve();
    await flush();
    contact.sync(["new-c"]);

    expect(onSettled).not.toHaveBeenCalled();
    expect(probes).toHaveLength(2);
  });
});

describe("peerEnvironmentSocketUrl", () => {
  it("addresses an unbound peer by its companion id on the local relay, keeping the query", () => {
    expect(peerEnvironmentSocketUrl("peer id/1")).toBe(
      "ws://127.0.0.1:3773/peers/peer%20id%2F1/ws?token=local",
    );
  });
});
