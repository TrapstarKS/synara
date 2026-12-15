import "../../../index.css";

import { type ServerProviderStatus } from "@synara/contracts";
import { PROVIDER_DESCRIPTORS } from "@synara/shared/providerMetadata";
import { page, userEvent } from "vitest/browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { useState } from "react";

const harness = vi.hoisted(() => ({
  statuses: [] as ServerProviderStatus[],
  reconciled: true,
  refresh: vi.fn(),
  invalidate: vi.fn(async () => {}),
}));

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const queryClient = { invalidateQueries: harness.invalidate };
  return {
    ...(await importOriginal<typeof import("@tanstack/react-query")>()),
    useQueryClient: () => queryClient,
    useQuery: () => ({ data: { providers: harness.statuses, cwd: "/tmp" }, isPending: false }),
  };
});
vi.mock("~/lib/serverReactQuery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/serverReactQuery")>()),
  serverConfigQueryOptions: () => ({}),
  serverSettingsQueryOptions: () => ({}),
  hasReconciledServerProviderStatuses: () => harness.reconciled,
  serverQueryKeys: { config: () => ["config"], settings: () => ["settings"] },
}));
vi.mock("~/hooks/useProviderStatusesForLocalConfig", () => ({
  useProviderStatusesForLocalConfig: () => harness.statuses,
}));
const CLAUDE_MODEL_OPTIONS = [
  { slug: "claude-opus-5-5", name: "Opus 5.5" },
  { slug: "claude-opus-5-5[1m]", name: "Opus 5.5 (1M)" },
  { slug: "claude-haiku-4-5", name: "Haiku 4.5" },
];
vi.mock("~/hooks/useProviderModelCatalog", () => ({
  useProviderModelCatalog: () => ({
    modelOptionsByProvider: { claudeAgent: CLAUDE_MODEL_OPTIONS },
  }),
}));
vi.mock("~/hooks/useProviderStatusRefresh", () => ({
  useRefreshProviderStatusesNow: () => harness.refresh,
}));
vi.mock("../ChatGptConnectorSetup", () => ({
  ChatGptConnectorSetup: () => null,
}));
const guidedSignIn = vi.hoisted(() => vi.fn());
vi.mock("../accounts/ProviderGuidedSignIn", () => ({
  ProviderGuidedSignIn: (props: { account: { instanceId: string } }) => {
    guidedSignIn(props.account);
    return null;
  },
}));

import { AppSettingsSchema, type AppSettings } from "~/appSettings";
import { ProvidersSettingsPanel } from "./ProvidersSettingsPanel";

const defaults = AppSettingsSchema.makeUnsafe({});
const props = {
  defaults,
  settings: { ...defaults, disabledProviders: ["grok" as const] },
  updateSettings: vi.fn(),
  updateSettingsAndWait: vi.fn(async () => {}),
  active: true,
  resetEpoch: 0,
  onManageAccounts: vi.fn(),
};

beforeEach(() => {
  harness.reconciled = true;
  harness.refresh.mockReset();
  guidedSignIn.mockReset();
  harness.statuses = PROVIDER_DESCRIPTORS.map(({ kind }) => ({
    provider: kind,
    instanceId: kind,
    driver: kind,
    status: kind === "opencode" ? "error" : "ready",
    available: kind !== "opencode",
    authStatus: kind === "claudeAgent" ? "unauthenticated" : "authenticated",
    checkedAt: "2026-09-16T21:46:18.000Z",
    ...(kind === "opencode"
      ? { message: "OpenCode CLI (`opencode`) is not installed or not on PATH." }
      : {}),
  }));
});

function activityRow(provider: string) {
  return page
    .getByRole("switch", { name: `Disable ${provider}`, exact: true })
    .element()
    .closest('[data-slot="settings-row"]')!;
}

function agentOptions(provider: string) {
  return page.getByRole("button", { name: `${provider} options`, exact: true });
}

it.each([
  { name: "default", confirm: true, expanded: "false" },
  { name: "opt-out", confirm: false, expanded: "true" },
])(
  "uses the $name cold-cache preference for initial Claude disclosure",
  async ({ confirm, expanded }) => {
    await render(
      <ProvidersSettingsPanel
        {...props}
        settings={{ ...props.settings, claudeConfirmColdCacheResume: confirm }}
      />,
    );

    await expect.element(agentOptions("Claude")).toHaveAttribute("aria-expanded", expanded);
  },
);

it("opts into automatic CLI updates and disables installation when checks are off", async () => {
  const updateSettings = vi.fn();
  const result = await render(
    <ProvidersSettingsPanel {...props} updateSettings={updateSettings} />,
  );
  const label = "Automatically update Codex and Claude Code";
  const control = page.getByRole("switch", { name: label, exact: true });
  await expect.element(control).not.toBeChecked();
  await control.click();
  expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ autoUpdateProviderClis: true });
  await result.rerender(
    <ProvidersSettingsPanel
      {...props}
      settings={{
        ...props.settings,
        autoUpdateProviderClis: true,
        enableProviderUpdateChecks: false,
      }}
      updateSettings={updateSettings}
    />,
  );
  await expect.element(control).toBeChecked();
  await expect.element(control).toHaveAttribute("data-disabled");
  expect(control.element().closest('[data-slot="settings-row"]')?.textContent).toContain(
    "Turn on automatic CLI update checks",
  );
  await page.getByRole("button", { name: `Reset ${label} to default` }).click();
  expect(updateSettings).toHaveBeenLastCalledWith({ autoUpdateProviderClis: false });
});

it("saves provider CPU priority opt-out and exposes reset to the default", async () => {
  const updateSettings = vi.fn();
  const result = await render(
    <ProvidersSettingsPanel {...props} updateSettings={updateSettings} />,
  );
  const control = page.getByRole("switch", { name: "Keep Synara responsive" });
  await expect.element(control).toBeChecked();
  await control.click();
  expect(updateSettings).toHaveBeenCalledWith({ lowerProviderProcessPriority: false });
  await result.rerender(
    <ProvidersSettingsPanel
      {...props}
      settings={{ ...props.settings, lowerProviderProcessPriority: false }}
      updateSettings={updateSettings}
    />,
  );
  await page.getByRole("button", { name: "Reset Keep Synara responsive to default" }).click();
  expect(updateSettings).toHaveBeenLastCalledWith({ lowerProviderProcessPriority: true });
  expect(control.element().closest('[data-slot="settings-row"]')?.textContent).toContain(
    "Restart existing sessions",
  );
});

it("shows installation and auth beside activity switches with visible setup guides", async () => {
  await render(<ProvidersSettingsPanel {...props} />);
  expect(activityRow("OpenCode").textContent).toContain("Unavailable");
  expect(activityRow("Claude").textContent).toContain("Needs sign-in");
  expect(activityRow("Codex").textContent).toContain("Connected");
  // The server's diagnosis and the setup guide live in each agent's expanded row.
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    // Grok is disabled in these props and lives in the recovery list instead.
    if (descriptor.kind === "grok") continue;
    await agentOptions(descriptor.displayName).click();
  }
  expect(activityRow("OpenCode").textContent).toContain("not installed or not on PATH");
  await page.getByRole("button", { name: /Disabled providers/u }).click();
  expect(
    page
      .getByRole("switch", { name: "Enable Grok", exact: true })
      .element()
      .closest('[data-slot="settings-row"]')?.textContent,
  ).toContain("Disabled · enable to check setup");
  // Permission to run remains enabled even if the CLI is missing.
  await expect
    .element(page.getByRole("switch", { name: "Disable OpenCode", exact: true }))
    .toBeChecked();
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    const guide = page.getByRole("link", {
      name: `${descriptor.displayName} setup guide`,
      exact: true,
    });
    await expect.element(guide).toBeVisible();
    expect(guide.element().getAttribute("href")).toBe(descriptor.setupDocsHref);
  }
});

it("reports Claude as connected and visible when only a secondary account is ready", async () => {
  harness.statuses = [
    ...harness.statuses.filter((status) => status.provider !== "claudeAgent"),
    {
      provider: "claudeAgent",
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      enabled: false,
      available: false,
      authStatus: "unknown",
      status: "warning",
      checkedAt: "2026-09-16T21:46:18.000Z",
    },
    {
      provider: "claudeAgent",
      driver: "claudeAgent",
      instanceId: "work_claude",
      enabled: true,
      available: true,
      authStatus: "authenticated",
      status: "ready",
      checkedAt: "2026-09-16T21:46:18.000Z",
    },
  ];
  await render(
    <ProvidersSettingsPanel
      {...props}
      providerTarget="claudeAgent"
      settings={{
        ...props.settings,
        providerInstances: {
          claudeAgent: { driver: "claudeAgent", displayName: "Privat", enabled: false },
          work_claude: { driver: "claudeAgent", displayName: "Work", enabled: true },
        },
      }}
    />,
  );

  expect(activityRow("Claude").textContent).toContain("Connected");
  await expect
    .element(page.getByRole("switch", { name: "Show Claude in the provider picker" }))
    .toBeChecked();
  // Accounts are managed on the Accounts page; Providers links there.
  expect(page.getByRole("switch", { name: "Enable Privat" }).elements()).toHaveLength(0);
  await page.getByRole("button", { name: "Manage accounts" }).first().click();
  expect(props.onManageAccounts).toHaveBeenCalledWith("claudeAgent");
});

it("keeps disabled providers only in a collapsed recovery list", async () => {
  await render(<ProvidersSettingsPanel {...props} />);
  expect(page.getByRole("switch", { name: "Enable Grok", exact: true }).elements()).toHaveLength(0);
  expect(page.getByRole("button", { name: "Reorder Grok", exact: true }).elements()).toHaveLength(
    0,
  );
  expect(page.getByRole("button", { name: "Grok", exact: true }).elements()).toHaveLength(0);
  const recovery = page.getByRole("button", { name: /Disabled providers/u });
  await expect.element(recovery).toHaveAttribute("aria-expanded", "false");
  await recovery.click();
  await expect
    .element(page.getByRole("switch", { name: "Enable Grok", exact: true }))
    .toBeVisible();
  expect(page.getByRole("button", { name: "Reorder Grok", exact: true }).elements()).toHaveLength(
    0,
  );
  expect(page.getByRole("button", { name: "Grok", exact: true }).elements()).toHaveLength(0);
});

it("restores provider options and saved configuration after re-enabling", async () => {
  function Harness() {
    const [settings, setSettings] = useState<AppSettings>({
      ...defaults,
      codexBinaryPath: "/custom/codex",
      hiddenProviders: ["codex"],
    });
    const updateSettings = (patch: Partial<AppSettings>) =>
      setSettings((current) => ({ ...current, ...patch }));
    return (
      <ProvidersSettingsPanel
        {...props}
        settings={settings}
        updateSettings={updateSettings}
        updateSettingsAndWait={async (patch) => updateSettings(patch)}
      />
    );
  }
  await render(<Harness />);
  await page.getByRole("switch", { name: "Disable Codex", exact: true }).click();
  expect(page.getByRole("button", { name: "Reorder Codex", exact: true }).elements()).toHaveLength(
    0,
  );
  expect(agentOptions("Codex").elements()).toHaveLength(0);
  await page.getByRole("button", { name: /Disabled providers/u }).click();
  await page.getByRole("switch", { name: "Enable Codex", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "Reorder Codex", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("switch", { name: "Show Codex in the provider picker", exact: true }))
    .not.toBeChecked();
  // Re-enabling keeps the row's disclosure as it was.
  await expect.element(agentOptions("Codex")).toHaveAttribute("aria-expanded", "true");
  // The binary path is a provider-wide CLI option, so it sits in the Codex row itself.
  const binaryPath = page.getByRole("textbox", { name: /^Codex binary path/u });
  await expect.element(binaryPath).toHaveValue("/custom/codex");
});

it("expands an agent row to its picker switch, provider-wide fields, and accounts link", async () => {
  const updateSettings = vi.fn();
  const onManageAccounts = vi.fn();
  await render(
    <ProvidersSettingsPanel
      {...props}
      updateSettings={updateSettings}
      onManageAccounts={onManageAccounts}
    />,
  );
  const options = agentOptions("Codex");
  await expect.element(options).toHaveAttribute("aria-expanded", "false");
  expect(
    page.getByRole("switch", { name: "Show Codex in the provider picker" }).elements(),
  ).toHaveLength(0);
  await options.click();
  await expect.element(options).toHaveAttribute("aria-expanded", "true");
  const row = activityRow("Codex");
  const picker = page.getByRole("switch", { name: "Show Codex in the provider picker" });
  await expect.element(picker).toBeChecked();
  expect(row.contains(picker.element())).toBe(true);
  const binaryPath = page.getByRole("textbox", { name: /^Codex binary path/u });
  await expect.element(binaryPath).toBeVisible();
  expect(row.contains(binaryPath.element())).toBe(true);
  // The default account's sign-in folder stays on the Accounts page.
  expect(page.getByRole("textbox", { name: /CODEX_HOME/u }).elements()).toHaveLength(0);
  await picker.click();
  expect(updateSettings).toHaveBeenLastCalledWith({ hiddenProviders: ["codex"] });
  const manage = page.getByRole("button", { name: "Manage accounts", exact: true });
  expect(manage.elements()).toHaveLength(1);
  await manage.click();
  expect(onManageAccounts).toHaveBeenCalledWith("codex");
});

it("resets the whole agents list, including enablement, from one header action", async () => {
  const updateSettings = vi.fn();
  const updateSettingsAndWait = vi.fn(async () => {});
  await render(
    <ProvidersSettingsPanel
      {...props}
      settings={{
        ...props.settings,
        hiddenProviders: ["codex"],
        codexBinaryPath: "/custom/codex",
      }}
      updateSettings={updateSettings}
      updateSettingsAndWait={updateSettingsAndWait}
    />,
  );
  await page.getByRole("button", { name: "Reset agents to default", exact: true }).click();
  expect(updateSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      hiddenProviders: defaults.hiddenProviders,
      providerOrder: defaults.providerOrder,
      codexBinaryPath: defaults.codexBinaryPath,
    }),
  );
  expect(updateSettingsAndWait).toHaveBeenCalledWith({
    disabledProviders: defaults.disabledProviders,
  });
});

it("allows recovering after every provider is disabled", async () => {
  await render(
    <ProvidersSettingsPanel
      {...props}
      settings={{ ...defaults, disabledProviders: [...defaults.providerOrder] }}
    />,
  );
  expect(page.getByRole("button", { name: /^Reorder /u }).elements()).toHaveLength(0);
  expect(page.getByRole("switch", { name: /^Disable /u }).elements()).toHaveLength(0);
  await page.getByRole("button", { name: /Disabled providers/u }).click();
  await expect
    .element(page.getByRole("switch", { name: "Enable Codex", exact: true }))
    .toBeVisible();
});

it("does not report cached provider health as connected before reconciliation", async () => {
  harness.reconciled = false;
  await render(<ProvidersSettingsPanel {...props} />);
  expect(activityRow("Codex").textContent).toContain("Checking setup");
  expect(activityRow("Codex").textContent).not.toContain("Connected");
});

it("allows rechecking setup after installing externally and blocks duplicate refreshes", async () => {
  let finish!: () => void;
  harness.refresh.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await render(<ProvidersSettingsPanel {...props} />);
  await page.getByRole("button", { name: "Refresh status", exact: true }).click();
  expect(harness.refresh).toHaveBeenCalledOnce();
  await expect
    .element(page.getByRole("button", { name: "Checking setup", exact: true }))
    .toBeDisabled();
  finish();
  await expect
    .element(page.getByRole("button", { name: "Refresh status", exact: true }))
    .toBeEnabled();
});

it("resets the agents list without touching accounts or the default account's sign-in folder", async () => {
  let latest!: AppSettings;
  function Harness() {
    const [settings, setSettings] = useState<AppSettings>({
      ...defaults,
      hiddenProviders: ["codex"],
      codexBinaryPath: "/custom/codex",
      codexHomePath: "~/.codex-personal",
      selectedCodexAccountId: "work",
      codexAccounts: [{ id: "work", label: "Work", homePath: "", shadowHomePath: "" }],
      providerInstances: {
        codex_team: { driver: "codex", displayName: "Team", enabled: true, config: {} },
      },
    });
    latest = settings;
    const updateSettings = (patch: Partial<AppSettings>) =>
      setSettings((current) => ({ ...current, ...patch }));
    return (
      <ProvidersSettingsPanel
        {...props}
        settings={settings}
        updateSettings={updateSettings}
        updateSettingsAndWait={async (patch) => updateSettings(patch)}
      />
    );
  }
  await render(<Harness />);
  await page.getByRole("button", { name: "Reset agents to default", exact: true }).click();

  await expect.poll(() => latest.hiddenProviders).toEqual(defaults.hiddenProviders);
  expect(latest.codexBinaryPath).toBe(defaults.codexBinaryPath);
  // Accounts belong to the Accounts page and survive the Agents reset.
  expect(latest.providerInstances).toEqual({
    codex_team: { driver: "codex", displayName: "Team", enabled: true, config: {} },
  });
  expect(latest.codexAccounts).toEqual([
    { id: "work", label: "Work", homePath: "", shadowHomePath: "" },
  ]);
  expect(latest.selectedCodexAccountId).toBe("work");
  expect(latest.codexHomePath).toBe("~/.codex-personal");
  // Nothing the Agents list resets is left, so its reset goes away.
  await expect
    .element(page.getByRole("button", { name: "Reset agents to default", exact: true }))
    .not.toBeInTheDocument();
});

it("offers no agents reset for account-only changes", async () => {
  await render(
    <ProvidersSettingsPanel
      {...props}
      settings={{
        ...props.settings,
        disabledProviders: defaults.disabledProviders,
        codexHomePath: "~/.codex-personal",
        providerInstances: {
          codex_team: { driver: "codex", displayName: "Team", enabled: true, config: {} },
        },
      }}
    />,
  );
  await expect.element(page.getByRole("button", { name: "Refresh status" })).toBeVisible();
  expect(
    page.getByRole("button", { name: "Reset agents to default", exact: true }).elements(),
  ).toHaveLength(0);
});

describe("per-model auto-compact", () => {
  async function openClaude(settings: Partial<AppSettings> = {}) {
    const updateSettings = vi.fn();
    await render(
      <ProvidersSettingsPanel
        {...props}
        settings={{ ...props.settings, ...settings }}
        updateSettings={updateSettings}
      />,
    );
    await agentOptions("Claude").click();
    return updateSettings;
  }
  const select = (model: string) =>
    page.getByRole("combobox", { name: `Auto-compact for ${model}`, exact: true });

  it("per-model auto-compact rows clamp to the model max", async () => {
    await openClaude();
    // One row per canonical model: the `[1m]` variant folds into Opus 5.5.
    expect(page.getByRole("combobox", { name: /^Auto-compact for / }).elements()).toHaveLength(2);
    await expect.element(select("Haiku 4.5")).toHaveTextContent("Global default");
    await select("Haiku 4.5").click();
    await expect.element(page.getByRole("option", { name: "200k" })).toBeVisible();
    expect(page.getByRole("option", { name: "1M" }).elements()).toHaveLength(0);
    expect(page.getByRole("option", { name: "400k" }).elements()).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    await select("Opus 5.5").click();
    await expect.element(page.getByRole("option", { name: "1M" })).toBeVisible();
  });

  it("custom value saves in k", async () => {
    const updateSettings = await openClaude({
      claudeModelSettings: { "claude-haiku-4-5": { autoCompactWindow: "200k" } },
    });
    await select("Opus 5.5").click();
    await page.getByRole("option", { name: "Custom…" }).click();
    const input = page.getByRole("textbox", { name: /^Custom auto-compact for Opus 5\.5/u });
    await input.fill("50");
    await userEvent.tab();
    await expect.element(page.getByText("Enter a whole number from 100 to 1000.")).toBeVisible();
    expect(updateSettings).not.toHaveBeenCalled();
    await input.fill("300");
    await userEvent.tab();
    expect(updateSettings).toHaveBeenLastCalledWith({
      claudeModelSettings: {
        "claude-haiku-4-5": { autoCompactWindow: "200k" },
        "claude-opus-5-5": { autoCompactWindow: "300k" },
      },
    });
  });

  it("reset returns to the global default", async () => {
    const updateSettings = await openClaude({
      claudeModelSettings: {
        "claude-opus-5-5": { autoCompactWindow: "400k" },
        "claude-haiku-4-5": { autoCompactWindow: "200k" },
      },
    });
    await expect.element(select("Opus 5.5")).toHaveTextContent("400k");
    await expect.element(select("Haiku 4.5")).toHaveTextContent("200k");
    await page.getByRole("button", { name: "Reset Auto-compact for Opus 5.5 to default" }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      claudeModelSettings: { "claude-haiku-4-5": { autoCompactWindow: "200k" } },
    });
  });
});

describe("claude auto mode", () => {
  async function openClaude(settings: Partial<AppSettings> = {}) {
    const updateSettings = vi.fn();
    await render(
      <ProvidersSettingsPanel
        {...props}
        settings={{ ...props.settings, ...settings }}
        updateSettings={updateSettings}
      />,
    );
    await agentOptions("Claude").click();
    return updateSettings;
  }
  const control = (name: string) => page.getByRole("combobox", { name, exact: true });

  it("auto slots save model and effort", async () => {
    const updateSettings = vi.fn();
    const routing = defaults.claudeAutoRouting;
    const view = (claudeAutoRouting: AppSettings["claudeAutoRouting"]) => (
      <ProvidersSettingsPanel
        {...props}
        settings={{ ...props.settings, claudeAutoRouting }}
        updateSettings={updateSettings}
      />
    );
    const screen = await render(view(routing));
    await agentOptions("Claude").click();
    await control("Light slot model").click();
    await page.getByRole("option", { name: "Opus 5.5", exact: true }).click();
    const saved = {
      ...routing,
      slots: {
        ...routing.slots,
        light: { model: "claude-opus-5-5", effort: "low", maxEffort: "medium" },
      },
    } as const;
    expect(updateSettings).toHaveBeenLastCalledWith({ claudeAutoRouting: saved });

    // The saved value comes back; raising the minimum lifts the cap with it.
    await screen.rerender(view(saved));
    await expect.element(control("Light slot model")).toHaveTextContent("Opus 5.5");
    await expect.element(control("Light slot effort cap")).toHaveTextContent("Medium");
    await control("Light slot minimum effort").click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      claudeAutoRouting: {
        ...saved,
        slots: {
          ...saved.slots,
          light: { model: "claude-opus-5-5", effort: "high", maxEffort: "high" },
        },
      },
    });
  });

  it("missing slot model shows unavailable", async () => {
    const updateSettings = await openClaude({
      claudeAutoRouting: {
        ...defaults.claudeAutoRouting,
        slots: {
          ...defaults.claudeAutoRouting.slots,
          heavy: { model: "claude-gone-1", effort: "high", maxEffort: "xhigh" },
        },
      },
    });
    await expect
      .element(control("Heavy slot model"))
      .toHaveTextContent("claude-gone-1 (unavailable)");
    await page.getByRole("button", { name: "Reset Heavy slot model to default" }).click();
    expect(updateSettings).toHaveBeenLastCalledWith({
      claudeAutoRouting: defaults.claudeAutoRouting,
    });
    // Haiku takes no effort, so its slot shows no effort controls.
    expect(
      page.getByRole("combobox", { name: "Light slot minimum effort" }).elements(),
    ).toHaveLength(0);
  });

  it("effort cap excludes max", async () => {
    await openClaude();
    await control("Heavy slot effort cap").click();
    await expect
      .element(page.getByRole("option", { name: "Extra High", exact: true }))
      .toBeVisible();
    expect(page.getByRole("option", { name: "Max", exact: true }).elements()).toHaveLength(0);
    expect(page.getByRole("option", { name: /ultra/iu }).elements()).toHaveLength(0);
  });
});

function withAntigravity(patch: Partial<ServerProviderStatus>) {
  const index = harness.statuses.findIndex((status) => status.provider === "antigravity");
  harness.statuses[index] = { ...harness.statuses[index]!, ...patch };
}

it.each([
  { case: "signed out", status: "error", authStatus: "unauthenticated" },
  { case: "unverified", status: "warning", authStatus: "unknown" },
] as const)("offers Antigravity's sign-in on its row when agy is $case", async (patch) => {
  withAntigravity({ status: patch.status, available: true, authStatus: patch.authStatus });
  await render(<ProvidersSettingsPanel {...props} />);

  await page.getByRole("button", { name: "Sign in to Antigravity", exact: true }).click();
  expect(guidedSignIn).toHaveBeenCalledWith({
    provider: "antigravity",
    instanceId: "antigravity",
    label: "Antigravity",
  });
  // Other agents keep their sign-in in Accounts.
  expect(activityRow("Claude").textContent).toContain("Needs sign-in");
  expect(
    page.getByRole("button", { name: "Sign in to Claude", exact: true }).elements(),
  ).toHaveLength(0);
});

it("offers agy's installer on Antigravity's row while agy is missing", async () => {
  withAntigravity({ status: "error", available: false, authStatus: "unknown", installed: false });
  await render(<ProvidersSettingsPanel {...props} />);

  const install = page.getByRole("link", { name: "Install Antigravity", exact: true });
  await expect.element(install).toBeVisible();
  expect(install.element().getAttribute("href")).toBe("https://antigravity.google/docs/cli-using");
  expect(
    page.getByRole("button", { name: "Sign in to Antigravity", exact: true }).elements(),
  ).toHaveLength(0);
});

it("offers nothing extra on Antigravity's row once agy is signed in", async () => {
  await render(<ProvidersSettingsPanel {...props} />);

  await expect.element(agentOptions("Antigravity")).toBeVisible();
  expect(
    page.getByRole("button", { name: "Sign in to Antigravity", exact: true }).elements(),
  ).toHaveLength(0);
  expect(
    page.getByRole("link", { name: "Install Antigravity", exact: true }).elements(),
  ).toHaveLength(0);
});
