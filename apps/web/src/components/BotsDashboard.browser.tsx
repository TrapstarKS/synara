import "../index.css";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  url: "https://workspace.example",
  openExternal: vi.fn(async (_url: string) => {}),
}));

vi.mock("~/env", () => ({ isElectron: true }));
vi.mock("~/appSettings", () => ({
  useAppSettings: () => ({
    settings: { hostedWorkspaceUrl: harness.url, hostedWorkspaceNotifications: false },
    updateSettings: vi.fn(),
  }),
}));
vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({
    shell: { openExternal: harness.openExternal },
    server: {
      listMcpConnectors: async () => [],
      getAuthSession: async () => ({ authenticated: true, role: "owner" }),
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
vi.mock("./HostedWorkspaceSettings", () => ({
  HostedWorkspaceSettingsContent: () => <div data-testid="workspace-settings">Workspace setup</div>,
}));

import { BotsDashboard } from "./BotsDashboard";

let mounted: Awaited<ReturnType<typeof render>> | null = null;
async function mount() {
  mounted = await render(<BotsDashboard />);
  return mounted;
}

describe("hosted workspace entry", () => {
  beforeEach(() => {
    harness.url = "https://workspace.example";
    harness.openExternal.mockClear();
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
  });

  it("offers the hosted workspace without native bot creation or coordinator controls", async () => {
    await mount();
    await expect.element(page.getByTestId("workspace-settings")).toBeVisible();
    expect(page.getByRole("button", { name: "Create bot" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Open bot" }).elements()).toHaveLength(0);
    expect(page.getByText("Your coordinators, ready to work").elements()).toHaveLength(0);
    expect(harness.openExternal).not.toHaveBeenCalled();
  });

  it("renders setup without mounting an embedded workspace", async () => {
    await mount();
    await expect.element(page.getByTestId("workspace-settings")).toBeVisible();
    expect(document.querySelector("webview, iframe")).toBeNull();
  });
});
