import "../../index.css";

import type {
  PeerMaintenanceAccess,
  PeersAddInput,
  PeersSetMaintenanceGrantInput,
  PeerSummary,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

// Fake companion registry behind `peers.*`: add appends, remove drops (the server
// revokes and tombstones; here the peer simply stops being listed).
const backend = vi.hoisted(() => ({
  peers: [] as PeerSummary[],
  unavailable: false,
  confirm: true,
  added: [] as PeersAddInput[],
  removed: [] as string[],
  computers: [] as PeerMaintenanceAccess[],
  grants: [] as PeersSetMaintenanceGrantInput[],
}));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({
    dialogs: { confirm: async () => backend.confirm },
    peers: {
      list: async () => ({
        peers: [...backend.peers],
        ...(backend.unavailable ? { unavailableReason: "companion-unavailable" } : {}),
      }),
      add: async (input: PeersAddInput) => {
        backend.added.push(input);
        const peer: PeerSummary = {
          id: `peer-${backend.added.length + 1}`,
          name: "Laptop",
          os: "macOS",
          route: "tailnet",
          environmentId: null,
          state: "online",
          lastSeenAt: null,
        };
        backend.peers.push(peer);
        return peer;
      },
      remove: async ({ peerId }: { peerId: string }) => {
        backend.removed.push(peerId);
        backend.peers = backend.peers.filter((peer) => peer.id !== peerId);
      },
      maintenanceList: async () => ({ computers: [...backend.computers] }),
      setMaintenanceGrant: async (input: PeersSetMaintenanceGrantInput) => {
        backend.grants.push(input);
        backend.computers = backend.computers.map((computer) =>
          computer.sessionId === input.sessionId
            ? {
                ...computer,
                grant: input.granted
                  ? {
                      grantedAt: "2026-12-09T00:00:00.000Z",
                      expiresAt: "2027-01-08T00:00:00.000Z",
                      grantedBy: "local",
                    }
                  : null,
              }
            : computer,
        );
      },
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

import { DevicesPage, peersAddInputFromText } from "./DevicesPage";
import { resetEnvironmentRegistry, useEnvironmentRegistry } from "~/lib/peers/environmentRegistry";

const DESKTOP: PeerSummary = {
  id: "peer-1",
  name: "Studio desktop",
  os: "Windows",
  route: "hub",
  environmentId: "env-desktop" as PeerSummary["environmentId"],
  state: "offline",
  lastSeenAt: "2026-12-01T10:00:00.000Z",
};

let mounted: Awaited<ReturnType<typeof render>> | null = null;
async function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={queryClient}>
      <DevicesPage />
    </QueryClientProvider>,
  );
  return mounted;
}

describe("DevicesPage", () => {
  beforeEach(() => {
    backend.peers = [{ ...DESKTOP }];
    backend.unavailable = false;
    backend.confirm = true;
    backend.added = [];
    backend.removed = [];
    backend.computers = [];
    backend.grants = [];
    resetEnvironmentRegistry();
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    resetEnvironmentRegistry();
    vi.restoreAllMocks();
  });

  it("lists this computer and the paired peers with their state", async () => {
    await mount();
    await expect.element(page.getByText("This computer")).toBeVisible();
    await expect.element(page.getByText("Studio desktop")).toBeVisible();
    await expect.element(page.getByText(/Offline · Hub · Windows · Seen/)).toBeVisible();
    await vi.waitFor(() =>
      expect(useEnvironmentRegistry.getState().peers.map((peer) => peer.peerId)).toEqual([
        "peer-1",
      ]),
    );
  });

  it("adds a computer by pairing code and by link", async () => {
    await mount();
    const field = page.getByRole("textbox", { name: "Pairing code or link" });
    const add = page.getByRole("button", { name: "Add", exact: true });
    await expect.element(add).toBeDisabled();

    await field.fill("  123456  ");
    await add.click();
    await expect.element(page.getByText("Laptop")).toBeVisible();
    await expect.element(field).toHaveValue("");

    await field.fill("https://laptop.example/mobile#pair=fake-code");
    await add.click();
    await vi.waitFor(() =>
      expect(backend.added).toEqual([
        { code: "123456" },
        { link: "https://laptop.example/mobile#pair=fake-code" },
      ]),
    );
  });

  it("removes a computer only after confirmation", async () => {
    await mount();
    const remove = page.getByRole("button", { name: "Remove" });
    backend.confirm = false;
    await remove.click();
    expect(backend.removed).toEqual([]);

    backend.confirm = true;
    await remove.click();
    await vi.waitFor(() => expect(backend.removed).toEqual(["peer-1"]));
    await expect.element(page.getByText("Studio desktop")).not.toBeInTheDocument();
    await expect.element(page.getByText(/No other computers yet/)).toBeVisible();
  });

  it("hides the update section when no computer holds a session here", async () => {
    await mount();
    await expect.element(page.getByText("Studio desktop")).toBeVisible();
    await expect.element(page.getByText("Can update this computer")).not.toBeInTheDocument();
  });

  it("grants and revokes 'may update this computer' per computer", async () => {
    backend.computers = [{ sessionId: "bridge-1", name: "Hub PC", grant: null }];
    await mount();
    await expect.element(page.getByText("Can update this computer")).toBeVisible();
    const toggle = page.getByRole("switch", { name: "Let Hub PC update this computer" });
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByText(/^Not allowed\./)).toBeVisible();

    await toggle.click();
    await expect.element(toggle).toBeChecked();
    await expect.element(page.getByText(/^Allowed until /)).toBeVisible();

    await toggle.click();
    await expect.element(toggle).not.toBeChecked();
    expect(backend.grants).toEqual([
      { sessionId: "bridge-1", granted: true },
      { sessionId: "bridge-1", granted: false },
    ]);
  });

  it("says when the companion cannot be reached", async () => {
    backend.peers = [];
    backend.unavailable = true;
    await mount();
    await expect.element(page.getByText(/companion isn't running/)).toBeVisible();
  });

  it("parses pairing text", () => {
    expect(peersAddInputFromText("   ")).toBeNull();
    expect(peersAddInputFromText(" 98-76 ")).toEqual({ code: "98-76" });
    expect(peersAddInputFromText("synara://pair?c=1")).toEqual({ link: "synara://pair?c=1" });
  });
});
