import "../index.css";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  pathname: "/bots",
  url: "https://workspace.example",
  openExternal: vi.fn(async (_url: string) => {}),
}));

vi.mock("~/env", () => ({ isElectron: true }));
vi.mock("@tanstack/react-router", () => ({
  useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) =>
    select({ pathname: harness.pathname }),
}));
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
vi.mock("./HostedWorkspacePanel", () => ({
  HostedWorkspacePanel: () => <div data-testid="hosted-panel">Embedded agentes.chat</div>,
}));

import { BotsDashboard } from "./BotsDashboard";
import { HostedWorkspaceSurface } from "./HostedWorkspaceSurface";
import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";

let mounted: Awaited<ReturnType<typeof render>> | null = null;
async function mount(surface = false) {
  const content = <BotsDashboard />;
  mounted = await render(
    surface ? <HostedWorkspaceSurface>{content}</HostedWorkspaceSurface> : content,
  );
  return mounted;
}

describe("hosted workspace entry", () => {
  beforeEach(() => {
    harness.pathname = "/bots";
    harness.url = "https://workspace.example";
    harness.openExternal.mockClear();
    useHostedWorkspaceStore.getState().close();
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

  it("opens the configured embedded workspace immediately on desktop", async () => {
    await mount(true);
    await expect.element(page.getByTestId("hosted-panel")).toBeVisible();
    expect(page.getByRole("button", { name: "Create bot" }).elements()).toHaveLength(0);
    expect(useHostedWorkspaceStore.getState().open).toBe(false);
  });

  it("retains address setup when no workspace is configured", async () => {
    harness.url = "";
    await mount(true);
    await expect.element(page.getByTestId("workspace-settings")).toBeVisible();
    expect(page.getByTestId("hosted-panel").elements()).toHaveLength(0);
  });

  it("keeps the embedded page mounted while other routes are visible", async () => {
    const screen = await mount(true);
    await expect.element(page.getByTestId("hosted-panel")).toBeVisible();
    harness.pathname = "/automations";
    await screen.rerender(
      <HostedWorkspaceSurface>
        <div>Other route</div>
      </HostedWorkspaceSurface>,
    );
    await expect.element(page.getByText("Other route")).toBeVisible();
    expect(page.getByTestId("hosted-panel").elements()).toHaveLength(1);
    expect(page.getByTestId("hosted-panel").element().closest("[inert]")).not.toBeNull();
  });
});
