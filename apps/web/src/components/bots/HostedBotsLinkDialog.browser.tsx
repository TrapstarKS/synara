import "../../index.css";
import {
  MODEL_OPTIONS_BY_PROVIDER,
  type ExternalMcpBotBinding,
  type ExternalMcpIntegration,
  type ExternalMcpPushDestination,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  bindings: [] as unknown[],
  integrations: [] as unknown[],
  destinations: [] as unknown[],
  upsertExternalMcpBotBinding: vi.fn(),
  setExternalMcpPushDestinationBinding: vi.fn(),
}));

vi.mock("~/nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/nativeApi")>()),
  ensureNativeApi: () => ({
    server: {
      getConfig: async () => ({ cwd: "/work" }),
      listExternalMcpBotBindings: async () => [...harness.bindings],
      listExternalMcpIntegrations: async () => [...harness.integrations],
      listExternalMcpPushDestinations: async () => [...harness.destinations],
      upsertExternalMcpBotBinding: harness.upsertExternalMcpBotBinding,
      setExternalMcpPushDestinationBinding: harness.setExternalMcpPushDestinationBinding,
    },
  }),
}));
vi.mock("~/hooks/useProviderStatusesForLocalConfig", () => ({
  useProviderStatusesForLocalConfig: () => [
    {
      provider: "claudeAgent",
      driver: "claudeAgent",
      instanceId: "claudeAgent",
      status: "ready",
      available: true,
      authStatus: "authenticated",
      checkedAt: "2026-12-01T00:00:00.000Z",
    },
  ],
}));
vi.mock("~/hooks/useProviderModelCatalog", () => ({
  useProviderModelCatalog: () => ({
    modelOptionsByProvider: MODEL_OPTIONS_BY_PROVIDER,
    modelOptionsByProviderInstance: {},
    loadingModelProviders: {},
    discoveryErrorsByProvider: {},
    runtimeModelsByProvider: {},
    runtimeModelsByProviderInstance: {},
    selectedProviderModelsLoading: false,
  }),
}));

import { useStore } from "~/store";
import type { Project } from "~/types";
import { HostedBotsLinkDialog } from "./HostedBotsLinkDialog";

const off = { state: "off", expiresAt: null } as const;

const integration = {
  integrationId: "integration-1",
  name: "agentes.chat",
  audience: "synara.external-mcp",
  capabilities: ["projects:read", "tasks:create", "tasks:read", "runtime:local"],
  projectScope: "selected",
  allowedProjects: [{ projectId: "abc", title: "AnimeBrainrotCard" }],
  createdAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000Z",
  lastUsedAt: null,
  pairedAt: null,
  revokedAt: null,
  rateLimitPerMinute: 60,
  concurrencyLimit: 2,
  clientKind: "codex",
  stdio: { command: "synara", args: [] },
} as unknown as ExternalMcpIntegration;

function bcbBinding(extra: Partial<ExternalMcpBotBinding> = {}): ExternalMcpBotBinding {
  return {
    bindingId: "b-bcb",
    integrationId: "integration-1",
    callerOrg: "org-pessoal",
    callerAgentId: "bcb",
    agentLabel: "BCB",
    projectId: "abc",
    capabilities: ["projects:read", "tasks:create", "runtime:local", "runtime:full-access"],
    writeGrants: {
      tasks: { state: "on", expiresAt: null },
      interrupt: off,
      automations: off,
      memory: off,
    },
    runtimeCeiling: "full-access",
    envCeiling: "local",
    defaults: {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "claude-opus-4-6",
      options: { effort: "high" },
      environment: "local",
      runtimeMode: "full-access",
    },
    threadTitleTemplate: "Brainrot {key}",
    docPaths: ["docs/rules.md"],
    ownerNotes: "Owner notes",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  } as ExternalMcpBotBinding;
}

function destination(destinationId: string, bindingId: string | null): ExternalMcpPushDestination {
  return {
    destinationId,
    integrationId: "integration-1",
    projectIds: ["abc"],
    originFilter: "own-threads",
    status: "active",
    bindingId,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as unknown as ExternalMcpPushDestination;
}

let mounted: { unmount(): void | Promise<void> } | null = null;
const onOpenChange = vi.fn();

async function mount(binding: ExternalMcpBotBinding | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedBotsLinkDialog
        open
        onOpenChange={onOpenChange}
        agent={{ id: "bcb", name: "BCB" }}
        binding={binding}
      />
    </QueryClientProvider>,
  );
}

const dialog = () => page.getByRole("dialog");

describe("HostedBotsLinkDialog", () => {
  beforeEach(() => {
    harness.bindings = [];
    harness.integrations = [integration];
    harness.destinations = [];
    onOpenChange.mockReset();
    harness.upsertExternalMcpBotBinding.mockReset();
    harness.upsertExternalMcpBotBinding.mockImplementation(async (input: object) => ({
      bindingId: "b-bcb",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
      ...input,
    }));
    harness.setExternalMcpPushDestinationBinding.mockReset();
    harness.setExternalMcpPushDestinationBinding.mockImplementation(
      async ({ destinationId, bindingId }: { destinationId: string; bindingId: string | null }) =>
        destination(destinationId, bindingId),
    );
    useStore.setState({
      projects: [
        {
          id: "abc",
          name: "AnimeBrainrotCard",
          cwd: "/work/abc",
          kind: "project",
          defaultModelSelection: null,
        } as unknown as Project,
      ],
    });
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    useStore.setState(useStore.getInitialState(), true);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("saves an edited link with its model, effort, environment and ceilings intact", async () => {
    const saved = bcbBinding();
    harness.bindings = [saved];
    await mount(saved);
    await expect.element(dialog()).toHaveTextContent("Edit project link");
    await expect.element(dialog()).toHaveTextContent("AnimeBrainrotCard");
    // The workspace id is known from the link, so it is not asked for.
    await expect.element(dialog().getByText("Workspace ID")).not.toBeInTheDocument();

    await dialog().getByRole("button", { name: "Save" }).click();
    await expect.poll(() => harness.upsertExternalMcpBotBinding.mock.calls.length).toBe(1);
    const { bindingId, createdAt: _c, updatedAt: _u, ...editable } = saved;
    expect(harness.upsertExternalMcpBotBinding).toHaveBeenCalledWith({
      bindingId,
      ...editable,
      capabilities: ["projects:read", "runtime:full-access", "runtime:local", "tasks:create"],
    });
    // The route did not change, so no destination is touched.
    expect(harness.setExternalMcpPushDestinationBinding).not.toHaveBeenCalled();
    await expect.poll(() => onOpenChange.mock.lastCall?.[0]).toBe(false);
  });

  it("routes the chosen event destination to the link and releases nothing else", async () => {
    const saved = bcbBinding();
    harness.bindings = [saved];
    harness.destinations = [destination("d-integration", null)];
    await mount(saved);
    const pushSelect = dialog().getByRole("combobox", { name: "Event destination" });
    await expect.element(pushSelect).toHaveTextContent("Connection default");
    await pushSelect.click();
    await page.getByRole("option", { name: "AnimeBrainrotCard" }).click();
    await dialog().getByRole("button", { name: "Save" }).click();
    await expect
      .poll(() => harness.setExternalMcpPushDestinationBinding.mock.calls)
      .toEqual([[{ destinationId: "d-integration", bindingId: "b-bcb" }]]);
  });

  it("releases the previous destination when the link goes back to the connection default", async () => {
    const saved = bcbBinding();
    harness.bindings = [saved];
    harness.destinations = [destination("d-bcb", "b-bcb")];
    await mount(saved);
    const pushSelect = dialog().getByRole("combobox", { name: "Event destination" });
    await expect.element(pushSelect).toHaveTextContent("AnimeBrainrotCard");
    await pushSelect.click();
    await page.getByRole("option", { name: "Connection default" }).click();
    await dialog().getByRole("button", { name: "Save" }).click();
    await expect
      .poll(() => harness.setExternalMcpPushDestinationBinding.mock.calls)
      .toEqual([[{ destinationId: "d-bcb", bindingId: null }]]);
  });

  it("asks for the workspace id and a project before a new link can be saved", async () => {
    await mount(null);
    await expect.element(dialog()).toHaveTextContent("Link project");
    await expect.element(dialog().getByText("Workspace ID")).toBeVisible();
    await expect.element(dialog().getByRole("button", { name: "Save" })).toBeDisabled();
    expect(harness.upsertExternalMcpBotBinding).not.toHaveBeenCalled();
  });

  it("shows the server's refusal and keeps the dialog open", async () => {
    const saved = bcbBinding();
    harness.bindings = [saved];
    harness.upsertExternalMcpBotBinding.mockImplementation(async () => {
      throw new Error("The default runtime mode exceeds the runtime ceiling.");
    });
    await mount(saved);
    await dialog().getByRole("button", { name: "Save" }).click();
    await expect
      .element(dialog().getByRole("alert"))
      .toHaveTextContent("The default runtime mode exceeds the runtime ceiling.");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
