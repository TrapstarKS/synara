import type { ClaudeCacheObservation } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCacheKeepWarm } from "./claudeCacheKeepWarm";

const minute = 60_000;
const start = Date.parse("2026-11-24T12:00:00Z");
const iso = (offset: number) => new Date(start + offset * minute).toISOString();

function stats(read: number, write: number, output: number) {
  return {
    subscription_type: "max",
    rate_limits: { five_hour: { utilization: 10 } },
    session: {
      model_usage: {
        sonnet: {
          cacheReadInputTokens: read,
          cacheCreationInputTokens: write,
          inputTokens: 100,
          outputTokens: output,
        },
      },
    },
  };
}

function fixture() {
  let observation: ClaudeCacheObservation = {
    observedAt: iso(0),
    cacheReferenceAt: iso(0),
    lastResponseAt: iso(0),
    ttlSeconds: 3600,
    state: "likely-warm",
    source: "request-usage",
    lastRequest: { messageId: "first", cacheCreationInputTokens: 20_000 },
  };
  const usage = vi
    .fn()
    .mockResolvedValueOnce(stats(0, 20000, 5))
    .mockResolvedValueOnce(stats(19500, 20500, 9));
  const side = vi.fn().mockResolvedValue({ response: "OK", synthetic: false });
  const busy = vi.fn(() => false);
  const onRefresh = vi.fn(async (at: string) => {
    observation = { ...observation, lastWarmRefreshAt: at, observedAt: at };
  });
  const keeper = new ClaudeCacheKeepWarm(
    { askSideQuestion: side, usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage },
    () => observation,
    busy,
    onRefresh,
  );
  return {
    keeper,
    usage,
    side,
    onRefresh,
    busy,
    replace: (values: Partial<ClaudeCacheObservation>) => {
      observation = { ...observation, ...values };
    },
  };
}

describe("Claude cache keep-warm", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("stays off until enabled and only refreshes when needed to cover the deadline", async () => {
    const f = fixture();
    expect(f.keeper.status().until).toBeNull();
    expect(f.keeper.configure(1).until).toBe(iso(60));
    await vi.advanceTimersByTimeAsync(60 * minute);
    expect(f.side).not.toHaveBeenCalled();
    expect(f.keeper.status().until).toBeNull();
  });
  it("verifies the read, extends from request start, and stops at the chosen time", async () => {
    const f = fixture();
    f.keeper.configure(2);
    await vi.advanceTimersByTimeAsync(55 * minute);
    expect(f.keeper.status()).toEqual({ until: iso(120), lastRefreshAt: iso(55), reason: null });
    // A foreground turn refreshes normally, covering the rest of the lease.
    f.replace({
      cacheReferenceAt: iso(70),
      observedAt: iso(70),
      lastResponseAt: iso(70),
      lastWarmRefreshAt: undefined,
    });
    await vi.advanceTimersByTimeAsync(65 * minute);
    expect(f.keeper.status().until).toBeNull();
    expect(f.side).toHaveBeenCalledTimes(1);
  });
  it("lets foreground requests take priority and stops after sleep past expiry", async () => {
    const f = fixture();
    f.keeper.configure(4);
    f.busy.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(55 * minute);
    expect(f.usage).not.toHaveBeenCalled();
    vi.setSystemTime(start + 90 * minute);
    f.busy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(minute);
    expect(f.keeper.status().reason).toBe("expired");
    expect(f.side).not.toHaveBeenCalled();
  });
  it.each(["cold", "synthetic", "plan", "limit", "failed"] as const)(
    "does not repeat a %s refresh",
    async (kind) => {
      const f = fixture();
      if (kind === "cold")
        f.usage
          .mockReset()
          .mockResolvedValueOnce(stats(0, 20000, 5))
          .mockResolvedValueOnce(stats(0, 40000, 9));
      if (kind === "plan")
        f.usage.mockReset().mockResolvedValue({ ...stats(0, 0, 0), subscription_type: null });
      if (kind === "limit")
        f.usage.mockReset().mockResolvedValue({
          ...stats(0, 0, 0),
          rate_limits: { five_hour: { utilization: 100 } },
        });
      if (kind === "synthetic") f.side.mockResolvedValue({ response: "OK", synthetic: true });
      if (kind === "failed") f.side.mockRejectedValue(new Error("closed"));
      f.keeper.configure(4);
      await vi.advanceTimersByTimeAsync(125 * minute);
      expect(f.keeper.status().until).toBeNull();
      expect(f.onRefresh).not.toHaveBeenCalled();
      expect(f.side).toHaveBeenCalledTimes(kind === "plan" || kind === "limit" ? 0 : 1);
    },
  );
  it("cancels a queued check before it can send a side question", async () => {
    const f = fixture();
    let resolve!: (result: ReturnType<typeof stats>) => void;
    f.usage.mockReset().mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    f.keeper.configure(3);
    await vi.advanceTimersByTimeAsync(55 * minute);
    f.keeper.configure(0);
    resolve(stats(0, 20000, 5));
    await vi.advanceTimersByTimeAsync(minute);
    expect(f.side).not.toHaveBeenCalled();
    expect(f.keeper.status().reason).toBeNull();
  });
  it("discards an in-flight renewal superseded by a real turn", async () => {
    const f = fixture();
    let finish!: (answer: { response: string }) => void;
    f.side.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    f.keeper.configure(3);
    await vi.advanceTimersByTimeAsync(55 * minute);
    const signal = f.side.mock.calls[0]![1].signal as AbortSignal;
    f.keeper.foreground();
    f.replace({ observedAt: iso(55), cacheReferenceAt: iso(55), lastResponseAt: iso(55) });
    finish({ response: "OK" });
    await vi.advanceTimersByTimeAsync(minute);
    expect(signal.aborted).toBe(true);
    expect(f.onRefresh).not.toHaveBeenCalled();
    expect(f.keeper.status().until).toBe(iso(180));
    f.keeper.configure(0);
  });

  it("releases the lease if the native usage control stalls", async () => {
    const f = fixture();
    f.usage.mockReset().mockReturnValue(new Promise(() => {}));
    f.keeper.configure(3);
    await vi.advanceTimersByTimeAsync(57 * minute);
    expect(f.keeper.status().reason).toBe("refresh-failed");
    expect(f.side).not.toHaveBeenCalled();
  });
  it("rejects unknown and five-minute lifetimes without sending anything", async () => {
    const f = fixture();
    f.replace({ ttlSeconds: 300 });
    expect(f.keeper.configure(6).reason).toBe("needs-warm-cache");
    await vi.advanceTimersByTimeAsync(3 * 60 * minute);
    expect(f.usage).not.toHaveBeenCalled();
  });
});
