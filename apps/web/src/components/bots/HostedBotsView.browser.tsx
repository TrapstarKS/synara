import "../../index.css";
import { DEFAULT_SERVER_SETTINGS_VIEW } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ readHostedBots: vi.fn() }));

vi.mock("~/nativeApi", async (importOriginal) => ({
  // Keep the real exports: the link dialog (BOT-110) pulls in pickers that read them.
  ...(await importOriginal<typeof import("~/nativeApi")>()),
  ensureNativeApi: () => ({
    server: {
      readHostedBots: harness.readHostedBots,
      // BOT-67 section; covered by HostedBotsDestinations.browser.tsx.
      listExternalMcpPushDestinations: async () => [],
      listExternalMcpIntegrations: async () => [],
    },
  }),
}));
vi.mock("~/components/RouteInsetSurface", () => ({
  RouteInsetSurface: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("~/components/RouteSurface", () => ({
  RouteSurface: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  RouteSurfaceHeader: ({ children }: { children: React.ReactNode }) => <header>{children}</header>,
}));
vi.mock("./useHostedBotsSelectedAgent", () => ({
  useHostedBotsSelectedAgent: () => [null, () => {}],
}));
vi.mock("~/components/HostedWorkspaceSettings", () => ({
  HostedWorkspaceSettingsContent: () => <div data-testid="workspace-settings">Workspace setup</div>,
}));

import { APP_SETTINGS_STORAGE_KEY } from "~/appSettingsStorage";
import { MCP_CONNECTORS_QUERY_KEY } from "~/lib/mcpConnectorsReactQuery";
import { serverQueryKeys } from "~/lib/serverReactQuery";
import { HostedBotsView } from "./HostedBotsView";

const WORKSPACE = "https://workspace.example";
const overview = {
  untrusted: true,
  agents: [{ id: "lodi", name: "Lodi", handle: "lodi", role: "Helper", canMessage: true }],
  channels: [],
  tasks: [],
};

let mounted: { unmount(): void | Promise<void> } | null = null;
async function mount({ url = WORKSPACE, connected = true } = {}) {
  localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ hostedWorkspaceUrl: url }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(serverQueryKeys.settings(), {
    ...DEFAULT_SERVER_SETTINGS_VIEW,
    hostedWorkspaceUrl: url,
  });
  client.setQueryData(
    MCP_CONNECTORS_QUERY_KEY,
    connected
      ? [{ connectorId: "bots", transport: "http", url: `${WORKSPACE}/mcp`, status: "connected" }]
      : [],
  );
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedBotsView />
    </QueryClientProvider>,
  );
}

describe("HostedBotsView", () => {
  beforeEach(() => {
    localStorage.setItem("synara:server-settings-migrated:v1", "1");
    harness.readHostedBots.mockReset();
    harness.readHostedBots.mockImplementation(async (input: { view: string }) =>
      input.view === "synaraThreads"
        ? { view: "synaraThreads", data: { threads: [] } }
        : { view: "overview", data: overview },
    );
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
    localStorage.removeItem("synara:server-settings-migrated:v1");
    vi.restoreAllMocks();
  });

  it("renders the native route from readHostedBots without a webview", async () => {
    await mount();
    await expect.element(page.getByRole("heading", { name: "Bots", level: 1 })).toBeVisible();
    await expect.element(page.getByRole("region", { name: "Agents" })).toHaveTextContent("Lodi");
    expect(harness.readHostedBots).toHaveBeenCalledWith({ view: "overview", connectorId: "bots" });
    expect(document.querySelector("iframe, webview")).toBeNull();
    expect(page.getByTestId("workspace-settings").elements()).toHaveLength(0);
  });

  it("keeps settings reachable from the native screen", async () => {
    await mount();
    await page.getByRole("button", { name: "Settings" }).click();
    await expect.element(page.getByTestId("workspace-settings")).toBeVisible();
    await page.getByRole("button", { name: "Back to Bots" }).click();
    await expect.element(page.getByRole("region", { name: "Agents" })).toBeVisible();
  });

  it("points to settings when no connector matches the saved workspace", async () => {
    await mount({ connected: false });
    await expect
      .element(page.getByText("Connect the workspace's MCP in Settings to see your bots here."))
      .toBeVisible();
    expect(harness.readHostedBots).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Open settings" }).click();
    await expect.element(page.getByTestId("workspace-settings")).toBeVisible();
  });

  it("opens on settings when no workspace address is saved", async () => {
    await mount({ url: "" });
    await expect.element(page.getByTestId("workspace-settings")).toBeVisible();
    expect(harness.readHostedBots).not.toHaveBeenCalled();
  });
});
