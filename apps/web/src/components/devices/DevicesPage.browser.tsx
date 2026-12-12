import "../../index.css";

import type {
  PeerMaintenanceAccess,
  PeerPairingRequest,
  PeersAddInput,
  PeersSetMaintenanceGrantInput,
  PeerSummary,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

// Fake companion registry behind `peers.*`: add appends, remove drops (the server
// revokes and tombstones; here the peer simply stops being listed). Accepting a
// pairing request pairs that computer; declining drops it (the companion tombstones it).
const backend = vi.hoisted(() => ({
  peers: [] as PeerSummary[],
  unavailable: false,
  confirm: true,
  added: [] as PeersAddInput[],
  removed: [] as string[],
  renamed: [] as Array<{ peerId: string; name: string }>,
  requests: [] as PeerPairingRequest[],
  decisions: [] as string[],
  computers: [] as PeerMaintenanceAccess[],
  grants: [] as PeersSetMaintenanceGrantInput[],
  agentsAllowed: [] as Array<{ peerId: string; allowed: boolean }>,
  failAgentsAllowed: false,
  hubBridgeAvailable: false,
  hubBridge: [] as Array<{ peerId: string; enabled: boolean }>,
  // How the companion answers "pair again": it asks that computer, or it needs a new code.
  renewResult: "requested" as "requested" | "needs-code" | "fail",
  renewed: [] as string[],
  pairingLinks: 0,
}));

vi.mock("~/nativeApi", () => ({
  readNativeApi: () => undefined,
  readNativeApiServerCapability: () => false,
  ensureNativeApi: () => ({
    dialogs: { confirm: async () => backend.confirm },
    peers: {
      list: async () => ({
        peers: [...backend.peers],
        ...(backend.unavailable ? { unavailableReason: "companion-unavailable" } : {}),
        hubBridgeAvailable: backend.hubBridgeAvailable,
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
      rename: async (input: { peerId: string; name: string }) => {
        backend.renamed.push(input);
        backend.peers = backend.peers.map((entry) =>
          entry.id === input.peerId ? { ...entry, name: input.name } : entry,
        );
        return backend.peers.find((entry) => entry.id === input.peerId)!;
      },
      remove: async ({ peerId }: { peerId: string }) => {
        backend.removed.push(peerId);
        backend.peers = backend.peers.filter((peer) => peer.id !== peerId);
      },
      listRequests: async () => ({ requests: [...backend.requests] }),
      acceptRequest: async ({ requestId }: { requestId: string }) => {
        backend.decisions.push(`accept:${requestId}`);
        const request = backend.requests.find((entry) => entry.id === requestId)!;
        backend.requests = backend.requests.filter((entry) => entry.id !== requestId);
        backend.peers.push({
          id: `peer-${requestId}`,
          name: request.name,
          os: null,
          route: "tailnet",
          environmentId: null,
          state: "online",
          lastSeenAt: null,
        });
      },
      declineRequest: async ({ requestId }: { requestId: string }) => {
        backend.decisions.push(`decline:${requestId}`);
        backend.requests = backend.requests.filter((entry) => entry.id !== requestId);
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
      setAgentsAllowed: async (input: { peerId: string; allowed: boolean }) => {
        if (backend.failAgentsAllowed) throw new Error("The companion refused the command.");
        backend.agentsAllowed.push(input);
        backend.peers = backend.peers.map((peer) =>
          peer.id === input.peerId ? { ...peer, agentsAllowed: input.allowed } : peer,
        );
      },
      setHubBridge: async (input: { peerId: string; enabled: boolean }) => {
        backend.hubBridge.push(input);
        backend.peers = backend.peers.map((peer) =>
          peer.id === input.peerId ? { ...peer, hubBridge: input.enabled } : peer,
        );
      },
      renew: async ({ peerId }: { peerId: string }) => {
        backend.renewed.push(peerId);
        if (backend.renewResult === "fail") throw new Error("Unknown computer");
        return { result: backend.renewResult };
      },
      createPairingLink: async () => {
        backend.pairingLinks += 1;
        return {
          link: `https://studio.example.ts.net:8443/mobile#pair=${String(backend.pairingLinks).repeat(43)}`,
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        };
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
import { toastManager } from "../ui/toast";

const DESKTOP: PeerSummary = {
  id: "peer-1",
  name: "Studio desktop",
  os: "Windows",
  route: "hub",
  environmentId: "env-desktop" as PeerSummary["environmentId"],
  state: "offline",
  lastSeenAt: "2026-12-01T10:00:00.000Z",
};

const REQUEST: PeerPairingRequest = {
  id: "request-1",
  name: "Garage laptop",
  host: "garage.example.ts.net:8443",
  requestedAt: "2026-12-01T10:00:00.000Z",
  expiresAt: "2026-12-01T10:10:00.000Z",
  accepted: false,
};

let mounted: Awaited<ReturnType<typeof render>> | null = null;
async function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={queryClient}>
      <DevicesPage onOpenThread={() => {}} />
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
    backend.renamed = [];
    backend.requests = [];
    backend.decisions = [];
    backend.computers = [];
    backend.grants = [];
    backend.agentsAllowed = [];
    backend.failAgentsAllowed = false;
    backend.hubBridgeAvailable = false;
    backend.hubBridge = [];
    backend.renewResult = "requested";
    backend.renewed = [];
    backend.pairingLinks = 0;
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
    await expect.element(page.getByText("This computer", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Studio desktop")).toBeVisible();
    await expect.element(page.getByText(/Offline · Hub · Windows · Seen/)).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Bots", exact: true })).toBeVisible();
    await vi.waitFor(() =>
      expect(useEnvironmentRegistry.getState().peers.map((peer) => peer.peerId)).toEqual([
        "peer-1",
      ]),
    );
  });

  it("creates this computer's pairing link to paste on the other computer", async () => {
    await mount();
    await page.getByRole("button", { name: "Create link", exact: true }).click();
    const link = page.getByRole("textbox", { name: "This computer's pairing link" });
    await expect
      .element(link)
      .toHaveValue(`https://studio.example.ts.net:8443/mobile#pair=${"1".repeat(43)}`);
    await expect.element(page.getByText(/^Valid until /)).toBeVisible();
    await page.getByRole("button", { name: "New link", exact: true }).click();
    await expect
      .element(link)
      .toHaveValue(`https://studio.example.ts.net:8443/mobile#pair=${"2".repeat(43)}`);
    expect(backend.pairingLinks).toBe(2);
  });

  it("asks to pair again only when the companion says the bridge is not ready", async () => {
    backend.peers = [
      { ...DESKTOP },
      {
        ...DESKTOP,
        id: "peer-2",
        name: "Old laptop",
        environmentId: null,
        state: "online",
        bridgeReady: false,
      },
    ];
    await mount();
    await expect.element(page.getByText("Old laptop")).toBeVisible();
    // One hint, for the computer that reported `bridgeReady: false`; unknown stays silent.
    await expect
      .element(page.getByText("Pair again to see this computer's chats here"))
      .toBeVisible();
    expect(page.getByText("Pair again to see this computer's chats here").elements()).toHaveLength(
      1,
    );
    // Not contacted through a bridge it does not have.
    await vi.waitFor(() =>
      expect(useEnvironmentRegistry.getState().peers.map((peer) => peer.peerId)).toEqual([
        "peer-1",
      ]),
    );
    expect(useEnvironmentRegistry.getState().unboundPeerIds).toEqual([]);

    // The companion asks that computer to renew; the owner accepts it there.
    const toast = vi.spyOn(toastManager, "add");
    await page.getByRole("button", { name: "Pair again", exact: true }).click();
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "success",
          title: "Request sent — accept it on Old laptop",
        }),
      ),
    );
    expect(backend.renewed).toEqual(["peer-2"]);
    await expect
      .element(page.getByRole("textbox", { name: "Pairing code or link" }))
      .not.toHaveFocus();
  });

  it("leads to the pairing-code field when the computer cannot renew its pairing", async () => {
    backend.peers = [{ ...DESKTOP, environmentId: null, bridgeReady: false }];
    backend.renewResult = "needs-code";
    await mount();
    await page.getByRole("button", { name: "Pair again", exact: true }).click();
    await expect.element(page.getByRole("textbox", { name: "Pairing code or link" })).toHaveFocus();

    // A companion without renewal (or any failure) falls back to the same field.
    backend.renewResult = "fail";
    const field = page.getByRole("textbox", { name: "Pairing code or link" });
    (field.element() as HTMLElement).blur();
    const toast = vi.spyOn(toastManager, "add");
    await page.getByRole("button", { name: "Pair again", exact: true }).click();
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", description: "Unknown computer" }),
      ),
    );
    await expect.element(field).toHaveFocus();
    expect(backend.renewed).toEqual(["peer-1", "peer-1"]);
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

  it("renames a computer and shows the new name in the list", async () => {
    await mount();
    await page.getByRole("button", { name: "Rename" }).click();
    const field = page.getByRole("textbox", { name: "Rename Studio desktop" });
    await expect.element(field).toHaveValue("Studio desktop");
    await field.fill("x".repeat(41));
    await expect
      .element(page.getByRole("button", { name: "Rename", exact: true }).last())
      .toBeDisabled();
    await field.fill("  Render box ");
    await page.getByRole("button", { name: "Rename", exact: true }).last().click();
    await vi.waitFor(() =>
      expect(backend.renamed).toEqual([{ peerId: "peer-1", name: "Render box" }]),
    );
    await expect.element(page.getByText("Render box", { exact: true })).toBeVisible();
  });

  it("copies the full environment ID and offers no copy before the first connection", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    backend.peers = [
      { ...DESKTOP },
      { ...DESKTOP, id: "peer-2", name: "Laptop", environmentId: null },
    ];
    await mount();
    await expect.element(page.getByText("Laptop")).toBeVisible();
    const copy = page.getByRole("button", { name: "Copy ID" });
    await expect.element(copy).toBeVisible();
    expect(copy.all()).toHaveLength(1);
    await copy.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("env-desktop"));
  });

  it("hides the pairing requests section when nothing is pending", async () => {
    await mount();
    await expect.element(page.getByText("Studio desktop")).toBeVisible();
    await expect.element(page.getByText("Pairing requests")).not.toBeInTheDocument();
  });

  it("accepts a pending pairing request and lists the new computer", async () => {
    backend.requests = [{ ...REQUEST }];
    await mount();
    await expect.element(page.getByText("Pairing requests")).toBeVisible();
    await expect.element(page.getByText(/garage\.example\.ts\.net:8443 · Asked/)).toBeVisible();
    await page.getByRole("button", { name: "Accept" }).click();
    await vi.waitFor(() => expect(backend.decisions).toEqual(["accept:request-1"]));
    await expect.element(page.getByText("Pairing requests")).not.toBeInTheDocument();
    await expect.element(page.getByText("Garage laptop")).toBeVisible();
  });

  it("declines a pending pairing request only after confirmation", async () => {
    backend.requests = [{ ...REQUEST }];
    await mount();
    const decline = page.getByRole("button", { name: "Decline" });
    backend.confirm = false;
    await decline.click();
    expect(backend.decisions).toEqual([]);

    backend.confirm = true;
    await decline.click();
    await vi.waitFor(() => expect(backend.decisions).toEqual(["decline:request-1"]));
    await expect.element(page.getByText("Garage laptop")).not.toBeInTheDocument();
    expect(backend.peers.map((peer) => peer.id)).toEqual(["peer-1"]);
  });

  it("shows an accepted request as waiting, without actions", async () => {
    backend.requests = [{ ...REQUEST, accepted: true }];
    await mount();
    await expect.element(page.getByText(/Accepted, waiting for it to connect/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Accept" })).not.toBeInTheDocument();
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

  it("keeps agents off by default and turns the permission on and off per computer", async () => {
    await mount();
    const toggle = page.getByRole("switch", { name: "Agents may work here" });
    await expect.element(toggle).not.toBeChecked();

    await toggle.click();
    await vi.waitFor(() =>
      expect(backend.agentsAllowed).toEqual([{ peerId: "peer-1", allowed: true }]),
    );
    await expect.element(toggle).toBeChecked();

    await toggle.click();
    await vi.waitFor(() =>
      expect(backend.agentsAllowed).toEqual([
        { peerId: "peer-1", allowed: true },
        { peerId: "peer-1", allowed: false },
      ]),
    );
    await expect.element(toggle).not.toBeChecked();
  });

  it("returns the switch to the stored value when the change fails", async () => {
    backend.failAgentsAllowed = true;
    await mount();
    const toggle = page.getByRole("switch", { name: "Agents may work here" });
    const toast = vi.spyOn(toastManager, "add");
    await toggle.click();
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Couldn't change agent access" }),
      ),
    );
    await expect.element(toggle).not.toBeChecked();
  });

  it("offers the hub fallback switch, off by default, only with a configured hub", async () => {
    await mount();
    await expect.element(page.getByText("Studio desktop")).toBeVisible();
    expect(
      page
        .getByRole("switch", { name: "Reach Studio desktop through the hub if the tailnet fails" })
        .elements(),
    ).toHaveLength(0);
    await mounted?.unmount();

    backend.hubBridgeAvailable = true;
    await mount();
    const toggle = page.getByRole("switch", {
      name: "Reach Studio desktop through the hub if the tailnet fails",
    });
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    await vi.waitFor(() =>
      expect(backend.hubBridge).toEqual([{ peerId: "peer-1", enabled: true }]),
    );
    await expect.element(toggle).toBeChecked();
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
