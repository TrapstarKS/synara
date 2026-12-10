import type { ServerProviderUsageSnapshot } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  resolveEnvironmentUsageAccounts,
  type EnvironmentUsageInstance,
} from "./EnvironmentUsageSection.logic";

const claude = (overrides: Partial<EnvironmentUsageInstance> = {}): EnvironmentUsageInstance =>
  ({
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: "Claude",
    isDefault: true,
    hasCustomName: false,
    ...overrides,
  }) as EnvironmentUsageInstance;
const snapshot = (instanceId: string, usedPercent: number): ServerProviderUsageSnapshot =>
  ({
    provider: "claudeAgent",
    instanceId,
    updatedAt: "2026-12-10T12:00:00.000Z",
    limits: [{ window: "5h", usedPercent }],
    usageLines: [],
    source: "test",
    status: "ok",
  }) as ServerProviderUsageSnapshot;
const translate = ((key: string, values?: Record<string, string>) =>
  key === "common:symbol9" ? `${values?.value0} · ${values?.value1}` : key) as never;

describe("resolveEnvironmentUsageAccounts", () => {
  it("lists each account with its own snapshot and the thread's warning on its account", () => {
    const accounts = resolveEnvironmentUsageAccounts(
      {
        provider: "claudeAgent",
        instances: [
          claude(),
          claude({ instanceId: "claude_work" as never, displayName: "Work", isDefault: false }),
        ],
        snapshots: [snapshot("claudeAgent", 10), snapshot("claude_work", 90)],
        activeInstanceId: "claude_work",
        rateLimitStatus: { status: "rejected" },
      },
      translate,
    );
    expect(accounts.map((account) => account.label)).toEqual(["Claude · Default", "Claude · Work"]);
    expect(accounts.map((account) => account.snapshot?.limits[0]?.usedPercent)).toEqual([10, 90]);
    expect(accounts.map((account) => account.accountRateLimitStatus)).toEqual([
      null,
      { status: "rejected" },
    ]);
  });

  it("hides an unused default account but keeps one with a warning or usage", () => {
    const unused = resolveEnvironmentUsageAccounts(
      {
        provider: "claudeAgent",
        instances: [claude()],
        snapshots: [{ ...snapshot("claudeAgent", 0), limits: [] }],
        rateLimitStatus: null,
      },
      translate,
    );
    expect(unused).toEqual([]);
    const used = resolveEnvironmentUsageAccounts(
      {
        provider: "claudeAgent",
        instances: [claude()],
        snapshots: [snapshot("claudeAgent", 40)],
        rateLimitStatus: null,
      },
      translate,
    );
    expect(used.map((account) => account.label)).toEqual(["Claude"]);
  });

  it("lists nothing for an account with neither a snapshot nor a warning", () => {
    expect(
      resolveEnvironmentUsageAccounts(
        { provider: "claudeAgent", instances: [claude()], snapshots: [], rateLimitStatus: null },
        translate,
      ),
    ).toEqual([]);
  });
});
