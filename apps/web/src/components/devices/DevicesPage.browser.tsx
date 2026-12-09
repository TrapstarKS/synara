import "../../index.css";

import type { PeersAddInput, PeerSummary } from "@synara/contracts";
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
  renamed: [] as Array<{ peerId: string; name: string }>,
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
    backend.renamed = [];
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
