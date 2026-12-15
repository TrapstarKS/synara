import "../index.css";

import {
  DEFAULT_SERVER_SETTINGS_VIEW,
  type ServerListProviderUsageInput,
  type ServerProviderUsageSnapshot,
  type ServerSettingsView,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page, userEvent } from "vitest/browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

const settings = vi.hoisted(() => ({
  codexHomePath: "",
  disabledProviders: [] as string[],
  railUsageProviders: ["codex"],
  railUsageInstanceIds: null as string[] | null,
  railUsageWindow: "both",
}));
const updateSettings = vi.hoisted(() => vi.fn());

vi.mock("~/appSettings", () => ({ useAppSettings: () => ({ settings, updateSettings }) }));

const listProviderUsage = vi.hoisted(() =>
  vi.fn<(input: ServerListProviderUsageInput) => Promise<readonly ServerProviderUsageSnapshot[]>>(),
);
vi.mock("~/nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/nativeApi")>()),
  ensureNativeApi: () => ({ server: { listProviderUsage } }),
}));

import { serverQueryKeys, setProviderUsageQueryData } from "~/lib/serverReactQuery";
import { deferred } from "~/lib/pullRequestReactQuery.testUtils";
import { USAGE_RESERVE_MEMORY_STORAGE_KEY } from "~/lib/usageReserveMemory";

import { AppRailUsage } from "./AppRailUsage";
import { ProviderUsageSettingsPanel } from "./settings/ProviderUsageSettingsPanel";

async function renderAccounts(
  snapshots: readonly ServerProviderUsageSnapshot[] | undefined,
  serverSettings: ServerSettingsView = DEFAULT_SERVER_SETTINGS_VIEW,
  showSettings = false,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, enabled: false } },
  });
  if (snapshots) setProviderUsageQueryData(client, snapshots);
  client.setQueryData(serverQueryKeys.settings(), serverSettings);
  const content = () => (
    <QueryClientProvider client={client}>
      {showSettings ? (
        <div className="flex items-start gap-6 p-6">
          <div
            data-testid="usage-rail"
            className="flex w-12 shrink-0 flex-col items-center gap-1 rounded-lg bg-sidebar py-2"
          >
            <AppRailUsage />
          </div>
          <div className="w-[520px] space-y-6">
            <ProviderUsageSettingsPanel />
          </div>
        </div>
      ) : (
        <AppRailUsage />
      )}
    </QueryClientProvider>
  );
  const view = await render(content());
  return { client, rerender: () => view.rerender(content()) };
}

async function renderUsage(
  limits: ServerProviderUsageSnapshot["limits"],
  status: ServerProviderUsageSnapshot["status"] = "ok",
) {
  await renderAccounts([
    {
      provider: "codex",
      updatedAt: "2026-10-02T12:00:00.000Z",
      status,
      source: "test",
      limits,
      usageLines: [],
    } satisfies ServerProviderUsageSnapshot,
  ]);
}

const claudeSettings: ServerSettingsView = {
  ...DEFAULT_SERVER_SETTINGS_VIEW,
  providerInstances: {
    claude_work: { driver: "claudeAgent", displayName: "Work", accentColor: "#2563eb" },
  },
};
const claudeSnapshots: readonly ServerProviderUsageSnapshot[] = [
  {
    provider: "claudeAgent",
    instanceId: "claude_work",
    updatedAt: "2026-10-02T12:00:00.000Z",
    status: "ok",
    source: "test",
    limits: [{ window: "Weekly", usedPercent: 80 }],
    usageLines: [],
  },
  {
    provider: "claudeAgent",
    instanceId: "claudeAgent",
    updatedAt: "2026-10-02T12:00:00.000Z",
    status: "ok",
    source: "test",
    limits: [{ window: "Weekly", usedPercent: 25 }],
    usageLines: [],
  },
];

describe("AppRailUsage", () => {
  beforeEach(() => {
    listProviderUsage.mockReset().mockResolvedValue([]);
    settings.railUsageWindow = "both";
    settings.disabledProviders = [];
    settings.railUsageProviders = ["codex"];
    settings.railUsageInstanceIds = null;
    updateSettings.mockReset().mockImplementation((patch) => Object.assign(settings, patch));
    localStorage.removeItem(USAGE_RESERVE_MEMORY_STORAGE_KEY);
  });

  it("shows Codex quotas while selected Antigravity quotas are still loading", async () => {
    settings.railUsageInstanceIds = ["codex", "antigravity"];
    const codex: ServerProviderUsageSnapshot = {
      provider: "codex",
      updatedAt: "2026-10-02T12:00:00.000Z",
      source: "test",
      status: "ok",
      limits: [{ window: "Weekly", usedPercent: 20 }],
      usageLines: [],
    };
    const antigravity = { ...codex, provider: "antigravity" } as const;
    let releaseQuota!: (snapshot: ServerProviderUsageSnapshot) => void;
    const slow = new Promise<ServerProviderUsageSnapshot>((resolve) => {
      releaseQuota = resolve;
    });
    listProviderUsage.mockImplementation(async (input) => {
      if (input.provider === "codex") return [codex];
      const quota = await slow;
      return input.provider === "antigravity" ? [quota] : [codex, quota];
    });

    try {
      await renderAccounts(undefined);
      await expect
        .element(page.getByRole("button", { name: /^Codex usage: Weekly 80% remaining/ }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: /^Antigravity usage:/ }))
        .not.toBeInTheDocument();
      releaseQuota(antigravity);
      await expect.element(page.getByRole("button", { name: /^Antigravity usage:/ })).toBeVisible();
    } finally {
      releaseQuota(antigravity);
    }
  });

  it("keeps all selected Codex accounts visible and refreshes one without waiting for a slow sibling", async () => {
    settings.railUsageInstanceIds = ["codex_work", "claudeAgent"];
    const instances: ServerSettingsView = {
      ...claudeSettings,
      providerInstances: {
        ...claudeSettings.providerInstances,
        codex_work: { driver: "codex", displayName: "Office", accentColor: "#111111" },
        codex_slow: { driver: "codex", displayName: "Slow" },
      },
    };
    const codex = { ...claudeSnapshots[0]!, provider: "codex", instanceId: "codex" } as const;
    const slow = deferred<readonly ServerProviderUsageSnapshot[]>();
    listProviderUsage.mockImplementation(async (input) => {
      if (input.provider !== "codex") return claudeSnapshots;
      if (input.instanceIds?.[0] === "codex_slow") return slow.promise;
      return [
        codex,
        {
          ...codex,
          instanceId: "codex_work",
          limits: [{ window: "Weekly", usedPercent: input.forceRefresh ? 40 : 70 }],
        },
      ];
    });
    try {
      await renderAccounts(undefined, instances);
      const office = page.getByRole("button", {
        name: /^Codex · Office usage: Weekly 30% remaining/,
      });
      await expect.element(office).toBeVisible();
      await expect
        .element(
          page.getByRole("button", {
            name: /^Codex · Default account usage: Weekly 20% remaining/,
          }),
        )
        .toBeVisible();
      const pending = page.getByRole("button", { name: /^Codex · Slow usage:/ });
      await expect.element(pending).toBeVisible();
      expect(pending.element().querySelectorAll("circle[stroke-dasharray]")).toHaveLength(0);
      expect(page.getByRole("button", { name: /^Claude ·/ }).elements()).toHaveLength(2);
      expect(
        listProviderUsage.mock.calls
          .filter(([request]) => request.skipLocalUsage)
          .map(([request]) => request.instanceIds?.[0])
          .toSorted(),
      ).toEqual(["claudeAgent", "claude_work", "codex", "codex_slow", "codex_work"]);
      await office.click();
      await expect
        .element(page.getByRole("button", { name: /^Codex · Office usage: Weekly 60% remaining/ }))
        .toBeVisible();
      expect(listProviderUsage).toHaveBeenLastCalledWith({
        provider: "codex",
        instanceIds: ["codex_work"],
        forceRefresh: true,
        skipLocalUsage: true,
      });
      slow.resolve([codex]);
      await expect.element(pending).toBeVisible();
      expect(pending.element().querySelectorAll("circle[stroke-dasharray]")).toHaveLength(0);
    } finally {
      slow.resolve([]);
    }
  });

  it("uses a single Settings switch for all Codex accounts", async () => {
    settings.railUsageInstanceIds = ["codex", "codex_work"];
    const { rerender } = await renderAccounts(
      [],
      {
        ...DEFAULT_SERVER_SETTINGS_VIEW,
        providerInstances: { codex_work: { driver: "codex", displayName: "Office" } },
      },
      true,
    );
    const toggle = page.getByRole("switch", {
      name: "Show Codex · All accounts usage at the bottom of the sidebar",
    });
    await expect.element(toggle).toBeChecked();
    expect(page.getByRole("switch", { name: /^Show Codex/ }).elements()).toHaveLength(1);
    expect(page.getByRole("button", { name: /^Codex ·/ }).elements()).toHaveLength(2);
    await toggle.click();
    await rerender();
    expect(settings.railUsageInstanceIds).toEqual([]);
    expect(page.getByRole("button", { name: /^Codex ·/ }).elements()).toHaveLength(0);
  });

  it("hides globally disabled selected accounts without erasing their saved selection", async () => {
    settings.disabledProviders = ["codex"];
    await renderUsage([{ window: "Weekly", usedPercent: 35 }]);
    expect(page.getByRole("button", { name: /^Codex usage:/ }).elements()).toHaveLength(0);
    expect(settings.railUsageProviders).toEqual(["codex"]);
  });

  it("selects all Claude accounts as one choice alongside Codex and shows independent rings", async () => {
    settings.railUsageInstanceIds = ["codex"];
    const { rerender } = await renderAccounts(
      [{ ...claudeSnapshots[0]!, provider: "codex", instanceId: "codex" }, ...claudeSnapshots],
      claudeSettings,
      true,
    );
    const claudeSwitch = page.getByRole("switch", {
      name: "Show Claude · All accounts usage at the bottom of the sidebar",
    });
    expect(page.getByRole("switch", { name: /^Show Claude/ }).elements()).toHaveLength(1);
    await claudeSwitch.click();
    await rerender();
    expect(updateSettings).toHaveBeenLastCalledWith({
      railUsageInstanceIds: ["codex", "claudeAgent"],
    });
    await expect.element(claudeSwitch).toBeChecked();
    await expect
      .element(
        page.getByRole("switch", {
          name: "Show OpenCode usage at the bottom of the sidebar",
        }),
      )
      .toBeDisabled();

    const personal = page.getByRole("button", { name: /^Claude · Default account usage:/ });
    const work = page.getByRole("button", { name: /^Claude · Work usage:/ });
    await expect.element(personal).toBeVisible();
    await expect.element(work).toBeVisible();
    await expect.element(page.getByRole("button", { name: /^Codex usage:/ })).toBeVisible();
    expect(
      personal
        .element()
        .querySelector("circle[stroke-dasharray]")
        ?.getAttribute("stroke-dasharray"),
    ).toBe("75 100");
    expect(
      work.element().querySelector("circle[stroke-dasharray]")?.getAttribute("stroke-dasharray"),
    ).toBe("20 100");
    expect(work.element().querySelector('[data-accent="#2563eb"]')).not.toBeNull();
    await userEvent.hover(work);
    await expect.element(page.getByText("Claude · Work", { exact: true }).last()).toBeVisible();
    await expect.element(page.getByText("20% left", { exact: true }).last()).toBeVisible();

    await claudeSwitch.click();
    await rerender();
    await expect.element(work).not.toBeInTheDocument();
    await expect
      .element(
        page.getByRole("switch", {
          name: "Show OpenCode usage at the bottom of the sidebar",
        }),
      )
      .toBeEnabled();
  });

  it("never borrows a sibling's usage when the selected account has no matching snapshot", async () => {
    settings.railUsageInstanceIds = ["claudeAgent"];
    await renderAccounts(
      claudeSnapshots.filter((snapshot) => snapshot.instanceId === "claude_work"),
      claudeSettings,
    );
    const personal = page.getByRole("button", { name: /^Claude · Default account usage:/ });
    const work = page.getByRole("button", { name: /^Claude · Work usage:/ });
    await expect.element(personal).toBeVisible();
    await expect.element(work).toBeVisible();
    expect(personal.element().querySelectorAll("circle[stroke-dasharray]")).toHaveLength(0);
    expect(
      work.element().querySelector("circle[stroke-dasharray]")?.getAttribute("stroke-dasharray"),
    ).toBe("20 100");
  });

  it.each(["needs-auth", "unsupported", "error"] as const)(
    "keeps an empty Claude account ring for %s without borrowing sibling quota",
    async (status) => {
      settings.railUsageInstanceIds = ["claudeAgent"];
      await renderAccounts(
        [
          ...claudeSnapshots.filter((snapshot) => snapshot.instanceId !== "claudeAgent"),
          { ...claudeSnapshots[1]!, status, detail: "Account usage is unavailable", limits: [] },
        ],
        claudeSettings,
      );
      const personal = page.getByRole("button", { name: /^Claude · Default account usage:/ });
      await expect.element(personal).toBeVisible();
      expect(personal.element().querySelectorAll("circle[stroke-dasharray]")).toHaveLength(0);
      await userEvent.hover(personal);
      await expect.element(page.getByText("Account usage is unavailable")).toBeVisible();
    },
  );

  it("keeps the model picker's neutral marker for an additional account without an accent", async () => {
    settings.railUsageInstanceIds = ["claudeAgent", "claude_work"];
    await renderAccounts(claudeSnapshots, {
      ...claudeSettings,
      providerInstances: { claude_work: { driver: "claudeAgent", displayName: "Work" } },
    });
    const personal = page.getByRole("button", { name: /^Claude · Default account usage:/ });
    const work = page.getByRole("button", { name: /^Claude · Work usage:/ });
    expect(personal.element().querySelector('span[aria-hidden="true"]')).toBeNull();
    expect(work.element().querySelector('span[aria-hidden="true"]')).not.toBeNull();
  });

  it("preserves a disabled account selection when another ring is changed", async () => {
    settings.railUsageInstanceIds = ["claude_work", "codex"];
    const { client, rerender } = await renderAccounts(
      claudeSnapshots,
      {
        ...claudeSettings,
        providerInstances: {
          claude_work: { driver: "claudeAgent", displayName: "Work", enabled: false },
        },
      },
      true,
    );
    await page
      .getByRole("switch", { name: "Show Codex usage at the bottom of the sidebar" })
      .click();
    await rerender();
    expect(settings.railUsageInstanceIds).toEqual(["claudeAgent"]);
    await page
      .getByRole("switch", { name: "Show Codex usage at the bottom of the sidebar" })
      .click();
    await rerender();
    expect(settings.railUsageInstanceIds).toEqual(["claudeAgent", "codex"]);
    client.setQueryData(serverQueryKeys.settings(), claudeSettings);
    await rerender();
    await expect
      .element(
        page.getByRole("switch", {
          name: "Show Claude · All accounts usage at the bottom of the sidebar",
        }),
      )
      .toBeChecked();
    await expect.element(page.getByRole("button", { name: /^Claude · Work usage:/ })).toBeVisible();
    await expect
      .element(page.getByRole("switch", { name: "Show Codex usage at the bottom of the sidebar" }))
      .toBeChecked();
    expect(settings.railUsageInstanceIds).toEqual(["claudeAgent", "codex"]);
  });

  it("hides disabled and removed accounts even when their usage remains cached", async () => {
    settings.railUsageInstanceIds = ["claude_work", "claude_removed"];
    await renderAccounts(
      [...claudeSnapshots, { ...claudeSnapshots[0]!, instanceId: "claude_removed" }],
      {
        ...claudeSettings,
        providerInstances: { claude_work: { driver: "claudeAgent", enabled: false } },
      },
    );
    await expect.element(page.getByRole("button", { name: /^Claude usage:/ })).toBeVisible();
    expect(page.getByRole("button", { name: /Claude.*usage:/ }).elements()).toHaveLength(1);
  });

  it("shows independent weekly and five-hour rings even when a model sublimit is tighter", async () => {
    await renderUsage([
      { window: "seven_day", usedPercent: 57, windowDurationMins: 10_080 },
      { window: "five_hour", usedPercent: 22, windowDurationMins: 300 },
      { window: "seven_day_sonnet", usedPercent: 96, windowDurationMins: 10_080 },
    ]);

    const button = page.getByRole("button", { name: /^Codex usage:/ });
    await expect.element(button).toBeVisible();
    const fills = button.element().querySelectorAll("circle[stroke-dasharray]");
    expect(Array.from(fills, (circle) => circle.getAttribute("stroke-dasharray"))).toEqual([
      "43 100",
      "78 100",
    ]);
    expect(Number(fills[0]?.getAttribute("r"))).toBeGreaterThan(
      Number(fills[1]?.getAttribute("r")),
    );
    // Both rings colour by the same remaining-quota scale: 43% is fair, 78% is healthy.
    expect(fills[0]?.getAttribute("class")).toContain("stroke-yellow-500");
    expect(fills[1]?.getAttribute("class")).toContain("stroke-emerald-500");

    await userEvent.hover(button);
    await expect.element(page.getByText("Weekly · outer")).toBeVisible();
    await expect.element(page.getByText("5h · inner")).toBeVisible();
    await expect.element(page.getByText("43% left", { exact: true })).toBeVisible();
    await expect.element(page.getByText("78% left", { exact: true })).toBeVisible();
    await button.click();
    expect(listProviderUsage).toHaveBeenCalledWith({
      provider: "codex",
      instanceIds: ["codex"],
      forceRefresh: true,
      skipLocalUsage: true,
    });
  });

  it.each([
    ["fiveHour", "85 100", "stroke-emerald-500"],
    ["weekly", "8 100", "stroke-red-500"],
  ])("draws a single ring for the %s setting", async (window, dasharray, strokeClassName) => {
    settings.railUsageWindow = window;
    await renderUsage([
      { window: "Weekly", usedPercent: 92 },
      { window: "5h", usedPercent: 15 },
    ]);
    const button = page.getByRole("button", { name: /^Codex usage:/ });
    await expect.element(button).toBeVisible();
    const fills = button.element().querySelectorAll("circle[stroke-dasharray]");
    expect(fills).toHaveLength(1);
    expect(fills[0]?.getAttribute("stroke-dasharray")).toBe(dasharray);
    expect(fills[0]?.getAttribute("class")).toContain(strokeClassName);
  });

  it.each(["Weekly", "5h"])("shows only the reported %s ring", async (window) => {
    await renderUsage([{ window, usedPercent: 35 }]);
    const button = page.getByRole("button", { name: /^Codex usage:/ });
    await expect.element(button).toBeVisible();
    const fills = button.element().querySelectorAll("circle[stroke-dasharray]");
    expect(fills).toHaveLength(1);
    expect(fills[0]?.getAttribute("stroke-dasharray")).toBe("65 100");
  });

  it("keeps the reserve the ring saw and shows it beside a later deficit", async () => {
    settings.railUsageWindow = "weekly";
    // 21h left of a week: 87.5% elapsed, so 84% used is a 3.5% reserve and 95% a 7.5% deficit.
    const resetsAt = new Date(Date.now() + 21 * 60 * 60 * 1000).toISOString();
    const snapshotAt = (usedPercent: number): ServerProviderUsageSnapshot => ({
      provider: "codex",
      updatedAt: "2026-10-02T12:00:00.000Z",
      status: "ok",
      source: "test",
      limits: [{ window: "Weekly", usedPercent, windowDurationMins: 10_080, resetsAt }],
      usageLines: [],
    });
    const { client } = await renderAccounts([snapshotAt(84)]);
    const button = page.getByRole("button", { name: /^Codex usage:/ });
    await expect.element(button).toBeVisible();
    // Recorded by the ring alone, before any card opens.
    await expect
      .poll(() => localStorage.getItem(USAGE_RESERVE_MEMORY_STORAGE_KEY))
      .toContain('"peakPercent":3.5');

    setProviderUsageQueryData(client, [snapshotAt(95)]);
    await userEvent.hover(button);
    await expect.element(page.getByText("7.5% in deficit")).toBeVisible();
    await expect.element(page.getByText("reached 3.5% in reserve")).toBeVisible();
  });

  it("keeps an empty track for an exhausted window without drawing a remaining arc", async () => {
    await renderUsage([
      { window: "Weekly", usedPercent: 0 },
      { window: "5h", usedPercent: 100 },
    ]);
    const button = page.getByRole("button", {
      name: "Codex usage: 5h 0% remaining, Weekly 100% remaining. Refresh usage",
    });
    await expect.element(button).toBeVisible();
    expect(button.element().querySelectorAll("circle")).toHaveLength(3);
    const fills = button.element().querySelectorAll("circle[stroke-dasharray]");
    expect(fills).toHaveLength(1);
    expect(fills[0]?.getAttribute("stroke-dasharray")).toBe("100 100");
  });

  it("preserves the single-ring fallback for providers with other limit windows", async () => {
    await renderUsage([{ window: "Monthly", usedPercent: 60 }]);
    const button = page.getByRole("button", { name: /^Codex usage:/ });
    await expect.element(button).toBeVisible();
    const fills = button.element().querySelectorAll("circle[stroke-dasharray]");
    expect(fills).toHaveLength(1);
    expect(fills[0]?.getAttribute("stroke-dasharray")).toBe("40 100");
  });

  it("keeps the unavailable provider visible without a quota arc", async () => {
    await renderUsage([], "error");
    const button = page.getByRole("button", {
      name: "Codex usage: Unavailable. Refresh usage",
    });
    await expect.element(button).toBeVisible();
    expect(button.element().querySelectorAll("circle")).toHaveLength(1);
    expect(button.element().querySelectorAll("circle[stroke-dasharray]")).toHaveLength(0);
  });
});
