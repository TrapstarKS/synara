import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HOSTED_BOTS_STALE_TIME_MS, hostedBotsQueryKeys } from "~/lib/serverReactQuery";
import { HOSTED_BOTS_REFRESH_INTERVAL_MS, startHostedBotsRefresh } from "./useHostedBotsRefresh";

vi.mock("~/nativeApi", () => ({ ensureNativeApi: () => ({}) }));

const INTERVAL = HOSTED_BOTS_REFRESH_INTERVAL_MS;
let visibility: DocumentVisibilityState;
let doc: EventTarget;
let win: EventTarget;
let queryClient: QueryClient;
let invalidate: ReturnType<typeof vi.spyOn>;

function setVisibility(value: DocumentVisibilityState) {
  visibility = value;
  doc.dispatchEvent(new Event("visibilitychange"));
}

/** Lets the window-return microtask chain settle without advancing time. */
async function flushMicrotasks() {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  visibility = "visible";
  doc = new EventTarget();
  Object.defineProperty(doc, "visibilityState", { get: () => visibility });
  win = Object.assign(new EventTarget(), {
    setTimeout: (handler: () => void, ms?: number) => setTimeout(handler, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: (handler: () => void, ms?: number) => setInterval(handler, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  queryClient = new QueryClient();
  invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
});

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("startHostedBotsRefresh", () => {
  it("invalidates only this connector's overview on each visible tick", async () => {
    const stop = startHostedBotsRefresh(queryClient, "c1");
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenLastCalledWith(
      { queryKey: hostedBotsQueryKeys.overview("c1"), exact: true },
      { cancelRefetch: false },
    );
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(invalidate).toHaveBeenCalledTimes(2);
    stop();
  });

  it("does not tick while the page is hidden and refetches once on return", async () => {
    const stop = startHostedBotsRefresh(queryClient, "c1");
    await flushMicrotasks();
    invalidate.mockClear();

    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(INTERVAL * 10);
    expect(invalidate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Resume tick and window-return both fire; the first read freshens the cache.
    invalidate.mockImplementation(async () => {
      queryClient.setQueryData(hostedBotsQueryKeys.overview("c1"), { tasks: [] });
    });
    setVisibility("visible");
    win.dispatchEvent(new Event("focus"));
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(1);
    stop();
  });

  it("skips a refresh while the cached overview is still fresh", async () => {
    queryClient.setQueryData(hostedBotsQueryKeys.overview("c1"), { tasks: [] });
    const stop = startHostedBotsRefresh(queryClient, "c1");
    await flushMicrotasks();
    expect(invalidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HOSTED_BOTS_STALE_TIME_MS);
    win.dispatchEvent(new Event("focus"));
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(1);
    stop();
  });

  it("clears its timers and listeners when stopped", async () => {
    const stop = startHostedBotsRefresh(queryClient, "c1");
    stop();
    expect(vi.getTimerCount()).toBe(0);
    setVisibility("hidden");
    setVisibility("visible");
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(invalidate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
