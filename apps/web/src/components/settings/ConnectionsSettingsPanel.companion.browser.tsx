// FILE: ConnectionsSettingsPanel.companion.browser.tsx
// Purpose: Settings › Devices in a build without built-in remote access (Stable): instead of
//          an "Unavailable in this build" card it manages the companion's paired computers
//          (the same sections as the Devices page) and keeps this computer's CLI sessions.
// Layer: Browser UI test

import "../../index.css";

import type { PeerPairingRequest, PeerSummary } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

const backend = vi.hoisted(() => ({
  peers: [] as PeerSummary[],
  requests: [] as PeerPairingRequest[],
  renewed: [] as string[],
}));

vi.mock("~/hooks/useAccount", () => ({
  useAccount: () => ({ me: null, status: { state: "signed-out" } }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}));
vi.mock("~/nativeApi", () => ({
  readNativeApi: () => undefined,
  readNativeApiServerCapability: () => false,
  ensureNativeApi: () => ({
    dialogs: { confirm: async () => true },
    peers: {
      list: async () => ({ peers: [...backend.peers], hubBridgeAvailable: false }),
      listRequests: async () => ({ requests: [...backend.requests] }),
      maintenanceList: async () => ({ computers: [] }),
      renew: async ({ peerId }: { peerId: string }) => {
        backend.renewed.push(peerId);
        return { result: "requested" as const };
      },
    },
  }),
}));
vi.mock("~/lib/hosts/executionContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/hosts/executionContext")>()),
  readExecutionContext: () => ({
    controller: {
      channel: "stable",
      environmentId: "controller",
      capabilities: {
        remoteConnections: false,
        remoteUnavailableReason: "Remote access is not part of this build.",
      },
    },
    execution: { label: "This computer", environmentId: "controller" },
  }),
}));
// The CLI sessions row is local and stays as it is; only its presence matters here.
vi.mock("./ExternalCliSessionsSection", () => ({
  ExternalCliSessionsSection: () => <div data-testid="external-cli-sessions" />,
}));

import { resetEnvironmentRegistry } from "~/lib/peers/environmentRegistry";
import { ConnectionsSettingsPanel } from "./ConnectionsSettingsPanel";

const STUDIO: PeerSummary = {
  id: "peer-studio",
  name: "Studio desktop",
  os: "Windows",
  route: "tailnet",
  environmentId: null,
  state: "online",
  lastSeenAt: null,
  bridgeReady: false,
};

let mounted: Awaited<ReturnType<typeof render>> | null = null;

beforeEach(() => {
  backend.peers = [{ ...STUDIO }];
  backend.requests = [];
  backend.renewed = [];
  resetEnvironmentRegistry();
});
afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  resetEnvironmentRegistry();
  vi.restoreAllMocks();
});

async function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={queryClient}>
      <ConnectionsSettingsPanel active billingEnabled={false} />
    </QueryClientProvider>,
  );
}

describe("Connections settings without built-in remote access", () => {
  it("manages the companion's computers instead of saying the build cannot", async () => {
    backend.requests = [
      {
        id: "request-1",
        name: "Garage laptop",
        host: "garage.example.ts.net:8443",
        requestedAt: "2026-12-01T10:00:00.000Z",
        expiresAt: "2026-12-01T10:10:00.000Z",
        accepted: false,
      },
    ];
    await renderPanel();

    await expect.element(page.getByTestId("connections-companion-computers")).toBeVisible();
    await expect.element(page.getByText("Studio desktop")).toBeVisible();
    await expect.element(page.getByText("Garage laptop")).toBeVisible();
    await expect.element(page.getByRole("switch", { name: "Agents may work here" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Rename", exact: true })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Bots", exact: true })).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Pairing code or link" })).toBeVisible();
    expect(page.getByText("Unavailable in this build").elements()).toHaveLength(0);
    await expect.element(page.getByTestId("external-cli-sessions")).toBeInTheDocument();
  });

  it("asks a computer that must be paired again to renew from Settings", async () => {
    await renderPanel();
    await page.getByRole("button", { name: "Pair again", exact: true }).click();
    await vi.waitFor(() => expect(backend.renewed).toEqual(["peer-studio"]));
  });
});
