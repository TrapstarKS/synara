import "../../index.css";
import { DEFAULT_SERVER_SETTINGS_VIEW } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  type AnyRoute,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  type RouteComponent,
  RouterProvider,
} from "@tanstack/react-router";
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
      // Sections covered by their own browser tests (BOT-67, BOT-109).
      listExternalMcpPushDestinations: async () => [],
      listExternalMcpIntegrations: async () => [],
      listExternalMcpBotBindings: async () => [],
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
vi.mock("~/components/HostedWorkspaceSettings", () => ({
  HostedWorkspaceSettingsContent: () => <div data-testid="workspace-settings">Workspace setup</div>,
}));

import { APP_SETTINGS_STORAGE_KEY } from "~/appSettingsStorage";
import { HostedWorkspaceIntegration } from "~/components/HostedWorkspaceIntegration";
import { MCP_CONNECTORS_QUERY_KEY } from "~/lib/mcpConnectorsReactQuery";
import { serverQueryKeys } from "~/lib/serverReactQuery";
import { Route as botsRoute } from "~/routes/_chat.bots";

const WORKSPACE = "https://workspace.example";
const MIGRATED_KEY = "synara:server-settings-migrated:v1";
const overview = {
  untrusted: true,
  agents: [
    { id: "lodi", name: "Lodi", handle: "lodi", role: "Helper", canMessage: true },
    { id: "rex", name: "Rex", handle: "rex", role: "Reviewer", canMessage: false },
  ],
  channels: [],
  tasks: [],
};

// The production `/_chat/bots` route component, mounted in a small router without the chat layout.
const BotsRouteComponent = (botsRoute as AnyRoute).options.component as RouteComponent;

type NavigateListener = (url: string) => void;
let navigateListener: NavigateListener | null = null;
let previousBridge: unknown;
let bridgeInstalled = false;
let mounted: { unmount(): void | Promise<void> } | null = null;

function installDesktopBridge() {
  previousBridge = window.desktopBridge;
  bridgeInstalled = true;
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: {
      hostedWorkspace: {
        setNotificationsEnabled: async () => {},
        getPendingNavigation: async () => null,
        acknowledgeNavigation: async () => {},
        onNavigate: (listener: NavigateListener) => {
          navigateListener = listener;
          return () => {
            navigateListener = null;
          };
        },
        onNotification: () => () => {},
      },
    },
  });
}

async function mountRouter({ initialPath = "/bots", connected = true, withBridge = false } = {}) {
  localStorage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify({ hostedWorkspaceUrl: WORKSPACE }));
  if (withBridge) installDesktopBridge();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(serverQueryKeys.settings(), {
    ...DEFAULT_SERVER_SETTINGS_VIEW,
    hostedWorkspaceUrl: WORKSPACE,
  });
  client.setQueryData(
    MCP_CONNECTORS_QUERY_KEY,
    connected
      ? [{ connectorId: "bots", transport: "http", url: `${WORKSPACE}/mcp`, status: "connected" }]
      : [],
  );
  const root = createRootRoute({
    component: () => (
      <>
        {withBridge ? <HostedWorkspaceIntegration /> : null}
        <nav>
          <Link to="/">Home</Link>
          <Link to="/bots">Bots</Link>
        </nav>
        <Outlet />
      </>
    ),
  });
  const home = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <p>Home screen</p>,
  });
  // Pathless "_chat" layout so the bots route keeps its production id `/_chat/bots`, which
  // the selected-agent hook (BOT-60) reads its `agent` search param from.
  const chat = createRoute({ getParentRoute: () => root, id: "_chat", component: Outlet });
  const bots = createRoute({
    getParentRoute: () => chat,
    path: "/bots",
    validateSearch: (botsRoute as AnyRoute).options.validateSearch,
    component: BotsRouteComponent,
  });
  const router = createRouter({
    routeTree: root.addChildren([home, chat.addChildren([bots])]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  mounted = await render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await expect.poll(() => router.state.status).toBe("idle");
  return router;
}

function overviewReads() {
  return harness.readHostedBots.mock.calls.filter(([input]) => input.view === "overview").length;
}

function expectNoEmbeddedWorkspace() {
  expect(document.querySelector("iframe, webview")).toBeNull();
  expect(document.querySelector('[data-slot^="hosted-workspace"]')).toBeNull();
}

describe("/bots route", () => {
  beforeEach(() => {
    localStorage.setItem(MIGRATED_KEY, "1");
    navigateListener = null;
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
    if (bridgeInstalled) {
      Object.defineProperty(window, "desktopBridge", { configurable: true, value: previousBridge });
      bridgeInstalled = false;
      previousBridge = undefined;
    }
    navigateListener = null;
    localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
    localStorage.removeItem(MIGRATED_KEY);
    vi.restoreAllMocks();
  });

  it("opens the native screen on a direct /bots entry without a workspace panel", async () => {
    const router = await mountRouter();
    expect(router.state.location.pathname).toBe("/bots");
    await expect.element(page.getByRole("heading", { name: "Bots", level: 1 })).toBeVisible();
    await expect.element(page.getByRole("region", { name: "Agents" })).toHaveTextContent("2");
    expect(harness.readHostedBots).toHaveBeenCalledWith({ view: "overview", connectorId: "bots" });
    expectNoEmbeddedWorkspace();
  });

  it("keeps the cached overview when leaving /bots and coming back", async () => {
    const router = await mountRouter();
    await expect.element(page.getByRole("region", { name: "Agents" })).toHaveTextContent("2");
    expect(overviewReads()).toBe(1);

    await page.getByRole("link", { name: "Home" }).click();
    await expect.element(page.getByText("Home screen")).toBeVisible();
    expect(router.state.location.pathname).toBe("/");
    expect(page.getByRole("heading", { name: "Bots", level: 1 }).elements()).toHaveLength(0);
    expectNoEmbeddedWorkspace();

    await page.getByRole("link", { name: "Bots" }).click();
    await expect.poll(() => router.state.location.pathname).toBe("/bots");
    // The cached overview renders at once, with no loading state and no second read.
    await expect.element(page.getByRole("region", { name: "Agents" })).toHaveTextContent("2");
    expect(page.getByRole("status").elements()).toHaveLength(0);
    expect(overviewReads()).toBe(1);
    expectNoEmbeddedWorkspace();
  });

  it("opens the agent detail from the list and from an ?agent= link", async () => {
    const router = await mountRouter();
    const agents = page.getByRole("region", { name: "Agents" });
    await expect.element(agents).toHaveTextContent("2");
    expect(page.getByRole("region", { name: "Lodi" }).elements()).toHaveLength(0);

    await agents.getByRole("button", { name: /Lodi/ }).click();
    await expect.poll(() => router.state.location.search).toEqual({ agent: "lodi" });
    await expect.element(page.getByRole("region", { name: "Lodi" })).toBeVisible();
    await expect
      .element(agents.getByRole("button", { name: /Lodi/ }))
      .toHaveAttribute("aria-pressed", "true");
    expectNoEmbeddedWorkspace();

    // Clicking the selected agent again closes the detail.
    await agents.getByRole("button", { name: /Lodi/ }).click();
    await expect.poll(() => router.state.location.search).toEqual({});
    expect(page.getByRole("region", { name: "Lodi" }).elements()).toHaveLength(0);

    await mounted?.unmount();
    mounted = null;
    await mountRouter({ initialPath: "/bots?agent=rex" });
    await expect.element(page.getByRole("region", { name: "Rex" })).toBeVisible();
  });

  it("routes a workspace deep link from another screen to the native /bots", async () => {
    const router = await mountRouter({ initialPath: "/", withBridge: true });
    await expect.element(page.getByText("Home screen")).toBeVisible();
    await vi.waitFor(() => expect(navigateListener).not.toBeNull());

    navigateListener!(`${WORKSPACE}/org/acme/dm/agent/lodi`);

    await expect.poll(() => router.state.location.pathname).toBe("/bots");
    await expect.element(page.getByRole("heading", { name: "Bots", level: 1 })).toBeVisible();
    await expect.element(page.getByRole("region", { name: "Agents" })).toHaveTextContent("2");
    expectNoEmbeddedWorkspace();
  });

  it("shows the no-connector state on /bots without reading the workspace", async () => {
    await mountRouter({ connected: false });
    await expect
      .element(page.getByText("Connect the workspace's MCP in Settings to see your bots here."))
      .toBeVisible();
    expect(harness.readHostedBots).not.toHaveBeenCalled();
    expectNoEmbeddedWorkspace();
    await page.getByRole("button", { name: "Open settings" }).click();
    await expect.element(page.getByTestId("workspace-settings")).toBeVisible();
  });
});
