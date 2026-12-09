import "../../index.css";
import type { ExternalMcpBotBinding } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  bindings: [] as unknown[],
  listExternalMcpBotBindings: vi.fn(),
  removeExternalMcpBotBinding: vi.fn(),
}));

vi.mock("~/nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/nativeApi")>()),
  ensureNativeApi: () => ({
    server: {
      listExternalMcpBotBindings: harness.listExternalMcpBotBindings,
      removeExternalMcpBotBinding: harness.removeExternalMcpBotBinding,
    },
  }),
}));

import { useStore } from "~/store";
import type { Project } from "~/types";
import { HostedBotsProjectLinks } from "./HostedBotsProjectLinks";

const off = { state: "off", expiresAt: null } as const;

function binding(
  bindingId: string,
  callerAgentId: string,
  projectId: string,
  extra: Partial<ExternalMcpBotBinding> = {},
): ExternalMcpBotBinding {
  return {
    bindingId,
    integrationId: "integration-1",
    callerOrg: "org-1",
    callerAgentId,
    agentLabel: callerAgentId,
    projectId: projectId as ExternalMcpBotBinding["projectId"],
    capabilities: [],
    writeGrants: { tasks: off, interrupt: off, automations: off, memory: off },
    runtimeCeiling: "full-access",
    envCeiling: "local",
    defaults: {},
    threadTitleTemplate: "Bot {key}",
    docPaths: [],
    ownerNotes: "",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  } as ExternalMcpBotBinding;
}

let mounted: { unmount(): void | Promise<void> } | null = null;

async function mount(onLinkProject?: () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedBotsProjectLinks agentId="bcb" {...(onLinkProject ? { onLinkProject } : {})} />
    </QueryClientProvider>,
  );
}

function row(bindingId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-binding-id='${bindingId}']`);
}

describe("HostedBotsProjectLinks", () => {
  beforeEach(() => {
    harness.bindings = [];
    harness.listExternalMcpBotBindings.mockReset();
    harness.listExternalMcpBotBindings.mockImplementation(async () => [...harness.bindings]);
    harness.removeExternalMcpBotBinding.mockReset();
    harness.removeExternalMcpBotBinding.mockImplementation(
      async ({ bindingId }: { bindingId: string }) => {
        const before = harness.bindings.length;
        harness.bindings = harness.bindings.filter(
          (entry) => (entry as ExternalMcpBotBinding).bindingId !== bindingId,
        );
        return { removed: harness.bindings.length < before };
      },
    );
    useStore.setState({
      projects: [{ id: "abc", name: "AnimeBrainrotCard", cwd: "/work/abc" } as unknown as Project],
    });
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    useStore.setState(useStore.getInitialState(), true);
    // The store persists project UI state; drop what the fixture project left behind.
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("lists only this agent's bindings with model, effort and live grants", async () => {
    const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    harness.bindings = [
      binding("b1", "bcb", "abc", {
        defaults: { model: "claude-opus-5-5", options: { effort: "high" } },
        writeGrants: {
          tasks: { state: "on", expiresAt: future },
          interrupt: { state: "on", expiresAt: past },
          automations: off,
          memory: { state: "on", expiresAt: null },
        },
      }),
      binding("b2", "radar", "abc"),
    ];
    await mount();
    await expect.element(page.getByText("AnimeBrainrotCard")).toBeVisible();
    const text = row("b1")!.textContent!;
    expect(text).toContain("claude-opus-5-5 · high");
    expect(text).toContain("Tasks until");
    expect(text).toContain("Memory");
    // An expired grant is not shown as live.
    expect(text).not.toContain("Interrupt");
    expect(row("b2")).toBeNull();
    expect(harness.listExternalMcpBotBindings).toHaveBeenCalledWith({});
  });

  it("removes a binding after confirmation, from the list and the server", async () => {
    harness.bindings = [binding("b1", "bcb", "abc"), binding("b3", "bcb", "other-project")];
    await mount();
    await expect.element(page.getByText("AnimeBrainrotCard")).toBeVisible();
    await page.getByRole("button", { name: "Remove link to AnimeBrainrotCard" }).click();
    await expect
      .element(page.getByRole("alertdialog"))
      .toHaveTextContent("Remove link to AnimeBrainrotCard?");
    // Nothing is removed before the owner confirms.
    expect(harness.removeExternalMcpBotBinding).not.toHaveBeenCalled();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
    expect(harness.removeExternalMcpBotBinding).toHaveBeenCalledWith({ bindingId: "b1" });
    await expect.poll(() => row("b1")).toBeNull();
    // Unknown project ids fall back to the id.
    expect(row("b3")!.textContent).toContain("other-project");
    expect(harness.bindings).toHaveLength(1);
  });

  it("shows the empty state and opens the link dialog only when one is supplied", async () => {
    const onLinkProject = vi.fn();
    await mount(onLinkProject);
    await expect.element(page.getByText("This agent isn't linked to a project yet.")).toBeVisible();
    await page.getByRole("button", { name: "Link project" }).click();
    expect(onLinkProject).toHaveBeenCalledTimes(1);
  });

  it("keeps Link project disabled without a dialog", async () => {
    await mount();
    await expect.element(page.getByRole("button", { name: "Link project" })).toBeDisabled();
  });

  it("shows an error with retry when the list fails", async () => {
    harness.listExternalMcpBotBindings.mockRejectedValueOnce(new Error("owner only"));
    harness.bindings = [binding("b1", "bcb", "abc")];
    await mount();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Couldn't load linked projects.");
    await page.getByRole("button", { name: "Reload" }).click();
    await expect.element(page.getByText("AnimeBrainrotCard")).toBeVisible();
  });
});
