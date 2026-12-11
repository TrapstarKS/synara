// FILE: ClaudeAutoModeSettings.browser.tsx
// Purpose: Browser coverage for Settings › Models › Auto mode: the optional Basic slot, the
//          slot rows, and what judges a request the rules are unsure about.
// Layer: Browser UI test

import "../../../index.css";

import type { DecisionResolverView } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

const fixture = vi.hoisted(() => ({
  resolvers: [] as Array<Partial<DecisionResolverView>>,
  listResolvers: vi.fn(),
}));

vi.mock("~/hooks/useProviderModelCatalog", () => ({
  useProviderModelCatalog: () => ({
    modelOptionsByProvider: {
      claudeAgent: [
        { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { slug: "claude-sonnet-5", name: "Claude Sonnet 5" },
      ],
    },
  }),
}));
vi.mock("~/nativeApi", async (importOriginal) => {
  const api = { decisions: { listResolvers: fixture.listResolvers } };
  return {
    ...(await importOriginal<typeof import("~/nativeApi")>()),
    readNativeApi: () => api,
    ensureNativeApi: () => api,
  };
});

import { type AppSettings, DEFAULT_CLAUDE_AUTO_ROUTING } from "~/appSettings";
import { ClaudeAutoModeSettings } from "./ClaudeAutoModeSettings";

const updates: Array<Partial<AppSettings>> = [];
let queryClient: QueryClient;

function Harness(props: { initial?: Partial<AppSettings["claudeAutoRouting"]> }) {
  const [settings, setSettings] = useState({
    claudeAutoRouting: { ...DEFAULT_CLAUDE_AUTO_ROUTING, ...props.initial },
  } as AppSettings);
  return (
    <ClaudeAutoModeSettings
      settings={settings}
      updateSettings={(patch) => {
        updates.push(patch);
        setSettings((current) => ({ ...current, ...patch }));
      }}
    />
  );
}

const renderSettings = (initial?: Partial<AppSettings["claudeAutoRouting"]>) => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <Harness {...(initial ? { initial } : {})} />
    </QueryClientProvider>,
  );
};
const lastRouting = () => updates.at(-1)?.claudeAutoRouting;

beforeEach(() => {
  updates.length = 0;
  fixture.resolvers = [];
  fixture.listResolvers
    .mockReset()
    .mockImplementation(async () => ({ resolvers: fixture.resolvers, monthUsage: [] }));
});
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

describe("ClaudeAutoModeSettings Basic slot", () => {
  it("shows Basic first and unused, without changing the other slots", async () => {
    await renderSettings();
    await expect
      .element(page.getByRole("combobox", { name: "Basic slot model" }))
      .toHaveTextContent("Not used");
    await expect
      .element(page.getByRole("combobox", { name: "Light slot model" }))
      .toBeInTheDocument();
    // An unset slot has no effort rows and no reset button.
    await expect
      .element(page.getByRole("combobox", { name: "Basic slot minimum effort" }))
      .not.toBeInTheDocument();
    expect(updates).toHaveLength(0);
  });

  it("sets Basic to a model at the cheapest effort, then clears it", async () => {
    await renderSettings();
    await page.getByRole("combobox", { name: "Basic slot model" }).click();
    await page.getByRole("option", { name: "Claude Haiku 5.5" }).click();
    expect(lastRouting()?.slots.basic).toEqual({
      model: "claude-haiku-5-5",
      effort: "low",
      maxEffort: "low",
    });
    // The other slots are untouched.
    expect(lastRouting()?.slots.light).toEqual(DEFAULT_CLAUDE_AUTO_ROUTING.slots.light);

    await page.getByRole("combobox", { name: "Basic slot model" }).click();
    await page.getByRole("option", { name: "Not used" }).click();
    expect(lastRouting()?.slots).not.toHaveProperty("basic");
  });

  it("gives a Basic model that supports effort a range, and resets to unused", async () => {
    await renderSettings({
      slots: {
        ...DEFAULT_CLAUDE_AUTO_ROUTING.slots,
        basic: { model: "claude-opus-5-5", effort: "low", maxEffort: "low" },
      },
    });
    await expect
      .element(page.getByRole("combobox", { name: "Basic slot effort cap" }))
      .toBeInTheDocument();
    await page.getByRole("combobox", { name: "Basic slot effort cap" }).click();
    await page.getByRole("option", { name: "Medium" }).click();
    expect(lastRouting()?.slots.basic).toEqual({
      model: "claude-opus-5-5",
      effort: "low",
      maxEffort: "medium",
    });
    await page.getByRole("button", { name: /Reset/ }).first().click();
    expect(lastRouting()?.slots).not.toHaveProperty("basic");
  });
});

describe("ClaudeAutoModeSettings judge", () => {
  it("starts on rules only and offers the model and resolver judges", async () => {
    await renderSettings();
    const mode = page.getByRole("combobox", { name: "When rules are unsure" });
    await expect.element(mode).toHaveTextContent("Rules only");
    await expect
      .element(page.getByRole("combobox", { name: "Classifier model" }))
      .not.toBeInTheDocument();
    await mode.click();
    await expect.element(page.getByRole("option", { name: "Classifier model" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Decision resolver" })).toBeVisible();
  });

  it("keeps today's behavior for a saved classifier: the Light slot's model", async () => {
    await renderSettings({ classifier: true });
    await expect
      .element(page.getByRole("combobox", { name: "When rules are unsure" }))
      .toHaveTextContent("Classifier model");
    await expect
      .element(page.getByRole("combobox", { name: "Classifier model" }))
      .toHaveTextContent("Light");
  });

  it("lets the owner pick which slot judges, offering Basic only once it is set", async () => {
    await renderSettings();
    await page.getByRole("combobox", { name: "When rules are unsure" }).click();
    await page.getByRole("option", { name: "Classifier model" }).click();
    expect(lastRouting()).toMatchObject({ classifier: true, judge: "model", judgeSlot: "light" });

    await page.getByRole("combobox", { name: "Classifier model" }).click();
    await expect.element(page.getByRole("option", { name: "Basic" })).not.toBeInTheDocument();
    await page.getByRole("option", { name: "Standard" }).click();
    expect(lastRouting()).toMatchObject({
      classifier: true,
      judge: "model",
      judgeSlot: "standard",
    });
  });

  it("chooses a decision resolver, or the default one", async () => {
    fixture.resolvers = [
      { resolverId: "r-1" as never, name: "Jev judge", enabled: true, state: "ready" },
      { resolverId: "r-2" as never, name: "Broken", enabled: true, state: "invalid" },
      { resolverId: "r-3" as never, name: "Off", enabled: false, state: "ready" },
    ];
    await renderSettings();
    await page.getByRole("combobox", { name: "When rules are unsure" }).click();
    await page.getByRole("option", { name: "Decision resolver" }).click();
    expect(lastRouting()).toMatchObject({ classifier: true, judge: "resolver" });

    const resolver = page.getByRole("combobox", { name: "Resolver" });
    await expect.element(resolver).toHaveTextContent("Default resolver");
    await resolver.click();
    // Only usable resolvers are offered.
    await expect.element(page.getByRole("option", { name: "Broken" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: "Off" })).not.toBeInTheDocument();
    await page.getByRole("option", { name: "Jev judge" }).click();
    expect(lastRouting()?.judgeResolverId).toBe("r-1");

    await resolver.click();
    await page.getByRole("option", { name: "Default resolver" }).click();
    expect(lastRouting()?.judgeResolverId).toBe("");
  });

  it("says so when no resolver is registered", async () => {
    await renderSettings({ classifier: true, judge: "resolver" });
    await expect
      .element(page.getByText("No usable resolver is registered. Add one in Settings > Decisions."))
      .toBeVisible();
  });

  it("turns back to rules only without losing the chosen judge", async () => {
    await renderSettings({ classifier: true, judge: "model", judgeSlot: "standard" });
    await page.getByRole("combobox", { name: "When rules are unsure" }).click();
    await page.getByRole("option", { name: "Rules only" }).click();
    expect(lastRouting()).toMatchObject({ classifier: false, judgeSlot: "standard" });
  });
});
