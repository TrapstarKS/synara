import { DEFAULT_SERVER_SETTINGS_VIEW } from "@synara/contracts";
import { deriveProviderInstances } from "@synara/shared/providerInstances";
import { describe, expect, it } from "vitest";
import { setLanguagePreference } from "~/i18n";
import { resolveEnvironmentProviderUsageSummary } from "./chat/environment/EnvironmentUsageSection.logic";

import { deriveProviderUsageDisplayRows } from "~/lib/providerUsageDisplay";

import {
  MAX_RAIL_USAGE_SELECTIONS,
  getRailUsageAccounts,
  getRailUsageChoices,
  nextRailUsageResetMs,
  railUsageRingTone,
  selectRailUsageRows,
  savedRailUsageChoices,
  resolveRailUsageAccounts,
  toggleRailUsageAccount,
} from "./AppRailUsage.logic";

describe("rail usage accounts", () => {
  const accounts = getRailUsageAccounts(
    deriveProviderInstances({
      ...DEFAULT_SERVER_SETTINGS_VIEW,
      providerInstances: {
        claude_work: { driver: "claudeAgent", displayName: "Work" },
        claude_disabled: { driver: "claudeAgent", enabled: false },
      },
    }),
  );
  const selectedIds = (selected: readonly string[]) =>
    resolveRailUsageAccounts(selected, accounts).map((account) => account.instance.instanceId);

  it("filters globally disabled accounts before the cap while preserving saved choices", () => {
    const visible = getRailUsageAccounts(deriveProviderInstances(DEFAULT_SERVER_SETTINGS_VIEW), [
      "codex",
      "claudeAgent",
    ]);
    const saved = ["codex", "claudeAgent"];
    expect(
      resolveRailUsageAccounts([...saved, "opencode"], visible).map(
        (account) => account.instance.instanceId,
      ),
    ).toEqual(["opencode"]);
    const added = toggleRailUsageAccount(saved, "opencode", true, visible);
    expect(added).toEqual(["codex", "claudeAgent", "opencode"]);
    expect(toggleRailUsageAccount(added, "opencode", false, visible)).toEqual(saved);
    expect(
      resolveRailUsageAccounts(added, accounts).map((account) => account.instance.instanceId),
    ).toEqual(["codex", "claudeAgent", "claude_work"]);
  });

  it("expands the Claude choice to every enabled account with distinct names", () => {
    const selected = resolveRailUsageAccounts(["claudeAgent"], accounts);
    expect(selected.map((account) => account.label)).toEqual([
      "Claude · Default account",
      "Claude · Work",
    ]);
    expect(selected.map((account) => account.instance.instanceId)).toEqual([
      "claudeAgent",
      "claude_work",
    ]);
  });

  it("groups legacy and explicit Codex accounts before applying the two-choice cap", () => {
    const instances = deriveProviderInstances({
      ...DEFAULT_SERVER_SETTINGS_VIEW,
      providers: {
        ...DEFAULT_SERVER_SETTINGS_VIEW.providers,
        codex: {
          ...DEFAULT_SERVER_SETTINGS_VIEW.providers.codex,
          accounts: [{ id: "office", label: "Office", homePath: "", shadowHomePath: "" }],
        },
      },
      providerInstances: {
        codex_second: { driver: "codex", displayName: "Second" },
        codex_disabled: { driver: "codex", enabled: false },
        claude_work: { driver: "claudeAgent", displayName: "Work" },
      },
    });
    const available = getRailUsageAccounts(instances);
    const saved = savedRailUsageChoices(
      ["codex_office", "codex_second", "claude_work", "removed"],
      new Map(instances.map((instance) => [instance.instanceId, instance])),
    );
    expect(saved).toEqual(["codex", "claudeAgent"]);
    expect(resolveRailUsageAccounts(saved, available).map((account) => account.label)).toEqual([
      "Codex · Default account",
      "Codex · Office",
      "Codex · Second",
      "Claude · Default account",
      "Claude · Work",
    ]);
    expect(
      toggleRailUsageAccount(
        ["codex", "codex_second", "claudeAgent"],
        "codex_office",
        false,
        available,
      ),
    ).toEqual(["claudeAgent"]);
    expect(toggleRailUsageAccount([], "codex_second", true, available)).toEqual(["codex"]);
    expect(
      resolveRailUsageAccounts(
        ["codex"],
        available.filter(({ instance }) => !instance.isDefault),
      ),
    ).toHaveLength(2);
  });

  it("drops duplicate, removed, and disabled accounts before applying the cap", () => {
    expect(
      selectedIds(["removed", "claude_disabled", "codex", "codex", "claude_work", "cursor"]),
    ).toEqual(["codex", "claudeAgent", "claude_work"]);
    expect(
      getRailUsageChoices(
        resolveRailUsageAccounts(["codex", "claudeAgent", "claude_work"], accounts),
      ).length,
    ).toBe(MAX_RAIL_USAGE_SELECTIONS);
    expect(selectedIds([])).toEqual([]);
  });

  it("keeps single-account provider labels and default account routing", () => {
    expect(resolveRailUsageAccounts(["codex"], accounts)[0]?.label).toBe("Codex");
    expect(selectedIds(["codex", "claudeAgent"])).toEqual(["codex", "claudeAgent", "claude_work"]);
    expect(selectedIds(["claude_work"])).toEqual(["claudeAgent", "claude_work"]);
  });

  it("includes newly added Claude accounts without changing the saved choice", () => {
    const added = getRailUsageAccounts(
      deriveProviderInstances({
        ...DEFAULT_SERVER_SETTINGS_VIEW,
        providerInstances: {
          claude_new: { driver: "claudeAgent", displayName: "New account" },
        },
      }),
    );
    expect(
      resolveRailUsageAccounts(["codex", "claudeAgent"], added).map(
        (account) => account.instance.instanceId,
      ),
    ).toEqual(["codex", "claudeAgent", "claude_new"]);
  });

  it("expands the group when its default account is disabled", () => {
    const available = accounts.filter((account) => account.instance.instanceId !== "claudeAgent");
    expect(
      resolveRailUsageAccounts(["claudeAgent"], available).map(
        (account) => account.instance.instanceId,
      ),
    ).toEqual(["claude_work"]);
  });
});

describe("toggleRailUsageAccount", () => {
  const available = getRailUsageAccounts(
    deriveProviderInstances({
      ...DEFAULT_SERVER_SETTINGS_VIEW,
      providerInstances: { claude_work: { driver: "claudeAgent" } },
    }),
  );
  it("adds the Claude group once and removes every saved member together", () => {
    expect(toggleRailUsageAccount([], "claude_work", true, available)).toEqual(["claudeAgent"]);
    expect(toggleRailUsageAccount(["claudeAgent"], "claude_work", true, available)).toEqual([
      "claudeAgent",
    ]);
    expect(
      toggleRailUsageAccount(["claudeAgent", "claude_work"], "claudeAgent", false, available),
    ).toEqual([]);
  });

  it("counts all Claude accounts as one selection and keeps the two-choice cap", () => {
    expect(
      toggleRailUsageAccount(["claudeAgent", "claude_work"], "codex", true, available),
    ).toEqual(["claudeAgent", "claude_work", "codex"]);
    expect(
      toggleRailUsageAccount(["claudeAgent", "claude_work", "codex"], "opencode", true, available),
    ).toEqual(["claudeAgent", "claude_work", "codex"]);
  });
});

const rowsFor = (...windows: ReadonlyArray<string>) =>
  deriveProviderUsageDisplayRows([
    {
      provider: "codex",
      updatedAt: "2026-10-02T12:00:00.000Z",
      limits: windows.map((window) => ({ window, usedPercent: 60 })),
    },
  ]);
const labels = (...args: Parameters<typeof selectRailUsageRows>) =>
  selectRailUsageRows(...args).map((row) => row.label);

describe("selectRailUsageRows", () => {
  const rows = rowsFor("5h", "Weekly");

  it("draws weekly outside five-hour, or only the chosen window", () => {
    expect(labels(rows, null, "both")).toEqual(["Weekly", "5h"]);
    expect(labels(rows, null, "fiveHour")).toEqual(["5h"]);
    expect(labels(rows, null, "weekly")).toEqual(["Weekly"]);
  });

  it("localizes quota descriptions while preserving canonical window selection", () => {
    try {
      setLanguagePreference("zh-CN");
      const selected = selectRailUsageRows(rows, null, "both");
      expect(selected.map((row) => row.label)).toEqual(["Weekly", "5h"]);
      const summary = resolveEnvironmentProviderUsageSummary({
        providerName: "Codex",
        rows: selected,
        snapshot: undefined,
        hasUsageLines: true,
      });
      expect(summary.ariaLabel).toBe("Codex 用量：每周剩余 40%, 5 小时剩余 40%");
      expect(summary.rows).toBe(selected);
      expect(rows.map((row) => row.label)).toEqual(["5h", "Weekly"]);
    } finally {
      setLanguagePreference("en");
    }
  });

  it("falls back to the other account window, then to the primary row", () => {
    const weeklyOnly = rows.filter((row) => row.label === "Weekly");
    expect(labels(weeklyOnly, null, "fiveHour")).toEqual(["Weekly"]);
    const monthly = rowsFor("Monthly");
    expect(labels(monthly, monthly[0] ?? null, "weekly")).toEqual(["Monthly"]);
    expect(labels([], null, "both")).toEqual([]);
  });
});

describe("railUsageRingTone", () => {
  it.each([
    [100, "healthy"],
    [51, "healthy"],
    [50, "fair"],
    [26, "fair"],
    [25, "low"],
    [11, "low"],
    [10, "critical"],
    [0, "critical"],
  ] as const)("%i%% left is %s", (remaining, tone) => {
    expect(railUsageRingTone(remaining)).toBe(tone);
  });
});

describe("nextRailUsageResetMs", () => {
  const nowMs = Date.parse("2026-12-08T12:00:00.000Z");

  it("returns null without resets", () => {
    expect(nextRailUsageResetMs([], nowMs)).toBeNull();
    expect(nextRailUsageResetMs([{}, { resetsAt: "not a date" }], nowMs)).toBeNull();
  });

  it("returns the earliest future reset", () => {
    expect(
      nextRailUsageResetMs(
        [{ resetsAt: "2026-12-15T12:00:00.000Z" }, { resetsAt: "2026-12-08T14:00:00.000Z" }],
        nowMs,
      ),
    ).toBe(Date.parse("2026-12-08T14:00:00.000Z"));
  });

  it("does not reschedule a reset that already passed", () => {
    expect(nextRailUsageResetMs([{ resetsAt: "2026-12-08T11:00:00.000Z" }], nowMs)).toBeNull();
    expect(
      nextRailUsageResetMs(
        [{ resetsAt: "2026-12-08T11:00:00.000Z" }, { resetsAt: "2026-12-08T17:00:00.000Z" }],
        nowMs,
      ),
    ).toBe(Date.parse("2026-12-08T17:00:00.000Z"));
  });
});
