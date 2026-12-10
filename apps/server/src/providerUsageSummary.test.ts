import type { ServerProviderUsageSnapshot } from "@synara/contracts";
import { Schema } from "effect";
import { ServerReadProviderUsageSummaryResult } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { buildProviderUsageSummary, looksIdentifying } from "./providerUsageSummary";

const snapshot = (overrides: Partial<ServerProviderUsageSnapshot>): ServerProviderUsageSnapshot =>
  ({
    provider: "claudeAgent",
    updatedAt: "2026-12-10T12:00:00.000Z",
    limits: [],
    usageLines: [],
    source: "oauth-credentials",
    status: "ok",
    ...overrides,
  }) as ServerProviderUsageSnapshot;

describe("buildProviderUsageSummary", () => {
  it("keeps windows, percentages, reset times, plan and display lines", () => {
    const [account] = buildProviderUsageSummary([
      snapshot({
        instanceId: "claude_work" as never,
        planName: "Max 20x",
        limits: [
          {
            window: "5h",
            usedPercent: 42,
            resetsAt: "2026-12-10T15:00:00.000Z",
            windowDurationMins: 300,
          },
          { window: "Weekly", usedPercent: 7 },
        ],
        usageLines: [{ label: "Extra usage", value: "$4.20 / $50", subtitle: "Resets monthly" }],
        stale: true,
      }),
    ]);
    expect(account).toEqual({
      provider: "claudeAgent",
      instanceId: "claude_work",
      updatedAt: "2026-12-10T12:00:00.000Z",
      status: "ok",
      planName: "Max 20x",
      limits: [
        {
          window: "5h",
          usedPercent: 42,
          resetsAt: "2026-12-10T15:00:00.000Z",
          windowDurationMins: 300,
        },
        { window: "Weekly", usedPercent: 7 },
      ],
      usageLines: [{ label: "Extra usage", value: "$4.20 / $50", subtitle: "Resets monthly" }],
      stale: true,
    });
  });

  it("falls back to the provider as the account id of a legacy snapshot", () => {
    const [account] = buildProviderUsageSummary([snapshot({ provider: "codex" })]);
    expect(account?.instanceId).toBe("codex");
  });

  it("drops identity: emails, account and key lines, credential source and banked-reset ids", () => {
    const summary = buildProviderUsageSummary([
      snapshot({
        provider: "grok",
        source: "grok-session:/Users/owner/.grok/auth.json",
        planName: "SuperGrok",
        usageLines: [
          { label: "Account", value: "owner@example.com" },
          { label: "Key", value: "my-prod-key" },
          { label: "Organization", value: "Acme" },
          {
            label: "Credits",
            value: "Billed to billing@acme.example",
            subtitle: "owner@example.com",
          },
          { label: "Credits", value: "12 remaining", subtitle: "owner@example.com" },
        ],
        resetCredits: {
          accountId: "acct_0123456789abcdef0123456789abcdef",
          availableCount: 2,
          credits: [{ id: "credit-1", status: "available" }],
        },
      }),
    ]);
    expect(summary[0]?.usageLines).toEqual([{ label: "Credits", value: "12 remaining" }]);
    const json = JSON.stringify(summary);
    for (const secret of [
      "owner@example.com",
      "billing@acme.example",
      "my-prod-key",
      "Acme",
      "/Users/owner",
      "acct_0123456789abcdef0123456789abcdef",
      "credit-1",
      "oauth-credentials",
      "resetCredits",
      "source",
    ]) {
      expect(json, secret).not.toContain(secret);
    }
  });

  it("drops a plan, detail or window that carries an email, a path or an opaque id", () => {
    const [account] = buildProviderUsageSummary([
      snapshot({
        status: "error",
        planName: "Team of owner@example.com",
        detail: "Could not read C:\\Users\\owner\\.claude\\credentials.json",
        limits: [
          { window: "5h", usedPercent: 1 },
          { window: "org 123e4567-e89b-12d3-a456-426614174000", usedPercent: 2 },
        ],
      }),
    ]);
    expect(account?.planName).toBeUndefined();
    expect(account?.detail).toBeUndefined();
    expect(account?.limits).toEqual([{ window: "5h", usedPercent: 1 }]);
  });

  it("keeps a safe status detail, shortened", () => {
    const [account] = buildProviderUsageSummary([
      snapshot({
        status: "needs-auth",
        detail: "Sign in with `claude auth login` to enable usage. ".repeat(20),
      }),
    ]);
    expect(account?.detail?.length).toBeLessThanOrEqual(300);
    expect(account?.detail).toContain("claude auth login");
  });

  it("produces a result the wire schema accepts, with no extra keys", () => {
    const accounts = buildProviderUsageSummary([
      snapshot({ resetCredits: { accountId: "a", availableCount: 1 }, source: "x" }),
    ]);
    const encoded = Schema.encodeSync(ServerReadProviderUsageSummaryResult)({ accounts });
    expect(Object.keys(encoded.accounts[0]!).toSorted()).toEqual([
      "instanceId",
      "limits",
      "provider",
      "status",
      "updatedAt",
      "usageLines",
    ]);
  });
});

describe("looksIdentifying", () => {
  it.each([
    ["owner@example.com", true],
    ["/Users/owner/project", true],
    ["~/projects/x", true],
    ["C:\\Users\\owner", true],
    ["123e4567-e89b-12d3-a456-426614174000", true],
    ["5h window", false],
    ["$4.20 / $50", false],
    ["Approaching the weekly limit (91% used)", false],
  ])("%s -> %s", (text, expected) => {
    expect(looksIdentifying(text)).toBe(expected);
  });
});
