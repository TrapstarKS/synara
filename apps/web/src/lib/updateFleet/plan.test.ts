import type { MaintenanceInventory } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { excludeFleetMachines, type FleetMachine, planFleetUpdate } from "./plan";

type Update = NonNullable<MaintenanceInventory["desktopUpdate"]>;

function update(overrides: Partial<Update> = {}): Update {
  return {
    enabled: true,
    status: "available",
    currentVersion: "1.0.0",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "1.0.1",
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    installFailureCount: 0,
    flavor: "production",
    releaseUrl: null,
    ...overrides,
  };
}

function inventory(overrides: Partial<MaintenanceInventory> = {}): MaintenanceInventory {
  return {
    flavor: "production",
    appVersion: "1.0.0",
    platform: "darwin",
    updateCapability: "desktop-ipc",
    desktopUpdate: update(),
    activeThreadCount: 0,
    providers: [],
    updating: false,
    ...overrides,
  };
}

function machine(
  id: string,
  inv?: Partial<MaintenanceInventory>,
  extra: Partial<FleetMachine> = {},
) {
  return {
    id,
    label: id,
    reachability: "online",
    inventory: inventory(inv),
    ...extra,
  } as FleetMachine;
}

const current = { desktopUpdate: update({ status: "up-to-date", availableVersion: null }) };
const local = machine("local", current);

function skipReason(target: FleetMachine, from: FleetMachine = local) {
  const plan = planFleetUpdate({ local: from, machines: [target] });
  return plan.skipped.find((entry) => entry.machine.id === target.id)?.reason;
}

describe("planFleetUpdate skip reasons", () => {
  it.each([
    ["offline", { id: "m", label: "m", reachability: "offline" } as FleetMachine],
    ["no-permission", { id: "m", label: "m", reachability: "no-permission" } as FleetMachine],
    ["hub-only", { id: "m", label: "m", reachability: "hub-only" } as FleetMachine],
    ["other-channel", machine("m", { flavor: "beta", desktopUpdate: update({ flavor: "beta" }) })],
    ["unsupported", machine("m", { updateCapability: "none", desktopUpdate: null })],
    ["unsupported", machine("m", { updateCapability: "manual" })],
    ["already-updating", machine("m", { updating: true })],
    ["not-applied", machine("m", { notAppliedVersion: "1.0.1" })],
  ] as const)("%s", (reason, target) => {
    expect(skipReason(target)).toBe(reason);
  });

  it("never offers a Beta target to a Stable machine", () => {
    const beta = update({ availableVersion: "1.0.1-beta.1" });
    expect(skipReason(machine("m", { desktopUpdate: beta }))).toBe("other-channel");
    expect(skipReason(machine("m", { desktopUpdate: update({ flavor: "beta" }) }))).toBe(
      "other-channel",
    );
    // A Beta caller only plans Beta machines on the Beta lane.
    const betaLocal = machine("local", { flavor: "beta", ...current });
    const betaTarget = machine("m", {
      flavor: "beta",
      desktopUpdate: update({ flavor: "beta", availableVersion: "1.0.1-beta.2" }),
    });
    expect(planFleetUpdate({ local: betaLocal, machines: [betaTarget] }).rows).toHaveLength(1);
    expect(skipReason(machine("m"), betaLocal)).toBe("other-channel");
  });

  it("keeps a provider-only row when the app itself cannot update", () => {
    const provider = {
      provider: "codex",
      instanceId: "codex",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      oneClick: true,
    } as MaintenanceInventory["providers"][number];
    const plan = planFleetUpdate({
      local,
      machines: [machine("m", { updateCapability: "manual", providers: [provider] })],
    });
    expect(plan.rows[0]).toMatchObject({ appTargetVersion: null, restarts: false });
    expect(plan.providerUpdateCount).toBe(1);
    expect(plan.restartingMachines).toBe(0);
  });
});

describe("planFleetUpdate rows", () => {
  it("omits machines already on target with no pending provider", () => {
    const manual = {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      oneClick: false,
    } as MaintenanceInventory["providers"][number];
    const plan = planFleetUpdate({
      local,
      machines: [machine("m", { ...current, providers: [manual] })],
    });
    expect(plan.rows).toEqual([]);
    expect(plan.skipped).toEqual([]);
  });

  it("puts the local row last with restartsLast and counts threads only on restarting machines", () => {
    const plan = planFleetUpdate({
      local: machine("local", { activeThreadCount: 2, continuesThreads: true }),
      machines: [
        machine("local", { activeThreadCount: 99 }),
        machine("a", { activeThreadCount: 3 }),
        machine("b", { ...current, activeThreadCount: 7 }),
        machine("c", { updating: true, activeThreadCount: 5 }),
      ],
    });
    expect(plan.rows.map((row) => [row.machine.id, row.restartsLast])).toEqual([
      ["a", false],
      ["local", true],
    ]);
    expect(plan.restartingMachines).toBe(2);
    expect(plan.runningThreads).toBe(5);
    expect(plan.resumableThreads).toBe(2);
  });
});

describe("planFleetUpdate Stable/Beta isolation (D-111)", () => {
  const pending = {
    provider: "codex",
    instanceId: "codex",
    currentVersion: "0.1.0",
    latestVersion: "0.2.0",
    oneClick: true,
  } as MaintenanceInventory["providers"][number];
  const onLane = (flavor: "beta" | "remote") =>
    machine(flavor, {
      flavor,
      activeThreadCount: 4,
      providers: [pending],
      desktopUpdate: update({ flavor, availableVersion: `1.0.1-${flavor}.1` }),
    });

  it("skips every other-flavor machine as other-channel, providers and threads included", () => {
    const plan = planFleetUpdate({ local, machines: [onLane("beta"), onLane("remote")] });
    expect(plan.rows).toEqual([]);
    expect(plan.skipped.map((entry) => [entry.machine.id, entry.reason])).toEqual([
      ["beta", "other-channel"],
      ["remote", "other-channel"],
    ]);
    expect(plan).toMatchObject({
      restartingMachines: 0,
      runningThreads: 0,
      providerUpdateCount: 0,
    });
  });

  it("never offers a Stable payload to a Beta machine on the Beta lane", () => {
    const betaLocal = machine("local", { flavor: "beta", ...current });
    // A Beta feed that fell back to latest-*.yml reports a stable version.
    const fellBack = machine("m", {
      flavor: "beta",
      desktopUpdate: update({ flavor: "beta", availableVersion: "1.0.1" }),
    });
    expect(skipReason(fellBack, betaLocal)).toBe("other-channel");
    expect(skipReason(machine("m", { activeThreadCount: 2 }), betaLocal)).toBe("other-channel");
    expect(skipReason(onLane("remote"), betaLocal)).toBe("other-channel");
  });

  it("plans nothing when the caller's own flavor is unknown", () => {
    const unknownLocal = { id: "local", label: "local", reachability: "online" } as FleetMachine;
    const plan = planFleetUpdate({ local: unknownLocal, machines: [machine("m")] });
    expect(plan.rows).toEqual([]);
    expect(plan.skipped.map((entry) => entry.reason)).toEqual(["unsupported", "unsupported"]);
  });
});

describe("excludeFleetMachines", () => {
  const busy = machine("pc", { activeThreadCount: 3, continuesThreads: true });
  const mini = machine("mini", { activeThreadCount: 2 });
  const self = machine("local", { activeThreadCount: 1 });
  const full = planFleetUpdate({ local: self, machines: [busy, mini] });

  it("returns the same plan when nothing is left out", () => {
    expect(excludeFleetMachines(full, new Set())).toBe(full);
  });

  it("drops the unchecked rows, keeps this app last and recomputes the totals", () => {
    expect(full.runningThreads).toBe(6);
    const plan = excludeFleetMachines(full, new Set(["pc"]));
    expect(plan.rows.map((row) => row.machine.id)).toEqual(["mini", "local"]);
    expect(plan.rows.at(-1)?.restartsLast).toBe(true);
    expect(plan).toMatchObject({
      restartingMachines: 2,
      runningThreads: 3,
      resumableThreads: 0,
      skipped: full.skipped,
    });
  });
});
