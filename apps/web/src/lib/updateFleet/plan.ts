// Purpose: Pure planner for the fleet update dialog: which machines update, which are skipped and why.
// Layer: Web logic only. Every inventory field comes from another machine and is untrusted data:
// it can narrow what the plan offers, never widen it.
import type { MaintenanceInventory, MaintenanceInventoryProvider } from "@synara/contracts";

export type FleetMachineReachability = "online" | "offline" | "no-permission" | "hub-only";

export interface FleetMachine {
  readonly id: string;
  readonly label: string;
  readonly reachability: FleetMachineReachability;
  // Absent when the machine could not be read (offline, no grant, hub-only host).
  readonly inventory?: MaintenanceInventory;
}

export type FleetSkipReason =
  | "offline"
  | "other-channel"
  | "unsupported"
  | "no-permission"
  | "already-updating"
  | "not-applied"
  | "hub-only";

export interface FleetPlanRow {
  readonly machine: FleetMachine;
  readonly isLocal: boolean;
  // Version this machine resolved in its own feed (D-111); null when only providers update.
  readonly appTargetVersion: string | null;
  readonly providers: readonly MaintenanceInventoryProvider[];
  readonly restarts: boolean;
  readonly restartsLast: boolean;
}

export interface FleetPlan {
  readonly rows: readonly FleetPlanRow[];
  readonly skipped: readonly { readonly machine: FleetMachine; readonly reason: FleetSkipReason }[];
  readonly restartingMachines: number;
  readonly runningThreads: number;
  readonly resumableThreads: number;
  readonly providerUpdateCount: number;
}

type Flavor = MaintenanceInventory["flavor"];

// Mirrors isUpdateVersionAllowedForFlavor (apps/desktop/src/updateState.ts), which web cannot import.
// Fails closed: production only takes stable versions, beta/remote only their own prerelease lane.
function isVersionOnLane(version: string, flavor: Flavor): boolean {
  const prerelease = /^v?\d+\.\d+\.\d+(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    version.trim(),
  );
  if (!prerelease) return flavor === "canary" || flavor === "cua";
  const tag = prerelease[1] ?? null;
  if (flavor === "production") return tag === null;
  if (flavor === "beta" || flavor === "remote") {
    return tag === flavor || (tag?.startsWith(`${flavor}.`) ?? false);
  }
  return true;
}

function appTargetVersion(inventory: MaintenanceInventory): string | null {
  const update = inventory.desktopUpdate;
  if (!update) return null;
  if (
    update.status !== "available" &&
    update.status !== "downloading" &&
    update.status !== "downloaded"
  ) {
    return null;
  }
  const target = update.downloadedVersion ?? update.availableVersion;
  return target && target !== inventory.appVersion ? target : null;
}

function pendingProviders(inventory: MaintenanceInventory): MaintenanceInventoryProvider[] {
  return inventory.providers.filter(
    (provider) =>
      provider.oneClick &&
      provider.latestVersion !== null &&
      provider.latestVersion !== provider.currentVersion,
  );
}

type Classified = { reason: FleetSkipReason } | { row: Omit<FleetPlanRow, "restartsLast"> } | null;

function classify(machine: FleetMachine, flavor: Flavor, isLocal: boolean): Classified {
  if (machine.reachability !== "online") return { reason: machine.reachability };
  const inventory = machine.inventory;
  if (!inventory) return { reason: "offline" };
  if (inventory.flavor !== flavor) return { reason: "other-channel" };
  if (inventory.updating) return { reason: "already-updating" };

  const providers = pendingProviders(inventory);
  let target = appTargetVersion(inventory);
  if (target !== null) {
    if (inventory.desktopUpdate?.flavor !== flavor || !isVersionOnLane(target, flavor)) {
      return { reason: "other-channel" };
    }
    if (inventory.updateCapability !== "desktop-ipc") {
      target = null;
      if (providers.length === 0) return { reason: "unsupported" };
    } else if (target === inventory.notAppliedVersion) {
      // The last install of this exact version did not stick and no newer release replaced it.
      target = null;
      if (providers.length === 0) return { reason: "not-applied" };
    }
  } else if (inventory.updateCapability === "none" && providers.length === 0) {
    return { reason: "unsupported" };
  }

  if (target === null && providers.length === 0) return null; // Already current: not listed.
  return {
    row: { machine, isLocal, appTargetVersion: target, providers, restarts: target !== null },
  };
}

export function planFleetUpdate(input: {
  readonly local: FleetMachine;
  readonly machines: readonly FleetMachine[];
}): FleetPlan {
  // The caller's own flavor is the only lane anything may update to (D-111, DEV-32).
  const flavor = input.local.inventory?.flavor;
  const rows: FleetPlanRow[] = [];
  const skipped: { machine: FleetMachine; reason: FleetSkipReason }[] = [];
  let localRow: FleetPlanRow | null = null;

  const entries = [
    ...input.machines
      .filter((machine) => machine.id !== input.local.id)
      .map((m) => [m, false] as const),
    [input.local, true] as const,
  ];
  for (const [machine, isLocal] of entries) {
    const result = flavor ? classify(machine, flavor, isLocal) : { reason: "unsupported" as const };
    if (result === null) continue;
    if ("reason" in result) {
      skipped.push({ machine, reason: result.reason });
    } else if (isLocal) {
      localRow = { ...result.row, restartsLast: true };
    } else {
      rows.push({ ...result.row, restartsLast: false });
    }
  }
  if (localRow) rows.push(localRow);
  return { rows, skipped, ...summarizeFleetRows(rows) };
}

type FleetPlanTotals = Omit<FleetPlan, "rows" | "skipped">;

function summarizeFleetRows(rows: readonly FleetPlanRow[]): FleetPlanTotals {
  let restartingMachines = 0;
  let runningThreads = 0;
  let resumableThreads = 0;
  let providerUpdateCount = 0;
  for (const row of rows) {
    providerUpdateCount += row.providers.length;
    if (!row.restarts) continue;
    const active = row.machine.inventory?.activeThreadCount ?? 0;
    restartingMachines += 1;
    runningThreads += active;
    if (row.machine.inventory?.continuesThreads) resumableThreads += active;
  }
  return { restartingMachines, runningThreads, resumableThreads, providerUpdateCount };
}

/**
 * The plan without the rows the owner left out in the dialog (UPD-36, D-113), with its totals
 * recomputed. The order is kept, so this app still restarts last.
 */
export function excludeFleetMachines(plan: FleetPlan, excluded: ReadonlySet<string>): FleetPlan {
  if (excluded.size === 0) return plan;
  const rows = plan.rows.filter((row) => !excluded.has(row.machine.id));
  return { rows, skipped: plan.skipped, ...summarizeFleetRows(rows) };
}
