import "../index.css";
import { DEFAULT_SERVER_SETTINGS_VIEW } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
const harness = vi.hoisted(() => ({ open: vi.fn(async (_url: string) => {}), read: vi.fn() }));
vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({
    shell: { openExternal: harness.open },
    server: { readHostedWorkspace: harness.read },
  }),
}));
import { APP_SETTINGS_STORAGE_KEY } from "~/appSettingsStorage";
import { serverQueryKeys } from "~/lib/serverReactQuery";
import { MCP_CONNECTORS_QUERY_KEY } from "~/lib/mcpConnectorsReactQuery";
import { HostedWorkspaceOverview } from "./HostedWorkspaceOverview";
let mounted: { unmount(): void | Promise<void> } | null = null;
async function mount(remote = false) {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client.setQueryData(serverQueryKeys.settings(), {
    ...DEFAULT_SERVER_SETTINGS_VIEW,
    ...(remote ? { hostedWorkspaceUrl: "https://workspace.example" } : {}),
  });
  client.setQueryData(MCP_CONNECTORS_QUERY_KEY, [
    {
      connectorId: "test",
      transport: "http",
      url: remote ? "https://workspace.example" : "https://workspace.example/mcp",
      status: "connected",
    },
  ]);
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedWorkspaceOverview />
    </QueryClientProvider>,
  );
}
describe("HostedWorkspaceOverview", () => {
  beforeEach(() => {
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ hostedWorkspaceUrl: "https://workspace.example/" }),
    );
    localStorage.setItem("synara:server-settings-migrated:v1", "1");
    harness.open.mockClear();
    harness.read.mockReset();
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
    localStorage.removeItem("synara:server-settings-migrated:v1");
  });
  it.each([false, true])("opens the exact agent conversation with remote=%s", async (remote) => {
    harness.read.mockResolvedValue({
      agents: [{ id: "lodi", name: "Lodi", handle: "lodi", role: "Helper", canMessage: true }],
      channels: [
        {
          id: "general",
          name: "general",
          member: true,
          url: "https://workspace.example/org/org-1/c/general",
        },
      ],
      tasks: [
        {
          id: "task",
          agentName: "Lodi",
          status: "done",
          url: "https://workspace.example/org/org-1/threads/task",
          createdAt: "",
        },
      ],
    });
    if (remote) localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
    await mount(remote);
    await expect
      .element(page.getByRole("heading", { name: "Agents", exact: true }))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Lodi Helper" }).click();
    expect(harness.open).toHaveBeenCalledWith("https://workspace.example/org/org-1/dm/agent/lodi");
    await page.getByRole("button", { name: "#general" }).click();
    expect(harness.open).toHaveBeenCalledWith("https://workspace.example/org/org-1/c/general");
    expect(harness.read).toHaveBeenCalledTimes(1);
  });
  it("reports failed access without rendering a broken list", async () => {
    harness.read.mockRejectedValue(new Error("expired"));
    await mount();
    await expect.element(page.getByRole("alert")).toBeInTheDocument();
    expect(harness.open).not.toHaveBeenCalled();
  });
});
