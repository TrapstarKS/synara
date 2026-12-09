// Purpose: Fleet update persistence (UPD-25). The run's result is written to localStorage right
//   before this app installs, so it survives the relaunch: the new app keeps following remotes that
//   were still `installing`, and a retry rebuilds every target from each machine's CURRENT state.
// Layer: Web logic. Storage goes through useLocalStorage helpers; effects are injected.
// Stored: machine ids, versions, phases, provider instance ids and short reason codes. No labels,
// hostnames, thread content or credentials. Everything read back is untrusted and re-validated.
import { MaintenanceInventory } from "@synara/contracts";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "~/hooks/useLocalStorage";
import { t } from "~/i18n";

import { planFleetUpdate, type FleetMachine, type FleetPlan } from "./plan";
import type {
  FleetAppRunStatus,
  FleetHandoffResult,
  FleetMachineRunState,
  FleetProviderRunStatus,
  FleetRunMode,
  FleetRunState,
} from "./run";

/** A saved result older than this is dropped on read (t3code C9). */
export const FLEET_RUN_PERSIST_TTL_MS = 10 * 60_000;
const STORAGE_KEY_PREFIX = "synara:update-fleet-run:v1";

export type FleetFlavor = MaintenanceInventory["flavor"];

/** localStorage is already per app; the flavor in the key keeps the lanes apart anyway. */
export function fleetRunStorageKey(flavor: FleetFlavor): string {
  return `${STORAGE_KEY_PREFIX}:${flavor}`;
}

// ── Stored shape ────────────────────────────────────────────────────────────

const ReasonCode = Schema.String.check(Schema.isMaxLength(64));

const PersistedAppStatus = Schema.Union([
  Schema.Struct({
    phase: Schema.Literals([
      "pending",
      "preparing",
      "prepared",
      "done",
      "not-applied",
      "blocked",
      "later",
      "cancelled",
    ]),
  }),
  Schema.Struct({
    phase: Schema.Literal("waiting-idle"),
    count: Schema.NullOr(Schema.Finite),
    since: Schema.Finite,
  }),
  Schema.Struct({
    phase: Schema.Literal("installing"),
    handoff: Schema.optionalKey(Schema.Literal("timeout")),
  }),
  Schema.Struct({ phase: Schema.Literal("failed"), reason: ReasonCode }),
]);

const PersistedProviderStatus = Schema.Literals([
  "pending",
  "running",
  "done",
  "failed",
  "cancelled",
]);

const PersistedMachine = Schema.Struct({
  machineId: Schema.String,
  isLocal: Schema.Boolean,
  /** The version this run installs on the machine; null when only providers updated. */
  expectedVersion: Schema.NullOr(Schema.String),
  app: Schema.NullOr(PersistedAppStatus),
  providers: Schema.Record(Schema.String, PersistedProviderStatus),
});

const PersistedFleetRun = Schema.Struct({
  flavor: MaintenanceInventory.fields.flavor,
  savedAt: Schema.Finite,
  mode: Schema.Literals(["when-idle", "now"]),
  machines: Schema.Array(PersistedMachine),
});

export type PersistedFleetMachine = typeof PersistedMachine.Type;
export type PersistedFleetRun = typeof PersistedFleetRun.Type;

// ── Storage ─────────────────────────────────────────────────────────────────

/** Snapshot of a run in the stored shape. `plan` supplies each machine's expected version. */
export function toPersistedFleetRun(input: {
  readonly flavor: FleetFlavor;
  readonly mode: FleetRunMode;
  readonly plan: FleetPlan;
  readonly state: FleetRunState;
  readonly now: number;
}): PersistedFleetRun {
  const expected = new Map(input.plan.rows.map((row) => [row.machine.id, row.appTargetVersion]));
  return {
    flavor: input.flavor,
    savedAt: input.now,
    mode: input.mode,
    machines: input.state.machines.map((machine) => ({
      machineId: machine.machineId,
      isLocal: machine.isLocal,
      expectedVersion: expected.get(machine.machineId) ?? null,
      app: machine.app,
      providers: { ...machine.providers },
    })),
  };
}

export function saveFleetRun(record: PersistedFleetRun): void {
  setLocalStorageItem(fleetRunStorageKey(record.flavor), record, PersistedFleetRun);
}

/**
 * The saved run for this flavor, or null. Expired, corrupt or other-flavor data is removed:
 * a stale result never resurfaces and a bad entry never breaks the update surfaces.
 */
export function loadFleetRun(flavor: FleetFlavor, now: number): PersistedFleetRun | null {
  const key = fleetRunStorageKey(flavor);
  let record: PersistedFleetRun | null;
  try {
    record = getLocalStorageItem(key, PersistedFleetRun);
  } catch {
    removeLocalStorageItem(key);
    return null;
  }
  if (record === null) return null;
  const age = now - record.savedAt;
  if (record.flavor !== flavor || age < 0 || age >= FLEET_RUN_PERSIST_TTL_MS) {
    removeLocalStorageItem(key);
    return null;
  }
  return record;
}

export function clearFleetRun(flavor: FleetFlavor): void {
  removeLocalStorageItem(fleetRunStorageKey(flavor));
}

/** Back to the runner's state shape, for showing the saved result after the relaunch. */
export function fleetRunStateFromPersisted(record: PersistedFleetRun): FleetRunState {
  return {
    machines: record.machines.map(
      (machine): FleetMachineRunState => ({
        machineId: machine.machineId,
        isLocal: machine.isLocal,
        app: machine.app as FleetAppRunStatus | null,
        providers: machine.providers as Readonly<Record<string, FleetProviderRunStatus>>,
      }),
    ),
  };
}

// ── After the relaunch ──────────────────────────────────────────────────────

function withApp(
  record: PersistedFleetRun,
  machineId: string,
  app: PersistedFleetMachine["app"],
): PersistedFleetRun {
  return {
    ...record,
    machines: record.machines.map((machine) =>
      machine.machineId === machineId ? { ...machine, app } : machine,
    ),
  };
}

/**
 * Settles the rows the current versions already answer: a machine on its expected version is
 * done. This app's own row was `installing` when it was saved; after the relaunch it is either on
 * the target (done) or still on the old version (not applied).
 */
export function settleFleetRunByVersions(
  record: PersistedFleetRun,
  currentVersions: ReadonlyMap<string, string>,
): PersistedFleetRun {
  let next = record;
  for (const machine of record.machines) {
    const version = currentVersions.get(machine.machineId);
    if (machine.expectedVersion === null || version === undefined) continue;
    if (version === machine.expectedVersion) {
      if (machine.app?.phase !== "done") next = withApp(next, machine.machineId, { phase: "done" });
    } else if (machine.isLocal && machine.app?.phase === "installing") {
      next = withApp(next, machine.machineId, { phase: "not-applied" });
    }
  }
  return next;
}

/** Remotes whose restart the previous app was still waiting on. */
export function remotesStillInstalling(record: PersistedFleetRun): PersistedFleetMachine[] {
  return record.machines.filter(
    (machine) =>
      !machine.isLocal && machine.app?.phase === "installing" && machine.expectedVersion !== null,
  );
}

/**
 * Keeps following every remote that was `installing` when this app restarted. Each result is
 * written back (the original `savedAt` is kept, so the TTL still counts from the install).
 * Never rejects; a failed wait reads as a handoff timeout.
 */
export async function followRemotesAfterRelaunch(input: {
  readonly record: PersistedFleetRun;
  readonly waitForHandoff: (
    machineId: string,
    expectedVersion: string,
    signal: AbortSignal,
  ) => Promise<FleetHandoffResult>;
  readonly signal: AbortSignal;
  readonly onRecord?: (record: PersistedFleetRun) => void;
}): Promise<PersistedFleetRun> {
  let record = input.record;
  const update = (machineId: string, app: PersistedFleetMachine["app"]) => {
    record = withApp(record, machineId, app);
    saveFleetRun(record);
    input.onRecord?.(record);
  };
  await Promise.all(
    remotesStillInstalling(input.record).map(async (machine) => {
      const result = await input
        .waitForHandoff(machine.machineId, machine.expectedVersion!, input.signal)
        .catch(() => "timeout" as const);
      if (input.signal.aborted) return;
      if (result === "reached") update(machine.machineId, { phase: "done" });
      else if (result === "not-applied") update(machine.machineId, { phase: "not-applied" });
      else update(machine.machineId, { phase: "installing", handoff: "timeout" });
    }),
  );
  return record;
}

// ── Result toast (UPD-30) ───────────────────────────────────────────────────

export interface FleetRunResultToast {
  readonly type: "success" | "warning" | "error";
  readonly title: string;
  readonly description: string;
}

type MachineOutcome = "updated" | "failed" | "not-applied" | "unconfirmed" | "stopped" | "running";

function machineOutcome(machine: PersistedFleetMachine): MachineOutcome {
  const providers = Object.values(machine.providers);
  if (providers.some((status) => status === "pending" || status === "running")) return "running";
  const app = machine.app;
  if (app !== null) {
    switch (app.phase) {
      case "pending":
      case "preparing":
      case "prepared":
      case "waiting-idle":
        return "running";
      case "installing":
        return app.handoff === "timeout" ? "unconfirmed" : "running";
      case "not-applied":
        return "not-applied";
      case "failed":
        return "failed";
      case "blocked":
      case "later":
      case "cancelled":
        return "stopped";
      case "done":
        break;
    }
  }
  if (providers.includes("failed")) return "failed";
  if (providers.includes("cancelled")) return "stopped";
  return "updated";
}

/**
 * The toast shown once a run settles after the relaunch: "3 updated, 1 failed", plus one line per
 * machine whose update did not apply (it came back on the old version, as after a rollback).
 * Null while any machine is still in flight, or when the record has no machines.
 * `labelOf` resolves names from the CURRENT inventory; the saved record never stores labels.
 */
export function buildFleetRunResultToast(
  record: PersistedFleetRun,
  labelOf: (machineId: string) => string | null = () => null,
): FleetRunResultToast | null {
  if (record.machines.length === 0) return null;
  const outcomes = record.machines.map((machine) => ({
    machine,
    outcome: machineOutcome(machine),
  }));
  if (outcomes.some(({ outcome }) => outcome === "running")) return null;

  const count = (outcome: MachineOutcome) => outcomes.filter((o) => o.outcome === outcome).length;
  const updated = count("updated");
  const parts = (
    [
      ["updated", "common:updateFleet_resultUpdated"],
      ["failed", "common:updateFleet_resultFailed"],
      ["not-applied", "common:updateFleet_resultNotApplied"],
      ["unconfirmed", "common:updateFleet_resultUnconfirmed"],
      ["stopped", "common:updateFleet_resultStopped"],
    ] as const
  )
    .map(([outcome, key]) => [count(outcome), key] as const)
    .filter(([n]) => n > 0)
    .map(([n, key]) => t(key, { count: n }));

  const notAppliedLines = outcomes
    .filter(({ outcome }) => outcome === "not-applied")
    .map(({ machine }) =>
      t("common:updateFleet_resultMachineNotApplied", {
        machine: machine.isLocal
          ? t("common:updateFleet_resultThisComputer")
          : (labelOf(machine.machineId) ?? t("common:updateFleet_resultUnknownMachine")),
      }),
    );

  const description = [parts.join(", "), ...notAppliedLines].join(" · ");
  if (updated === record.machines.length) {
    return { type: "success", title: t("common:updateFleet_resultTitleDone"), description };
  }
  if (updated === 0) {
    return { type: "error", title: t("common:updateFleet_resultTitleFailed"), description };
  }
  return { type: "warning", title: t("common:updateFleet_resultTitlePartial"), description };
}

// ── Retry ───────────────────────────────────────────────────────────────────

function machineFinished(machine: PersistedFleetMachine): boolean {
  const appDone = machine.app === null || machine.app.phase === "done";
  return appDone && Object.values(machine.providers).every((status) => status === "done");
}

/**
 * Rebuilds the retry from each machine's CURRENT inventory, never from the saved targets: the plan
 * resolves versions again (a newer release replaces the old target) and skips machines that went
 * offline or changed channel. Only machines the saved run did not finish are offered again; this
 * app always goes to the planner, which needs its flavor and drops it when it is current.
 * `completed` lists the saved machines with nothing left to do, such as one that reached its target
 * after the run gave up waiting for it.
 */
export function buildFleetRetry(input: {
  readonly record: PersistedFleetRun;
  readonly local: FleetMachine;
  readonly machines: readonly FleetMachine[];
}): { readonly plan: FleetPlan; readonly completed: readonly string[] } {
  const current = new Map<string, FleetMachine>();
  for (const machine of [...input.machines, input.local]) current.set(machine.id, machine);
  const versions = new Map<string, string>();
  for (const machine of current.values()) {
    if (machine.inventory) versions.set(machine.id, machine.inventory.appVersion);
  }
  const settled = settleFleetRunByVersions(input.record, versions);
  const unfinished = new Set(
    settled.machines.filter((m) => !machineFinished(m)).map((m) => m.machineId),
  );
  const plan = planFleetUpdate({
    local: input.local,
    machines: input.machines.filter((machine) => unfinished.has(machine.id)),
  });
  const offered = new Set([
    ...plan.rows.map((row) => row.machine.id),
    ...plan.skipped.map((skip) => skip.machine.id),
  ]);
  const completed = settled.machines
    .filter(
      (m) =>
        !offered.has(m.machineId) &&
        (!unfinished.has(m.machineId) || current.get(m.machineId)?.inventory !== undefined),
    )
    .map((m) => m.machineId);
  return { plan, completed };
}
