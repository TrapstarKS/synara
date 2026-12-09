import {
  WS_METHODS,
  type EnvironmentId,
  type MaintenanceInventory,
  type RemoteComputerDirectory,
} from "@synara/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PeerEnvironment } from "../peers/environmentRegistry";
import { planFleetUpdate } from "./plan";
import {
  collectFleetSources,
  hubOnlyMachines,
  type FleetPeerApi,
  type FleetSourceDeps,
  type FleetSourcesSnapshot,
} from "./sources";

function inventory(overrides: Partial<MaintenanceInventory> = {}): MaintenanceInventory {
  return {
    flavor: "production",
    appVersion: "1.0.0",
    platform: "darwin",
    updateCapability: "desktop-ipc",
    desktopUpdate: null,
    activeThreadCount: 0,
    providers: [],
    updating: false,
    ...overrides,
  };
}

function peer(id: string, overrides: Partial<PeerEnvironment> = {}): PeerEnvironment {
  return {
    ref: { environmentId: `env-${id}` as EnvironmentId },
    peerId: `peer-${id}`,
    name: `Computer ${id}`,
    os: "darwin",
    route: "tailnet",
    state: "online",
    lastSeenAt: null,
    ...overrides,
  };
}

function api(handler: (method: string) => Promise<unknown>): FleetPeerApi & {
  calls: string[];
  released: number;
} {
  const result = {
    calls: [] as string[],
    released: 0,
    request: ((method: string) => {
      result.calls.push(method);
      return handler(method);
    }) as FleetPeerApi["request"],
    retain: () => () => {
      result.released += 1;
    },
  };
  return result;
}

function deps(overrides: Partial<FleetSourceDeps> = {}): FleetSourceDeps {
  return {
    local: {
      id: "env-local",
      label: "This computer",
      api: api(async (method) =>
        method === WS_METHODS.serverGetMaintenanceInventory ? inventory() : undefined,
      ),
    },
    peers: [],
    peerApi: () => api(async () => inventory()),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("collectFleetSources", () => {
  it("refreshes local providers before reading the local inventory", async () => {
    const local = api(async (method) =>
      method === WS_METHODS.serverGetMaintenanceInventory ? inventory() : undefined,
    );
    const result = await collectFleetSources(
      deps({ local: { id: "env-local", label: "This computer", api: local } }),
    );
    expect(local.calls).toEqual([
      WS_METHODS.serverRefreshProviders,
      WS_METHODS.serverGetMaintenanceInventory,
    ]);
    expect(result.local).toMatchObject({ reachability: "online", inventory: inventory() });
    expect(result.pending).toEqual([]);
  });

  it("still reads the local inventory when the provider refresh fails", async () => {
    const local = api(async (method) => {
      if (method === WS_METHODS.serverRefreshProviders) throw new Error("boom");
      return inventory();
    });
    const result = await collectFleetSources(
      deps({ local: { id: "env-local", label: "This computer", api: local } }),
    );
    expect(result.local.reachability).toBe("online");
  });

  it("reads each online peer through its own relay handle and releases it", async () => {
    const peerApis = new Map<string, ReturnType<typeof api>>();
    const result = await collectFleetSources(
      deps({
        peers: [peer("a")],
        peerApi: (environmentId) => {
          const handle = api(async () => inventory({ appVersion: "0.9.0" }));
          peerApis.set(environmentId, handle);
          return handle;
        },
      }),
    );
    const handle = peerApis.get("env-a")!;
    // Peers deny server.refreshProviders, so only the inventory crosses the bridge.
    expect(handle.calls).toEqual([WS_METHODS.serverGetMaintenanceInventory]);
    expect(handle.released).toBe(1);
    expect(result.machines).toEqual([
      {
        id: "env-a",
        label: "Computer a",
        reachability: "online",
        inventory: inventory({ appVersion: "0.9.0" }),
      },
    ]);
  });

  it("marks a peer the companion reports offline without opening a relay", async () => {
    const peerApi = vi.fn(() => api(async () => inventory()));
    const result = await collectFleetSources(
      deps({ peers: [peer("a", { state: "offline" })], peerApi }),
    );
    expect(peerApi).not.toHaveBeenCalled();
    expect(result.machines[0]).toMatchObject({ id: "env-a", reachability: "offline" });
  });

  it("turns a relay error into offline and a maintenance denial into no-permission", async () => {
    const result = await collectFleetSources(
      deps({
        peers: [peer("a"), peer("b"), peer("c")],
        peerApi: (environmentId) =>
          api(async () => {
            if (environmentId === "env-a") throw new Error("socket closed");
            if (environmentId === "env-b") {
              throw new Error("This method is not available to paired computers.");
            }
            throw Object.assign(new Error("slow down"), { code: "maintenance_rate_limited" });
          }),
      }),
    );
    expect(result.machines.map((machine) => [machine.id, machine.reachability])).toEqual([
      ["env-a", "offline"],
      ["env-b", "no-permission"],
      ["env-c", "no-permission"],
    ]);
  });

  it("rejects an inventory that does not match the contract", async () => {
    const result = await collectFleetSources(
      deps({ peers: [peer("a")], peerApi: () => api(async () => ({ flavor: "production" })) }),
    );
    expect(result.machines[0]?.reachability).toBe("offline");
    expect(result.machines[0]?.inventory).toBeUndefined();
  });

  it("times a silent peer out as offline while the others report", async () => {
    vi.useFakeTimers();
    const updates: FleetSourcesSnapshot[] = [];
    const done = collectFleetSources(
      deps({
        peers: [peer("slow"), peer("fast")],
        timeoutMs: 1_000,
        peerApi: (environmentId) =>
          api(() =>
            environmentId === "env-slow" ? new Promise(() => {}) : Promise.resolve(inventory()),
          ),
      }),
      { onUpdate: (snapshot) => updates.push(snapshot) },
    );
    await vi.advanceTimersByTimeAsync(0);
    // "Checking more": the fast peer and the local app are in, the slow one is still pending.
    expect(updates.at(-1)?.pending).toEqual(["env-slow"]);
    expect(updates.at(-1)?.machines.map((machine) => machine.id)).toEqual(["env-fast"]);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await done;
    expect(result.pending).toEqual([]);
    expect(result.machines.map((machine) => [machine.id, machine.reachability])).toEqual([
      ["env-slow", "offline"],
      ["env-fast", "online"],
    ]);
  });

  it("starts with every source pending", async () => {
    const updates: FleetSourcesSnapshot[] = [];
    await collectFleetSources(deps({ peers: [peer("a")], readHubDirectory: async () => null }), {
      onUpdate: (snapshot) => updates.push(snapshot),
    });
    expect(updates[0]?.pending).toEqual(["env-local", "env-a", "hub:directory"]);
    expect(updates.at(-1)?.pending).toEqual([]);
  });

  it("lists hub hosts without Synara as hub-only and the planner skips them", async () => {
    const directory: RemoteComputerDirectory = {
      host: null,
      hosts: [
        { id: "peer-a", name: "Computer a", online: true },
        { id: "vps", name: "Hub VPS", online: true },
      ],
    };
    const result = await collectFleetSources(
      deps({ peers: [peer("a")], readHubDirectory: async () => directory }),
    );
    expect(result.machines.map((machine) => [machine.id, machine.reachability])).toEqual([
      ["env-a", "online"],
      ["hub:vps", "hub-only"],
    ]);
    const plan = planFleetUpdate({ local: result.local, machines: result.machines });
    expect(plan.skipped.map((entry) => [entry.machine.id, entry.reason])).toEqual([
      ["hub:vps", "hub-only"],
    ]);
  });

  it("ignores a failing hub directory instead of guessing hosts", async () => {
    const result = await collectFleetSources(
      deps({
        readHubDirectory: async () => {
          throw new Error("companion down");
        },
      }),
    );
    expect(result.machines).toEqual([]);
    expect(result.pending).toEqual([]);
  });

  it("maps an offline peer to an offline skip in the plan", async () => {
    const result = await collectFleetSources(deps({ peers: [peer("a", { state: "offline" })] }));
    const plan = planFleetUpdate({ local: result.local, machines: result.machines });
    expect(plan.skipped).toEqual([{ machine: result.machines[0], reason: "offline" }]);
  });
});

describe("hubOnlyMachines", () => {
  it("excludes this computer and peers matched by id or name", () => {
    const machines = hubOnlyMachines(
      {
        host: "mac",
        hosts: [
          { id: "mac", name: "Mac", online: true },
          { id: "local", name: "Companion", online: true },
          { id: "hub-id-for-a", name: "computer A ", online: true },
          { id: "box", name: "Box", online: false },
        ],
      },
      [peer("a")],
    );
    expect(machines).toEqual([{ id: "hub:box", label: "Box", reachability: "hub-only" }]);
  });
});
