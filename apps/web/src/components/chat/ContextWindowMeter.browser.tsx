// Verify the actual tooltip keeps the applied mode separate from runtime usage.
import { EventId, type OrchestrationThreadActivity } from "@synara/contracts";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  deriveAppliedContextWindowSelection,
  deriveContextWindowSelectionStatus,
  deriveLatestContextWindowState,
} from "~/lib/contextWindow";
import { ContextWindowMeter } from "./ContextWindowMeter";

it("shows Auto as the 1M it resolved to, with the 967k threshold and no pending Auto", async () => {
  const activities: OrchestrationThreadActivity[] = [
    {
      id: EventId.makeUnsafe("config"),
      kind: "context-window.configured",
      tone: "info",
      summary: "Auto",
      payload: { cleared: true },
      turnId: null,
      createdAt: "2026-09-17T00:00:00Z",
    },
    {
      id: EventId.makeUnsafe("usage"),
      kind: "context-window.updated",
      tone: "info",
      summary: "Usage",
      payload: { usedTokens: 500_000, maxTokens: 967_000, usedPercent: 51.7 },
      turnId: null,
      createdAt: "2026-09-17T00:00:01Z",
    },
  ];
  const usage = deriveLatestContextWindowState(activities).snapshot!;
  const status = deriveContextWindowSelectionStatus({
    activeSnapshot: usage,
    selectedValue: "auto",
    appliedValue: deriveAppliedContextWindowSelection(activities),
  });
  await render(
    <ContextWindowMeter
      usage={usage}
      showClaudeCache
      activeWindowLabel={status.activeLabel}
      pendingWindowLabel={status.pendingSelectedLabel}
    />,
  );
  await page.getByRole("button", { name: "Context window 52% used" }).click();
  await expect.element(page.getByText("Auto-compact target: 1M")).toBeVisible();
  await expect.element(page.getByText("500k/967k", { exact: false })).toBeVisible();
  // Fork (BUG-20) keeps naming the limit next to the usage ratio.
  await expect.element(page.getByText("Active context limit: 967k tokens")).toBeVisible();
  await expect.element(page.getByText("Next turn:", { exact: false })).not.toBeInTheDocument();
});

it("ring reappears after compaction", async () => {
  const activity = (
    id: string,
    kind: string,
    payload: OrchestrationThreadActivity["payload"],
    createdAt: string,
  ): OrchestrationThreadActivity => ({
    id: EventId.makeUnsafe(id),
    kind,
    tone: "info",
    summary: kind,
    payload,
    turnId: null,
    createdAt,
  });
  const compacted = [
    activity(
      "pre",
      "context-window.updated",
      { usedTokens: 190_000, maxTokens: 200_000 },
      "2026-09-17T00:00:00Z",
    ),
    activity("compact", "context-compaction", { state: "compacted" }, "2026-09-17T00:00:01Z"),
  ];
  expect(deriveLatestContextWindowState(compacted).snapshot).toBeNull();

  const usage = deriveLatestContextWindowState([
    ...compacted,
    activity(
      "post",
      "context-window.updated",
      {
        provider: "claudeAgent",
        usedTokens: 20_000,
        maxTokens: 200_000,
        tokenAccountingVersion: 1,
      },
      "2026-09-17T00:00:01Z",
    ),
  ]).snapshot!;
  await render(<ContextWindowMeter usage={usage} />);
  await expect.element(page.getByRole("button", { name: "Context window 10% used" })).toBeVisible();
});

it("shows observed Codex cache reads for the last request and session", async () => {
  const usage = deriveLatestContextWindowState([
    {
      id: EventId.makeUnsafe("codex-usage"),
      kind: "context-window.updated",
      tone: "info",
      summary: "Usage",
      payload: {
        provider: "codex",
        usedTokens: 193_000,
        maxTokens: 258_000,
        lastInputTokens: 192_000,
        lastCachedInputTokens: 96_000,
        lastCacheCreationInputTokens: 40_000,
        cumulativeUsage: {
          inputTokens: 2_400_000,
          outputTokens: 120_000,
          cachedInputTokens: 1_200_000,
          cacheCreationInputTokens: 400_000,
        },
      },
      turnId: null,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    },
  ]).snapshot!;

  await render(<ContextWindowMeter usage={usage} showCodexCache />);
  await page.getByRole("button", { name: "Context window 75% used" }).click();
  await expect.element(page.getByText("Codex prompt cache")).toBeVisible();
  await expect.element(page.getByText("Cache status: Recently observed")).toBeVisible();
  await expect
    .element(page.getByText("Last confirmed cache activity:", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText("Last request · read")).toBeVisible();
  await expect.element(page.getByText("96k tokens · 50% of input")).toBeVisible();
  await expect.element(page.getByText("Last request · written")).toBeVisible();
  await expect.element(page.getByText("40k tokens")).toBeVisible();
  await expect.element(page.getByText("Session · read")).toBeVisible();
  await expect.element(page.getByText("1.2m tokens · 50% of input")).toBeVisible();
  await expect.element(page.getByText("Session · written")).toBeVisible();
  await expect.element(page.getByText("400k tokens")).toBeVisible();
});

it("shows a reported zero cache read without inventing missing write counts", async () => {
  const usage = deriveLatestContextWindowState([
    {
      id: EventId.makeUnsafe("codex-cache-zero"),
      kind: "context-window.updated",
      tone: "info",
      summary: "Usage",
      payload: {
        provider: "codex",
        usedTokens: 10_000,
        maxTokens: 100_000,
        lastInputTokens: 8_000,
        lastCachedInputTokens: 0,
      },
      turnId: null,
      createdAt: "2026-09-17T00:00:00Z",
    },
  ]).snapshot!;

  await render(<ContextWindowMeter usage={usage} showCodexCache />);
  await page.getByRole("button", { name: "Context window 10% used" }).click();
  await expect.element(page.getByText("Last request · read")).toBeVisible();
  await expect.element(page.getByText("0 tokens · 0% of input")).toBeVisible();
  await expect.element(page.getByText("Last request · written")).not.toBeInTheDocument();
});

it("compact disabled with background tasks reason", async () => {
  const usage = deriveLatestContextWindowState([
    {
      id: EventId.makeUnsafe("usage"),
      kind: "context-window.updated",
      tone: "info",
      summary: "Usage",
      payload: { usedTokens: 100_000, maxTokens: 200_000, usedPercent: 50 },
      turnId: null,
      createdAt: "2026-09-17T00:00:01Z",
    },
  ]).snapshot!;
  await render(
    <ContextWindowMeter
      usage={usage}
      compactAction={{
        disabledReason: "Wait for background tasks to finish before compacting.",
        isSubmitting: false,
        onCompact: async () => true,
      }}
    />,
  );
  await page.getByRole("button", { name: "Context window 50% used" }).click();
  await expect.element(page.getByRole("button", { name: "Compact now" })).toBeDisabled();
  await expect
    .element(page.getByText("Wait for background tasks to finish before compacting."))
    .toBeVisible();
});

const autoCompactWarningCases = [
  { maxTokens: 967_000, limitLabel: "967k" },
  { maxTokens: 400_000, limitLabel: "400k" },
  { maxTokens: 200_000, limitLabel: "200k" },
].flatMap((window) =>
  [
    { level: 70, usedPercent: 72, current: "Consider starting a fresh thread soon." },
    {
      level: 95,
      usedPercent: 96,
      current: "Start a new thread or compact if the provider supports it.",
    },
  ].flatMap((warning) =>
    [true, false].map((compactsAutomatically) =>
      Object.assign({ compactsAutomatically }, window, warning),
    ),
  ),
);

it.each(autoCompactWarningCases)(
  "warning $level% at $limitLabel with auto-compact $compactsAutomatically",
  async ({ maxTokens, limitLabel, usedPercent, current, compactsAutomatically }) => {
    const usage = deriveLatestContextWindowState([
      {
        id: EventId.makeUnsafe("usage"),
        kind: "context-window.updated",
        tone: "info",
        summary: "Usage",
        payload: {
          usedTokens: Math.round((maxTokens * usedPercent) / 100),
          maxTokens,
          usedPercent,
          compactsAutomatically,
        },
        turnId: null,
        createdAt: "2026-09-17T00:00:01Z",
      },
    ]).snapshot!;
    await render(<ContextWindowMeter usage={usage} />);
    await page.getByRole("button", { name: `Context window ${usedPercent}% used` }).click();
    const autoCopy = page.getByText(`It will compact automatically near ${limitLabel} tokens.`);
    const autoLabel = page.getByText(`Auto-compacts at ${limitLabel} tokens`);
    const limitText = page.getByText(`Active context limit: ${limitLabel} tokens`);
    if (compactsAutomatically) {
      await expect.element(autoCopy).toBeVisible();
      await expect.element(autoLabel).toBeVisible();
      await expect.element(page.getByText(current)).not.toBeInTheDocument();
      await expect.element(limitText).not.toBeInTheDocument();
    } else {
      await expect.element(page.getByText(current)).toBeVisible();
      await expect.element(limitText).toBeVisible();
      await expect.element(autoCopy).not.toBeInTheDocument();
      await expect.element(autoLabel).not.toBeInTheDocument();
    }
  },
);
