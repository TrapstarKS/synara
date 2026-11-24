import { EventId, ThreadId } from "@synara/contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { deriveLatestContextWindowState } from "~/lib/contextWindow";
import { ContextWindowMeter } from "./ContextWindowMeter";

const api = vi.hoisted(() => ({ claudeCacheKeepWarm: vi.fn() }));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ provider: api }),
}));

const threadId = ThreadId.makeUnsafe("thread-claude-cache-keep-warm-ui");

beforeEach(() => {
  api.claudeCacheKeepWarm.mockReset();
  api.claudeCacheKeepWarm.mockImplementation(async (input: { hours?: number }) => {
    if (input.hours === 0) return { until: null, lastRefreshAt: null, reason: null };
    return {
      until: new Date(
        Date.now() + (input.hours === undefined ? 60 : input.hours * 60) * 60_000,
      ).toISOString(),
      lastRefreshAt: new Date(Date.now() - 60_000).toISOString(),
      reason: null,
    };
  });
});

it("reads live cache status, applies the selected duration, and turns it off", async () => {
  const usage = deriveLatestContextWindowState([
    {
      id: EventId.makeUnsafe("claude-cache-keep-warm-ui-usage"),
      kind: "context-window.updated",
      tone: "info",
      summary: "Usage",
      payload: { usedTokens: 50_000, maxTokens: 100_000, usedPercent: 50 },
      turnId: null,
      createdAt: new Date().toISOString(),
    },
  ]).snapshot!;

  await render(
    <ContextWindowMeter
      usage={usage}
      showClaudeCache
      claudeCacheKeepWarm={{ threadId, canEnable: true }}
    />,
  );
  await page.getByRole("button", { name: "Context window 50% used" }).click();
  await expect.element(page.getByText("Active until", { exact: false })).toBeVisible();
  await expect.element(page.getByText("Last refreshed", { exact: false })).toBeVisible();
  expect(api.claudeCacheKeepWarm).toHaveBeenNthCalledWith(1, { threadId });

  await page.getByRole("button", { name: "Keep warm" }).click();
  await vi.waitFor(() =>
    expect(api.claudeCacheKeepWarm).toHaveBeenNthCalledWith(2, { threadId, hours: 2 }),
  );

  await page.getByRole("button", { name: "Turn off" }).click();
  await vi.waitFor(() =>
    expect(api.claudeCacheKeepWarm).toHaveBeenNthCalledWith(3, { threadId, hours: 0 }),
  );
  await expect.element(page.getByText("Off", { exact: true })).toBeVisible();
});

it("keeps an in-flight duration change current across a close and reopen", async () => {
  const usage = deriveLatestContextWindowState([
    {
      id: EventId.makeUnsafe("claude-cache-keep-warm-reopen-usage"),
      kind: "context-window.updated",
      tone: "info",
      summary: "Usage",
      payload: { usedTokens: 50_000, maxTokens: 100_000, usedPercent: 50 },
      turnId: null,
      createdAt: new Date().toISOString(),
    },
  ]).snapshot!;
  let finishMutation!: (result: {
    until: string | null;
    lastRefreshAt: null;
    reason: string | null;
  }) => void;
  api.claudeCacheKeepWarm.mockImplementation(async (input: { hours?: number }) => {
    if (input.hours === 2)
      return await new Promise<{
        until: string | null;
        lastRefreshAt: null;
        reason: string | null;
      }>((resolve) => {
        finishMutation = resolve;
      });
    return {
      until: new Date(Date.now() + 60 * 60_000).toISOString(),
      lastRefreshAt: null,
      reason: null,
    };
  });

  await render(
    <ContextWindowMeter
      usage={usage}
      showClaudeCache
      claudeCacheKeepWarm={{ threadId, canEnable: true }}
    />,
  );
  const ring = page.getByRole("button", { name: "Context window 50% used" });
  await ring.click();
  await expect.element(page.getByText("Active until", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Keep warm" }).click();
  await vi.waitFor(() => expect(api.claudeCacheKeepWarm).toHaveBeenCalledTimes(2));

  await ring.click();
  await ring.click();
  expect(api.claudeCacheKeepWarm).toHaveBeenCalledTimes(2);
  finishMutation({ until: null, lastRefreshAt: null, reason: "usage-limit" });
  await expect.element(page.getByText("usage limit was reached", { exact: false })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Keep warm" })).toBeEnabled();
});
