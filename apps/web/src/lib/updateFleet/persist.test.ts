import type { MaintenanceInventory } from "@synara/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "~/hooks/useLocalStorage";

import {
  FLEET_RUN_PERSIST_TTL_MS,
  buildFleetRetry,
  buildFleetRunResultToast,
  clearFleetRun,
  fleetRunStateFromPersisted,
  fleetRunStorageKey,
  followRemotesAfterRelaunch,
  loadFleetRun,
  saveFleetRun,
  settleFleetRunByVersions,
  toPersistedFleetRun,
  type PersistedFleetRun,
} from "./persist";
import type { FleetMachine, FleetPlan, FleetPlanRow } from "./plan";
import { runFleetUpdate, type FleetRunEffects, type FleetRunState } from "./run";

const KEY = fleetRunStorageKey("production");
const readRaw = () => getLocalStorageItem(KEY, Schema.Unknown);
const writeRaw = (value: unknown) => setLocalStorageItem(KEY, value, Schema.Unknown);

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const FLAVORS = ["production", "beta", "canary", "cua", "remote"] as const;

beforeEach(() => {
  for (const flavor of FLAVORS) removeLocalStorageItem(fleetRunStorageKey(flavor));
  vi.restoreAllMocks();
});

type Update = NonNullable<MaintenanceInventory["desktopUpdate"]>;

function update(overrides: Partial<Update> = {}): Update {
  return {
    enabled: true,
    status: "available",
    currentVersion: "1.0.0",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "2.0.0",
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

const upToDate = (version: string) => ({
  appVersion: version,
  desktopUpdate: update({ status: "up-to-date", availableVersion: null, currentVersion: version }),
});

function machine(id: string, inv: Partial<MaintenanceInventory> = {}): FleetMachine {
  return {
    id,
    label: id,
    reachability: "online",
    inventory: {
      flavor: "production",
      appVersion: "1.0.0",
      platform: "darwin",
      updateCapability: "desktop-ipc",
      desktopUpdate: update(),
      activeThreadCount: 0,
      providers: [],
      updating: false,
      ...inv,
    },
  };
}

function record(
  machines: PersistedFleetRun["machines"],
  overrides: Partial<PersistedFleetRun> = {},
): PersistedFleetRun {
  return { flavor: "production", savedAt: NOW, mode: "when-idle", machines, ...overrides };
}

const remote = (
  machineId: string,
  app: PersistedFleetRun["machines"][number]["app"],
  expectedVersion: string | null = "2.0.0",
): PersistedFleetRun["machines"][number] => ({
  machineId,
  isLocal: false,
  expectedVersion,
  app,
  providers: {},
});

const localRow = (app: PersistedFleetRun["machines"][number]["app"]) => ({
  ...remote("local", app),
  isLocal: true,
});

describe("fleet run storage", () => {
  it("survives a simulated reload and keeps no labels", () => {
    const saved = record([
      remote("pc", { phase: "installing" }),
      localRow({ phase: "installing" }),
    ]);
    saveFleetRun(saved);

    const raw = JSON.stringify(readRaw());
    expect(raw).not.toContain("label");
    expect(loadFleetRun("production", NOW + 60_000)).toEqual(saved);
  });

  it("expires after the TTL and removes the entry", () => {
    saveFleetRun(record([]));
    expect(loadFleetRun("production", NOW + FLEET_RUN_PERSIST_TTL_MS - 1)).not.toBeNull();
    expect(loadFleetRun("production", NOW + FLEET_RUN_PERSIST_TTL_MS)).toBeNull();
    expect(readRaw()).toBeNull();
  });

  it("drops a record dated in the future", () => {
    saveFleetRun(record([], { savedAt: NOW + 60_000 }));
    expect(loadFleetRun("production", NOW)).toBeNull();
  });

  it("keys by flavor: a beta run never loads on production", () => {
    saveFleetRun(record([], { flavor: "beta" }));
    expect(loadFleetRun("production", NOW)).toBeNull();
    expect(loadFleetRun("beta", NOW)).not.toBeNull();
  });

  it("removes corrupt or mislabelled entries", () => {
    writeRaw({ flavor: "production", savedAt: "soon" });
    expect(loadFleetRun("production", NOW)).toBeNull();
    expect(readRaw()).toBeNull();

    writeRaw(record([], { flavor: "beta" }));
    expect(loadFleetRun("production", NOW)).toBeNull();
    expect(readRaw()).toBeNull();
  });

  it("clears on demand", () => {
    saveFleetRun(record([]));
    clearFleetRun("production");
    expect(loadFleetRun("production", NOW)).toBeNull();
  });

  it("round-trips the runner state", () => {
    const plan: FleetPlan = {
      rows: [
        {
          machine: machine("pc"),
          isLocal: false,
          appTargetVersion: "2.0.0",
          providers: [],
          restarts: true,
          restartsLast: false,
        },
      ],
      skipped: [],
      restartingMachines: 1,
      runningThreads: 0,
      resumableThreads: 0,
      providerUpdateCount: 0,
    };
    const state: FleetRunState = {
      machines: [
        {
          machineId: "pc",
          isLocal: false,
          app: { phase: "failed", reason: "busy" },
          providers: {},
        },
      ],
    };
    const saved = toPersistedFleetRun({ flavor: "production", mode: "now", plan, state, now: NOW });
    expect(saved.machines[0]!.expectedVersion).toBe("2.0.0");
    expect(fleetRunStateFromPersisted(saved)).toEqual(state);
  });
});

describe("after the relaunch", () => {
  it("marks this app done on the target and not applied otherwise", () => {
    const saved = record([localRow({ phase: "installing" })]);
    expect(settleFleetRunByVersions(saved, new Map([["local", "2.0.0"]])).machines[0]!.app).toEqual(
      { phase: "done" },
    );
    expect(settleFleetRunByVersions(saved, new Map([["local", "1.0.0"]])).machines[0]!.app).toEqual(
      { phase: "not-applied" },
    );
  });

  it("keeps following remotes that were installing and writes each result", async () => {
    const saved = record([
      remote("a", { phase: "installing" }),
      remote("b", { phase: "installing" }),
      remote("c", { phase: "installing" }),
      remote("d", { phase: "failed", reason: "busy" }),
      localRow({ phase: "done" }),
    ]);
    saveFleetRun(saved);
    const results: Record<string, "reached" | "not-applied" | "timeout"> = {
      a: "reached",
      b: "not-applied",
    };
    const waitForHandoff = vi.fn(async (machineId: string) => {
      if (machineId === "c") throw new Error("gone");
      return results[machineId]!;
    });

    const final = await followRemotesAfterRelaunch({
      record: saved,
      waitForHandoff,
      signal: new AbortController().signal,
    });

    expect(waitForHandoff.mock.calls.map((call) => call[0]).toSorted()).toEqual(["a", "b", "c"]);
    expect(final.machines.map((m) => m.app)).toEqual([
      { phase: "done" },
      { phase: "not-applied" },
      { phase: "installing", handoff: "timeout" },
      { phase: "failed", reason: "busy" },
      { phase: "done" },
    ]);
    expect(loadFleetRun("production", NOW + 1)).toEqual(final);
  });
});

describe("retry from the current state", () => {
  it("rebuilds targets from current inventories and completes machines already there", () => {
    const saved = record([
      // Gave up waiting, but it did come back on the target.
      remote("reached", { phase: "installing", handoff: "timeout" }),
      // Failed, and a newer release replaced the old target.
      remote("newer", { phase: "failed", reason: "busy" }),
      remote("gone", { phase: "failed", reason: "error" }),
      remote("finished", { phase: "done" }),
      localRow({ phase: "blocked" }),
    ]);
    const local = machine("local");
    const { plan, completed } = buildFleetRetry({
      record: saved,
      local,
      machines: [
        machine("reached", upToDate("2.0.0")),
        machine("newer", { desktopUpdate: update({ availableVersion: "2.1.0" }) }),
        { id: "gone", label: "gone", reachability: "offline" },
        machine("finished", {
          appVersion: "2.0.0",
          desktopUpdate: update({ availableVersion: "2.1.0" }),
        }),
      ],
    });

    const targets = Object.fromEntries(
      plan.rows.map((row: FleetPlanRow) => [row.machine.id, row.appTargetVersion]),
    );
    expect(targets).toEqual({ newer: "2.1.0", local: "2.0.0" });
    expect(plan.rows.at(-1)!.isLocal).toBe(true);
    expect(plan.skipped.map((s) => [s.machine.id, s.reason])).toEqual([["gone", "offline"]]);
    expect([...completed].toSorted()).toEqual(["finished", "reached"]);
  });

  it("never offers a target on another lane", () => {
    const saved = record([remote("pc", { phase: "failed", reason: "error" })]);
    const { plan } = buildFleetRetry({
      record: saved,
      local: machine("local", upToDate("2.0.0")),
      machines: [machine("pc", { flavor: "beta" })],
    });
    expect(plan.rows).toEqual([]);
    expect(plan.skipped.map((s) => s.reason)).toEqual(["other-channel"]);
  });
});

const fleetRow = (id: string, local = false): FleetPlanRow => ({
  machine: { id, label: id, reachability: "online" },
  isLocal: local,
  appTargetVersion: "2.0.0",
  providers: [],
  restarts: true,
  restartsLast: local,
});

describe("runner hook", () => {
  const plan: FleetPlan = {
    rows: [fleetRow("pc"), fleetRow("local", true)],
    skipped: [],
    restartingMachines: 2,
    runningThreads: 0,
    resumableThreads: 0,
    providerUpdateCount: 0,
  };
  const effects = (installLocal: FleetRunEffects["installLocal"]): FleetRunEffects => ({
    prepare: async () => {},
    updateProvider: async () => {},
    readRemoteBusy: async () => ({ busy: false, count: 0 }),
    installRemote: async () => ({ kind: "committed" }),
    waitForHandoff: async () => "reached",
    installLocal,
    wait: async () => {},
    now: () => NOW,
  });

  it("saves the result before this app installs", async () => {
    const order: string[] = [];
    await runFleetUpdate({
      plan,
      mode: "when-idle",
      signal: new AbortController().signal,
      effects: effects(async () => {
        order.push("install");
        expect(loadFleetRun("production", NOW)?.machines.map((m) => m.app?.phase)).toEqual([
          "done",
          "installing",
        ]);
        return "installed";
      }),
      persist: (state) => {
        order.push("persist");
        saveFleetRun(
          toPersistedFleetRun({ flavor: "production", mode: "when-idle", plan, state, now: NOW }),
        );
      },
    });
    expect(order).toEqual(["persist", "install", "persist"]);
  });

  it("still installs when the write fails", async () => {
    const installLocal = vi.fn(async () => "later" as const);
    const final = await runFleetUpdate({
      plan,
      mode: "when-idle",
      signal: new AbortController().signal,
      effects: effects(installLocal),
      persist: () => {
        throw new Error("QuotaExceededError");
      },
    });
    expect(installLocal).toHaveBeenCalledOnce();
    expect(final.machines.find((m) => m.isLocal)?.app).toEqual({ phase: "later" });
  });

  it("does not persist when this app never installs", async () => {
    const persist = vi.fn();
    await runFleetUpdate({
      plan: { ...plan, rows: [fleetRow("pc")] },
      mode: "when-idle",
      signal: new AbortController().signal,
      effects: effects(async () => "installed"),
      persist,
    });
    expect(persist).not.toHaveBeenCalled();
  });
});

describe("buildFleetRunResultToast", () => {
  const machine = (
    machineId: string,
    app: PersistedFleetRun["machines"][number]["app"],
    providers: PersistedFleetRun["machines"][number]["providers"] = {},
    isLocal = false,
  ): PersistedFleetRun["machines"][number] => ({
    machineId,
    isLocal,
    expectedVersion: app === null ? null : "1.2.0",
    app,
    providers,
  });
  const record = (machines: PersistedFleetRun["machines"]): PersistedFleetRun => ({
    flavor: "production",
    savedAt: NOW,
    mode: "now",
    machines,
  });
  const labels: Record<string, string> = { pc: "PC-4060", mini: "Mac mini" };
  const labelOf = (id: string) => labels[id] ?? null;

  it("summarizes a fully updated run as success", () => {
    const toast = buildFleetRunResultToast(
      record([
        machine("local", { phase: "done" }, {}, true),
        machine("pc", { phase: "done" }),
        machine("mini", null, { claude: "done" }),
      ]),
      labelOf,
    );
    expect(toast).toEqual({ type: "success", title: "Updates finished", description: "3 updated" });
  });

  it("counts failures and names the machine whose update did not apply", () => {
    const toast = buildFleetRunResultToast(
      record([
        machine("local", { phase: "done" }, {}, true),
        machine("a", { phase: "done" }),
        machine("b", { phase: "done" }),
        machine("mini", { phase: "failed", reason: "download" }),
        machine("pc", { phase: "not-applied" }),
      ]),
      labelOf,
    );
    expect(toast).toEqual({
      type: "warning",
      title: "Some updates did not finish",
      description: "3 updated, 1 failed, 1 did not apply · PC-4060: the update did not apply",
    });
  });

  it("names this computer when its own update rolled back, and errors when nothing updated", () => {
    const toast = buildFleetRunResultToast(
      record([
        machine("local", { phase: "not-applied" }, {}, true),
        machine("gone", { phase: "not-applied" }),
      ]),
      labelOf,
    );
    expect(toast).toEqual({
      type: "error",
      title: "Updates did not finish",
      description:
        "2 did not apply · This computer: the update did not apply · A machine: the update did not apply",
    });
  });

  it("reports handoff timeouts, stopped rows and failed providers", () => {
    const toast = buildFleetRunResultToast(
      record([
        machine("local", { phase: "blocked" }, {}, true),
        machine("pc", { phase: "installing", handoff: "timeout" }),
        machine("mini", { phase: "done" }, { codex: "failed" }),
        machine("x", null, { claude: "done", codex: "cancelled" }),
      ]),
    );
    expect(toast).toEqual({
      type: "error",
      title: "Updates did not finish",
      description: "1 failed, 1 not confirmed, 2 stopped",
    });
  });

  it("waits while any machine is still in flight", () => {
    expect(
      buildFleetRunResultToast(
        record([
          machine("local", { phase: "done" }, {}, true),
          machine("pc", { phase: "installing" }),
        ]),
      ),
    ).toBeNull();
    expect(
      buildFleetRunResultToast(record([machine("pc", null, { claude: "running" })])),
    ).toBeNull();
    expect(buildFleetRunResultToast(record([]))).toBeNull();
  });

  it("settles to a toast after the relaunch follow-up", async () => {
    const saved = record([
      machine("local", { phase: "installing" }, {}, true),
      machine("pc", { phase: "installing" }),
    ]);
    const settled = settleFleetRunByVersions(saved, new Map([["local", "1.2.0"]]));
    expect(buildFleetRunResultToast(settled, labelOf)).toBeNull();
    const followed = await followRemotesAfterRelaunch({
      record: settled,
      waitForHandoff: async () => "not-applied",
      signal: new AbortController().signal,
    });
    expect(buildFleetRunResultToast(followed, labelOf)).toEqual({
      type: "warning",
      title: "Some updates did not finish",
      description: "1 updated, 1 did not apply · PC-4060: the update did not apply",
    });
  });
});
