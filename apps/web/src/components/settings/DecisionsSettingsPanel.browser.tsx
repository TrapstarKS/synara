// FILE: DecisionsSettingsPanel.browser.tsx
// Purpose: Browser coverage for Settings › Decisions: register a resolver, test it (the state
//          turns ready or invalid), the key field never refilling from the server, and the
//          custom-http signing secret appearing once.
// Layer: Browser UI test

import "../../index.css";

import type {
  DecisionResolverView,
  DecisionsCheckResolverResult,
  DecisionsListResolversResult,
  DecisionsSaveResolverInput,
  DecisionsSaveResolverResult,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

// Fake values only; nothing here is a real key.
const FAKE_KEY = "sk-fake-panel-key-9Qz4";
const FAKE_HMAC = "whsec-fake-generated-1234";
const NOW = "2026-12-09T00:00:00.000Z";

const fixture = vi.hoisted(() => ({
  resolvers: [] as DecisionResolverView[],
  monthUsage: [] as NonNullable<DecisionsListResolversResult["monthUsage"]>,
  checkOutcome: "ready" as DecisionsCheckResolverResult["outcome"],
  listResolvers: vi.fn(),
  saveResolver: vi.fn(),
  checkResolver: vi.fn(),
  removeResolver: vi.fn(),
  getShellSnapshot: vi.fn(),
  toast: vi.fn(),
  defaultResolverId: "",
  updateSettings: vi.fn(),
}));

// Only the default-resolver setting is read; everything else in appSettings stays real.
vi.mock("~/appSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/appSettings")>()),
  useAppSettings: () => ({
    settings: { decisionDefaultResolverId: fixture.defaultResolverId },
    updateSettings: fixture.updateSettings,
  }),
}));

vi.mock("~/nativeApi", async (importOriginal) => {
  const api = {
    decisions: {
      listResolvers: fixture.listResolvers,
      saveResolver: fixture.saveResolver,
      checkResolver: fixture.checkResolver,
      removeResolver: fixture.removeResolver,
    },
    orchestration: { getShellSnapshot: fixture.getShellSnapshot },
  };
  return {
    ...(await importOriginal<typeof import("~/nativeApi")>()),
    readNativeApi: () => api,
    ensureNativeApi: () => api,
  };
});
vi.mock("~/components/ui/toast", () => ({ toastManager: { add: fixture.toast } }));

import { DecisionsSettingsPanel } from "./DecisionsSettingsPanel";

function fakeSave(input: DecisionsSaveResolverInput): DecisionsSaveResolverResult {
  const existing = fixture.resolvers.find((r) => r.resolverId === input.resolverId);
  const config = input.config ?? existing!.config;
  const secretHint = input.secret?.slice(-4) ?? existing?.secretHint;
  const generatedSecret =
    existing === undefined && config.kind === "custom-http" && input.secret === undefined
      ? FAKE_HMAC
      : undefined;
  const hint = secretHint ?? generatedSecret?.slice(-4);
  const resolver: DecisionResolverView = {
    resolverId: (existing?.resolverId ?? `r-${fixture.resolvers.length + 1}`) as never,
    name: input.name ?? existing!.name,
    kind: config.kind,
    config,
    grant: {
      roles: input.grant?.roles ?? existing?.grant.roles ?? ["coordinator", "worker", "solo"],
      bots: input.grant?.bots ?? existing?.grant.bots ?? "none",
    },
    enabled: input.enabled ?? existing?.enabled ?? true,
    ...(input.monthlyCapUsd != null ? { monthlyCapUsd: input.monthlyCapUsd } : {}),
    ...(hint === undefined ? {} : { secretHint: hint }),
    state: "unchecked",
    createdAt: NOW,
    updatedAt: NOW,
  };
  fixture.resolvers = [...fixture.resolvers.filter((r) => r !== existing), resolver];
  return generatedSecret === undefined ? { resolver } : { resolver, generatedSecret };
}

let queryClient: QueryClient;

function renderPanel() {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DecisionsSettingsPanel active />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  fixture.resolvers = [];
  fixture.monthUsage = [];
  fixture.checkOutcome = "ready";
  fixture.listResolvers.mockReset().mockImplementation(async () => ({
    resolvers: fixture.resolvers,
    monthUsage: fixture.monthUsage,
  }));
  fixture.saveResolver
    .mockReset()
    .mockImplementation(async (input: DecisionsSaveResolverInput) => fakeSave(input));
  fixture.checkResolver.mockReset().mockImplementation(async ({ resolverId }) => {
    fixture.resolvers = fixture.resolvers.map((r) =>
      r.resolverId === resolverId
        ? { ...r, state: fixture.checkOutcome === "ready" ? "ready" : "invalid" }
        : r,
    );
    return {
      outcome: fixture.checkOutcome,
      resolver: fixture.resolvers.find((r) => r.resolverId === resolverId)!,
    };
  });
  fixture.removeResolver.mockReset().mockResolvedValue({ removed: true });
  fixture.getShellSnapshot.mockReset().mockResolvedValue({
    projects: [
      { id: "project-a", title: "Alpha" },
      { id: "project-b", title: "Beta app" },
    ],
    threads: [
      { id: "thread-a1", projectId: "project-a", title: "Release desk", archivedAt: null },
      { id: "thread-a2", projectId: "project-a", title: "Old desk", archivedAt: NOW },
      { id: "thread-b1", projectId: "project-b", title: "Beta chat", archivedAt: null },
    ],
  });
  fixture.toast.mockReset();
  fixture.defaultResolverId = "";
  fixture.updateSettings.mockReset();
});
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

describe("DecisionsSettingsPanel", () => {
  it("registers a Jev resolver, tests it, and never refills the key", async () => {
    const screen = await renderPanel();
    await expect.element(page.getByText("No resolvers yet")).toBeVisible();

    const save = page.getByRole("button", { name: "Save resolver" });
    await expect.element(save).toBeDisabled();
    await page.getByRole("textbox", { name: "Name" }).fill("Jev judge");
    await page.getByRole("textbox", { name: "Model" }).fill("jev-latest");
    await page.getByLabelText("API key").fill(FAKE_KEY);
    // No project picker: a resolver serves every project.
    await expect.element(page.getByRole("checkbox", { name: "Alpha" })).not.toBeInTheDocument();
    await page.getByRole("textbox", { name: "Monthly cap" }).fill("5");
    await expect.element(save).toBeEnabled();
    await save.click();

    await vi.waitFor(() => expect(fixture.saveResolver).toHaveBeenCalledTimes(1));
    expect(fixture.saveResolver).toHaveBeenCalledWith({
      name: "Jev judge",
      config: { kind: "jev", via: "typesafe", model: "jev-latest" },
      grant: {
        roles: ["coordinator", "worker", "solo"],
        bots: "none",
      },
      enabled: true,
      monthlyCapUsd: 5,
      secret: FAKE_KEY,
    });

    const row = page.getByTestId("decision-resolver-r-1");
    await expect.element(row).toHaveTextContent("Not tested");
    await expect.element(row).not.toHaveTextContent("Projects");
    await expect.element(row).toHaveTextContent("Key ••••9Qz4");
    await expect.element(row).toHaveTextContent("0 decisions");
    expect(screen.container.textContent).not.toContain(FAKE_KEY);
    // The form is reset for the next resolver; the key never stays in the field.
    await expect.element(page.getByLabelText("API key")).toHaveValue("");

    await page.getByRole("button", { name: "Test" }).click();
    await expect.element(row).toHaveTextContent("Ready");
    expect(fixture.checkResolver).toHaveBeenCalledWith({ resolverId: "r-1" });
    expect(fixture.toast).toHaveBeenLastCalledWith({
      type: "success",
      title: "The resolver is ready",
    });

    // A reload (fresh query) and the edit form still carry only the last four characters.
    await queryClient.invalidateQueries();
    await page.getByRole("button", { name: "Edit" }).click();
    await expect.element(page.getByText("Edit Jev judge")).toBeVisible();
    await expect.element(page.getByLabelText("API key")).toHaveValue("");
    await expect.element(page.getByRole("textbox", { name: "Model" })).toHaveValue("jev-latest");
    expect(screen.container.textContent).not.toContain(FAKE_KEY);
  });

  it("shows a failed test as invalid", async () => {
    fixture.checkOutcome = "invalid";
    fakeSave({
      name: "OpenAI judge",
      config: { kind: "openai", model: "gpt-x", pricePerMInput: 1, pricePerMOutput: 2 },
      secret: FAKE_KEY,
    });
    fixture.monthUsage = [{ resolverId: "r-1" as never, costNanoUsd: 1_250_000_000, count: 3 }];
    await renderPanel();

    const row = page.getByTestId("decision-resolver-r-1");
    await expect.element(row).toHaveTextContent("This month: $1.25 · 3 decisions");
    await page.getByRole("button", { name: "Test" }).click();
    await expect.element(row).toHaveTextContent("Invalid");
    expect(fixture.toast).toHaveBeenLastCalledWith({
      type: "error",
      title: "The resolver rejected the key or settings",
    });
  });

  it("registers an OpenAI resolver on the Decisions API with its documented defaults", async () => {
    await renderPanel();
    await page.getByRole("textbox", { name: "Name" }).fill("Luna");
    await page.getByRole("combobox", { name: "Type" }).click();
    await page.getByRole("option", { name: "OpenAI" }).click();
    await expect.element(page.getByRole("radio", { name: "Decisions" })).toBeChecked();
    await expect.element(page.getByRole("textbox", { name: "Model" })).toHaveValue("gpt-6-luna");
    await expect.element(page.getByRole("textbox", { name: "Input" })).toHaveValue("0.1");
    await expect.element(page.getByRole("textbox", { name: "Output" })).toHaveValue("0");
    await page.getByLabelText("API key").fill(FAKE_KEY);
    await page.getByRole("textbox", { name: "Monthly cap" }).fill("3");
    await page.getByRole("button", { name: "Save resolver" }).click();

    await vi.waitFor(() => expect(fixture.saveResolver).toHaveBeenCalledTimes(1));
    expect(fixture.saveResolver.mock.calls[0]?.[0]).toMatchObject({
      name: "Luna",
      config: {
        kind: "openai",
        api: "decisions",
        model: "gpt-6-luna",
        pricePerMInput: 0.1,
        pricePerMOutput: 0,
      },
      monthlyCapUsd: 3,
      secret: FAKE_KEY,
    });
    expect(fixture.saveResolver.mock.calls[0]?.[0].config).not.toHaveProperty("baseUrl");
  });

  it("keeps a resolver saved before the Decisions API on Responses until the owner switches", async () => {
    fakeSave({
      name: "Old OpenAI",
      config: { kind: "openai", model: "gpt-x", pricePerMInput: 1, pricePerMOutput: 2 },
      secret: FAKE_KEY,
    });
    await renderPanel();
    await page.getByRole("button", { name: "Edit" }).click();
    await expect.element(page.getByRole("radio", { name: "Responses" })).toBeChecked();
    await expect.element(page.getByRole("textbox", { name: "Model" })).toHaveValue("gpt-x");

    // Saving without a change sends no new configuration.
    await page.getByRole("button", { name: "Save resolver" }).click();
    await vi.waitFor(() => expect(fixture.saveResolver).toHaveBeenCalledTimes(1));
    expect(fixture.saveResolver.mock.calls[0]?.[0]).not.toHaveProperty("config");

    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("radio", { name: "Decisions" }).click();
    await expect.element(page.getByRole("textbox", { name: "Model" })).toHaveValue("gpt-6-luna");
    await page.getByRole("button", { name: "Save resolver" }).click();
    await vi.waitFor(() => expect(fixture.saveResolver).toHaveBeenCalledTimes(2));
    expect(fixture.saveResolver.mock.calls[1]?.[0].config).toEqual({
      kind: "openai",
      api: "decisions",
      model: "gpt-6-luna",
      pricePerMInput: 1,
      pricePerMOutput: 2,
    });
  });

  it("offers Experiential Labs for Jev and prefilled Clef", async () => {
    await renderPanel();
    await page.getByRole("textbox", { name: "Name" }).fill("Jev on Experiential");
    await page.getByRole("radio", { name: "Experiential Labs" }).click();
    await expect.element(page.getByRole("textbox", { name: "Model" })).toHaveValue("jev-latest");
    await page.getByLabelText("API key").fill(FAKE_KEY);
    await page.getByRole("textbox", { name: "Monthly cap" }).fill("5");
    await page.getByRole("button", { name: "Save resolver" }).click();
    await vi.waitFor(() => expect(fixture.saveResolver).toHaveBeenCalledTimes(1));
    expect(fixture.saveResolver.mock.calls[0]?.[0].config).toEqual({
      kind: "jev",
      via: "experiential",
      model: "jev-latest",
    });

    await page.getByRole("textbox", { name: "Name" }).fill("");
    await page.getByRole("combobox", { name: "Type" }).click();
    await page.getByRole("option", { name: "Clef (Experiential Labs)" }).click();
    await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("Clef");
    await expect.element(page.getByRole("radio", { name: "Experiential Labs" })).toBeChecked();
    await expect.element(page.getByRole("textbox", { name: "Model" })).toHaveValue("clef");
    await page.getByLabelText("API key").fill(FAKE_KEY);
    await page.getByRole("button", { name: "Save resolver" }).click();
    await vi.waitFor(() => expect(fixture.saveResolver).toHaveBeenCalledTimes(2));
    expect(fixture.saveResolver.mock.calls[1]?.[0]).toMatchObject({
      name: "Clef",
      config: { kind: "jev", via: "experiential", model: "clef" },
      secret: FAKE_KEY,
    });
    await expect
      .element(page.getByTestId("decision-resolver-r-2"))
      .toHaveTextContent("Clef (Experiential Labs)");
  });

  it("shows the generated custom-http secret once", async () => {
    await renderPanel();
    await page.getByRole("textbox", { name: "Name" }).fill("My webhook");
    await page.getByRole("combobox", { name: "Type" }).click();
    await page.getByRole("option", { name: "Custom HTTP" }).click();
    await expect.element(page.getByLabelText("API key")).not.toBeInTheDocument();
    await page
      .getByRole("textbox", { name: "Endpoint URL" })
      .fill("https://hooks.example.test/decide");
    await page.getByRole("button", { name: "Save resolver" }).click();

    await expect
      .element(page.getByTestId("decision-generated-secret"))
      .toHaveTextContent(FAKE_HMAC);
    expect(fixture.saveResolver.mock.calls[0]?.[0]).not.toHaveProperty("secret");
    await page.getByRole("button", { name: "Done" }).click();
    await expect.element(page.getByTestId("decision-generated-secret")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(FAKE_HMAC);
  });

  it("saves the owner's card thread for bot decisions on a human resolver (DEC-21)", async () => {
    await renderPanel();
    await page.getByRole("textbox", { name: "Name" }).fill("Owner");
    await page.getByRole("combobox", { name: "Type" }).click();
    await page.getByRole("option", { name: "Human" }).click();
    await page.getByRole("switch", { name: "Bound bots" }).click();
    await page.getByRole("combobox", { name: "Card thread for bot decisions: Alpha" }).click();
    // Archived threads and other projects' threads are not offered.
    await expect.element(page.getByRole("option", { name: "Old desk" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: "Beta chat" })).not.toBeInTheDocument();
    await page.getByRole("option", { name: "Release desk" }).click();
    // Every project offers a card thread.
    await expect
      .element(page.getByRole("combobox", { name: "Card thread for bot decisions: Beta app" }))
      .toBeVisible();
    await page.getByRole("button", { name: "Save resolver" }).click();

    await expect.poll(() => fixture.saveResolver.mock.calls.length).toBe(1);
    const input = fixture.saveResolver.mock.calls[0]?.[0] as DecisionsSaveResolverInput;
    expect(input.config).toEqual({
      kind: "human",
      botCardThreads: [{ projectId: "project-a", threadId: "thread-a1" }],
    });
    expect(input.grant?.bots).toBe("bound");
  });

  describe("default resolver", () => {
    const addResolvers = () => {
      for (const name of ["Jev judge", "Backup judge"]) {
        fakeSave({
          name,
          config: { kind: "jev", via: "typesafe", model: "jev-latest" },
          secret: FAKE_KEY,
        });
      }
    };

    it("offers no default choice with a single resolver", async () => {
      addResolvers();
      fixture.resolvers = fixture.resolvers.slice(0, 1);
      await renderPanel();
      await expect.element(page.getByTestId("decision-resolver-r-1")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Make default" }))
        .not.toBeInTheDocument();
    });

    it("marks the default resolver and lets the owner move or clear it", async () => {
      addResolvers();
      fixture.defaultResolverId = "r-1";
      await renderPanel();
      const first = page.getByTestId("decision-resolver-r-1");
      const second = page.getByTestId("decision-resolver-r-2");
      await expect.element(first).toHaveTextContent("Default");
      await expect.element(second).not.toHaveTextContent("Default");

      await page.getByRole("button", { name: "Make default" }).click();
      expect(fixture.updateSettings).toHaveBeenLastCalledWith({ decisionDefaultResolverId: "r-2" });
      await page.getByRole("button", { name: "Clear default" }).click();
      expect(fixture.updateSettings).toHaveBeenLastCalledWith({ decisionDefaultResolverId: "" });
    });

    it("ignores a stale default that no longer exists", async () => {
      addResolvers();
      fixture.defaultResolverId = "r-gone";
      await renderPanel();
      await expect.element(page.getByTestId("decision-resolver-r-1")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Clear default" }))
        .not.toBeInTheDocument();
      expect(page.getByRole("button", { name: "Make default" }).elements()).toHaveLength(2);
    });

    it("clears the default when its resolver is removed", async () => {
      addResolvers();
      fixture.defaultResolverId = "r-1";
      await renderPanel();
      await page.getByRole("button", { name: "Remove" }).first().click();
      await vi.waitFor(() => expect(fixture.removeResolver).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(fixture.updateSettings).toHaveBeenLastCalledWith({ decisionDefaultResolverId: "" }),
      );
    });
  });
});
