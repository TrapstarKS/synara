import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostedBotsCache, hostedBotsCacheKey, type HostedBotsCacheKey } from "./hostedBotsCache";

const owner = { ownerKind: "session", ownerId: "owner" } as const;
const remote = { ownerKind: "session", ownerId: "remote-device:abc" } as const;

function key(overrides: Partial<HostedBotsCacheKey> = {}): HostedBotsCacheKey {
  return { principal: owner, connectorId: "conn-1", view: "overview", ...overrides };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("HostedBotsCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("dedupes concurrent reads into a single forward", async () => {
    const cache = new HostedBotsCache({ ttlMs: 5_000 });
    const gate = deferred<string>();
    const load = vi.fn(() => gate.promise);

    const first = cache.read(key(), load);
    const second = cache.read(key(), load);
    gate.resolve("data");

    await expect(Promise.all([first, second])).resolves.toEqual(["data", "data"]);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(cache.read(key(), load)).resolves.toBe("data");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("reads again after the TTL expires", async () => {
    const cache = new HostedBotsCache({ ttlMs: 5_000 });
    let calls = 0;
    const load = vi.fn(async () => `v${++calls}`);

    await expect(cache.read(key(), load)).resolves.toBe("v1");
    vi.advanceTimersByTime(4_999);
    await expect(cache.read(key(), load)).resolves.toBe("v1");
    vi.advanceTimersByTime(1);
    await expect(cache.read(key(), load)).resolves.toBe("v2");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keys entries by principal so principals never share a result", async () => {
    const cache = new HostedBotsCache();
    const ownerLoad = vi.fn(async () => "owner-data");
    const remoteLoad = vi.fn(async () => "remote-data");

    await expect(cache.read(key({ principal: owner }), ownerLoad)).resolves.toBe("owner-data");
    await expect(cache.read(key({ principal: remote }), remoteLoad)).resolves.toBe("remote-data");
    expect(ownerLoad).toHaveBeenCalledTimes(1);
    expect(remoteLoad).toHaveBeenCalledTimes(1);
  });

  it("does not let ids containing ':' collide across key fields", () => {
    expect(
      hostedBotsCacheKey(
        key({ principal: { ownerKind: "session", ownerId: "a:b" }, connectorId: "c" }),
      ),
    ).not.toBe(
      hostedBotsCacheKey(
        key({ principal: { ownerKind: "session", ownerId: "a" }, connectorId: "b:c" }),
      ),
    );
  });

  it("separates views and arguments", async () => {
    const cache = new HostedBotsCache();
    const load = vi.fn(async () => "x");
    await cache.read(key({ view: "conversation", args: { conversationId: "c1" } }), load);
    await cache.read(
      key({ view: "conversation", args: { conversationId: "c1", before: "m9" } }),
      load,
    );
    await cache.read(key({ view: "wikiList" }), load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("does not cache errors", async () => {
    const cache = new HostedBotsCache();
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce("ok");

    const first = cache.read(key(), load);
    const concurrent = cache.read(key(), load);
    await expect(first).rejects.toThrow("timeout");
    await expect(concurrent).rejects.toThrow("timeout");
    await expect(cache.read(key(), load)).resolves.toBe("ok");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("invalidates a connector, including a load in flight", async () => {
    const cache = new HostedBotsCache();
    const other = vi.fn(async () => "other");
    await cache.read(key({ connectorId: "conn-2" }), other);

    const gate = deferred<string>();
    const stale = cache.read(key(), () => gate.promise);
    cache.invalidate("conn-1");
    gate.resolve("stale");
    await expect(stale).resolves.toBe("stale");

    const fresh = vi.fn(async () => "fresh");
    await expect(cache.read(key(), fresh)).resolves.toBe("fresh");
    expect(fresh).toHaveBeenCalledTimes(1);

    await cache.read(key({ connectorId: "conn-2" }), other);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("evicts the least recently used entry when full", async () => {
    const cache = new HostedBotsCache({ maxEntries: 2 });
    const load = vi.fn(async () => "x");
    await cache.read(key({ view: "a" }), load);
    await cache.read(key({ view: "b" }), load);
    await cache.read(key({ view: "a" }), load);
    await cache.read(key({ view: "c" }), load);
    expect(cache.size).toBe(2);
    expect(load).toHaveBeenCalledTimes(3);

    await cache.read(key({ view: "a" }), load);
    expect(load).toHaveBeenCalledTimes(3);
    await cache.read(key({ view: "b" }), load);
    expect(load).toHaveBeenCalledTimes(4);
  });
});
