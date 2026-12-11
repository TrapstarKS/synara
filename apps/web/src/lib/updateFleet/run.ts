// Purpose: Fleet update runner (UPD-24): the safe order for a planned fleet update.
//   1. In parallel: the local download, every remote `prepare` and the providers of every machine.
//   2. After a machine's own prepare and providers, its remote `install`, one machine at a time.
//   3. Each remote install waits for the handoff: the transport drops and comes back on the target.
//   4. This app last (UPD-21), only when no remote was left `installing`.
// Mode per machine (UPD-26, D-109/D-113): "when-idle" (default) re-reads the target until no thread
// runs, with backoff and no automatic limit; "now" sends `interruptRunning`. The wait start is on
// the row (`waiting-idle.since`) so the UI can say "waiting for N for X min".
// Layer: Web logic. `buildFleetRunSequence` is pure; `runFleetUpdate` takes every effect injected.
// Everything read back from another machine is untrusted data: it only moves that machine's row.
import {
  MaintenanceInventory,
  ProviderKind,
  ServerDesktopUpdateResult,
  ServerDesktopUpdateStatus,
  WS_METHODS,
  type MaintenanceInventoryProvider,
} from "@synara/contracts";
import { Schema } from "effect";

import { resolveInstallAction } from "~/components/desktopUpdate.logic";

import type { EnvironmentApi } from "../peers/environmentApi";
import type { LocalUpdateMode, LocalUpdateStepResult, LocalUpdateStepState } from "./localStep";
import type { FleetPlan, FleetPlanRow } from "./plan";

/** How long a remote may stay away on its restart before the run stops waiting (D-109). */
export const FLEET_HANDOFF_TIMEOUT_MS = 32 * 60_000;
/** Bound for a download to reach `downloaded` after `prepare`. */
export const FLEET_PREPARE_TIMEOUT_MS = 30 * 60_000;
/** Status and inventory reads are free on the target (UPD-06 read methods). */
export const FLEET_POLL_MS = 5_000;
/** Cap of the idle re-read backoff; a busy machine (PC-4060) is re-read at most this often. */
export const FLEET_IDLE_POLL_MAX_MS = 60_000;
// Mirrors MAINTENANCE_INSTALL_COOLDOWN_MS (apps/server/src/maintenanceAudit.ts, not importable):
// every install attempt counts, so a busy refusal is never retried sooner.
export const FLEET_INSTALL_RETRY_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
// Provider installers are never killed on a timeout (UPD-20); this only bounds the wait here.
const PROVIDER_UPDATE_TIMEOUT_MS = 20 * 60_000;

export type FleetRunMode = LocalUpdateMode;
/** The default per machine (D-109): never interrupt unless the owner asked for "now". */
export const DEFAULT_FLEET_RUN_MODE: FleetRunMode = "when-idle";

/** Per-machine mode, keyed by machine id; a machine without an entry uses `fallback`. */
export type FleetMachineModes = Readonly<Record<string, FleetRunMode>>;

export function fleetModeFor(
  row: FleetPlanRow,
  machineModes: FleetMachineModes | undefined,
  fallback: FleetRunMode = DEFAULT_FLEET_RUN_MODE,
): FleetRunMode {
  const mode = machineModes?.[row.machine.id];
  return mode === "now" || mode === "when-idle" ? mode : fallback;
}

/** Delay before idle re-read `attempt` (0-based): doubles from FLEET_POLL_MS up to the cap. */
export function fleetIdlePollDelayMs(attempt: number): number {
  const steps = Math.max(0, Math.min(attempt, 16));
  return Math.min(FLEET_POLL_MS * 2 ** steps, FLEET_IDLE_POLL_MAX_MS);
}

// ── Pure sequence ───────────────────────────────────────────────────────────

export type FleetRunStep =
  | { readonly kind: "prepare"; readonly row: FleetPlanRow; readonly expectedVersion: string }
  | {
      readonly kind: "provider";
      readonly row: FleetPlanRow;
      readonly provider: MaintenanceInventoryProvider;
    }
  | {
      readonly kind: "remote-install";
      readonly row: FleetPlanRow;
      readonly expectedVersion: string;
    }
  | {
      readonly kind: "local-install";
      readonly row: FleetPlanRow;
      readonly expectedVersion: string;
    };

export interface FleetRunSequence {
  /** Step 1: everything that never restarts a machine, all at once. */
  readonly parallel: readonly FleetRunStep[];
  /** Step 2: remote installs in plan order, one at a time. */
  readonly remoteInstalls: readonly Extract<FleetRunStep, { kind: "remote-install" }>[];
  /** Step 4: this app, last. */
  readonly localInstall: Extract<FleetRunStep, { kind: "local-install" }> | null;
}

export function buildFleetRunSequence(plan: FleetPlan): FleetRunSequence {
  const parallel: FleetRunStep[] = [];
  const remoteInstalls: Extract<FleetRunStep, { kind: "remote-install" }>[] = [];
  let localInstall: FleetRunSequence["localInstall"] = null;
  for (const row of plan.rows) {
    const expectedVersion = row.appTargetVersion;
    if (expectedVersion !== null) parallel.push({ kind: "prepare", row, expectedVersion });
    for (const provider of row.providers) parallel.push({ kind: "provider", row, provider });
    if (expectedVersion === null) continue;
    if (row.isLocal) localInstall = { kind: "local-install", row, expectedVersion };
    else remoteInstalls.push({ kind: "remote-install", row, expectedVersion });
  }
  return { parallel, remoteInstalls, localInstall };
}

// ── Run state ───────────────────────────────────────────────────────────────

export type FleetAppRunStatus =
  | { readonly phase: "pending" }
  | { readonly phase: "preparing" }
  | { readonly phase: "prepared" }
  | { readonly phase: "waiting-idle"; readonly count: number | null; readonly since: number }
  // Install committed; `handoff: "timeout"` means the machine never came back on the target.
  | { readonly phase: "installing"; readonly handoff?: "timeout" }
  | { readonly phase: "done" }
  | { readonly phase: "not-applied" }
  | { readonly phase: "failed"; readonly reason: string }
  // Local only: a remote stayed `installing`, so this app did not restart.
  | { readonly phase: "blocked" }
  // Local only: "Later" during the countdown; the download stays.
  | { readonly phase: "later" }
  | { readonly phase: "cancelled" };

export type FleetProviderRunStatus = "pending" | "running" | "done" | "failed" | "cancelled";

export interface FleetMachineRunState {
  readonly machineId: string;
  readonly isLocal: boolean;
  /** Null when this machine only updates providers. */
  readonly app: FleetAppRunStatus | null;
  readonly providers: Readonly<Record<string, FleetProviderRunStatus>>;
}

export interface FleetRunState {
  readonly machines: readonly FleetMachineRunState[];
}

export interface FleetIdleWait {
  /** Threads still running on the machine; null when the count could not be read. */
  readonly count: number | null;
  /** Whole minutes since the wait started. */
  readonly minutes: number;
}

/** "Waiting for N for X min" for a row, or null when the row is not waiting for idle. */
export function describeFleetIdleWait(
  app: FleetAppRunStatus | null | undefined,
  now: number,
): FleetIdleWait | null {
  if (app?.phase !== "waiting-idle") return null;
  return { count: app.count, minutes: Math.max(0, Math.floor((now - app.since) / 60_000)) };
}

// ── Effects ─────────────────────────────────────────────────────────────────

export type FleetRemoteInstallResult =
  | { readonly kind: "committed" }
  | { readonly kind: "busy"; readonly count: number | null };

export type FleetHandoffResult = "reached" | "not-applied" | "timeout";

export interface FleetRunEffects {
  /** Download the row's target and resolve once it is `downloaded`; reject on failure. */
  prepare(row: FleetPlanRow, expectedVersion: string, signal: AbortSignal): Promise<void>;
  updateProvider(
    row: FleetPlanRow,
    provider: MaintenanceInventoryProvider,
    signal: AbortSignal,
  ): Promise<void>;
  /** Free status read on the target, used to wait for idle without spending install attempts. */
  readRemoteBusy(
    row: FleetPlanRow,
    signal: AbortSignal,
  ): Promise<{ readonly busy: boolean; readonly count: number | null }>;
  /** One install attempt; `interruptRunning` only in "now" mode. Rejects on a refusal. */
  installRemote(
    row: FleetPlanRow,
    input: { readonly expectedVersion: string; readonly interruptRunning: boolean },
    signal: AbortSignal,
  ): Promise<FleetRemoteInstallResult>;
  waitForHandoff(
    row: FleetPlanRow,
    expectedVersion: string,
    signal: AbortSignal,
  ): Promise<FleetHandoffResult>;
  /** UPD-21 `runLocalUpdateLast`; `onState` relays its waiting/countdown states to the row. */
  installLocal(
    mode: FleetRunMode,
    signal: AbortSignal,
    onState?: (state: LocalUpdateStepState) => void,
    /** Aborted when the owner chooses "Update now" while this app waits for idle. */
    installNow?: AbortSignal,
  ): Promise<LocalUpdateStepResult>;
  wait(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
}

function errorReason(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return "error";
}

// ── Executor ────────────────────────────────────────────────────────────────

/**
 * Runs the sequence. A failure on one machine never stops the others. Aborting `signal` stops
 * every step that has not started; an install already committed on a remote cannot be undone.
 * Never rejects: every outcome lands on its machine's row.
 */
export async function runFleetUpdate(input: {
  readonly plan: FleetPlan;
  /** Mode for every machine without its own entry in `machineModes`. */
  readonly mode?: FleetRunMode;
  readonly machineModes?: FleetMachineModes;
  readonly signal: AbortSignal;
  readonly effects: FleetRunEffects;
  readonly onState?: (state: FleetRunState) => void;
  /**
   * UPD-25: writes the run's result before this app installs, so it survives the relaunch, and
   * again with the final result when this app did not restart. A failed write never blocks.
   */
  readonly persist?: (state: FleetRunState) => void;
}): Promise<FleetRunState> {
  const { plan, signal, effects } = input;
  const modeOf = (row: FleetPlanRow) =>
    fleetModeFor(row, input.machineModes, input.mode ?? DEFAULT_FLEET_RUN_MODE);
  const sequence = buildFleetRunSequence(plan);

  const machines = new Map<string, FleetMachineRunState>();
  for (const row of plan.rows) {
    machines.set(row.machine.id, {
      machineId: row.machine.id,
      isLocal: row.isLocal,
      app: row.appTargetVersion === null ? null : { phase: "pending" },
      providers: Object.fromEntries(row.providers.map((p) => [p.instanceId, "pending" as const])),
    });
  }
  const snapshot = (): FleetRunState => ({ machines: [...machines.values()] });
  const emit = () => input.onState?.(snapshot());
  const setApp = (row: FleetPlanRow, app: FleetAppRunStatus) => {
    const current = machines.get(row.machine.id)!;
    machines.set(row.machine.id, { ...current, app });
    emit();
  };
  const appOf = (row: FleetPlanRow) => machines.get(row.machine.id)!.app;
  const setProvider = (row: FleetPlanRow, instanceId: string, status: FleetProviderRunStatus) => {
    const current = machines.get(row.machine.id)!;
    machines.set(row.machine.id, {
      ...current,
      providers: { ...current.providers, [instanceId]: status },
    });
    emit();
  };
  emit();

  // Step 1: everything in parallel, grouped per machine so step 2 can follow each machine.
  const runParallel = async (step: FleetRunStep): Promise<void> => {
    if (signal.aborted) return;
    if (step.kind === "prepare") {
      setApp(step.row, { phase: "preparing" });
      try {
        await effects.prepare(step.row, step.expectedVersion, signal);
        setApp(step.row, signal.aborted ? { phase: "cancelled" } : { phase: "prepared" });
      } catch (error) {
        // D-109: a failed prepare never installs.
        setApp(step.row, { phase: "failed", reason: `prepare:${errorReason(error)}` });
      }
    } else if (step.kind === "provider") {
      setProvider(step.row, step.provider.instanceId, "running");
      try {
        await effects.updateProvider(step.row, step.provider, signal);
        setProvider(step.row, step.provider.instanceId, "done");
      } catch {
        setProvider(step.row, step.provider.instanceId, "failed");
      }
    }
  };
  const perMachine = new Map<string, Promise<void>[]>();
  for (const step of sequence.parallel) {
    const list = perMachine.get(step.row.machine.id) ?? [];
    list.push(runParallel(step));
    perMachine.set(step.row.machine.id, list);
  }
  const machineReady = (row: FleetPlanRow) =>
    Promise.all(perMachine.get(row.machine.id) ?? []).then(() => undefined);

  // Step 2 + 3: one remote at a time, each after its own prepare and providers.
  const installOne = async (step: FleetRunSequence["remoteInstalls"][number]): Promise<void> => {
    const { row, expectedVersion } = step;
    const mode = modeOf(row);
    await machineReady(row);
    if (appOf(row)?.phase !== "prepared") return;
    let lastAttemptAt: number | null = null;
    let since: number | null = null;
    let idleReads = 0;
    for (;;) {
      if (signal.aborted) return setApp(row, { phase: "cancelled" });
      if (mode === "when-idle") {
        // Wait on free status reads; an install attempt counts against the target's cooldown.
        // No automatic limit (D-113): the owner decides when to stop or switch to "now".
        const status = await effects.readRemoteBusy(row, signal).catch(() => null);
        if (signal.aborted) return setApp(row, { phase: "cancelled" });
        // Same fail-closed gate as this app's install-when-idle (FEAT-12): unknown is busy.
        const idle =
          resolveInstallAction({
            busy: status?.busy ?? null,
            count: status?.count ?? null,
            installWhenIdle: true,
          }) === "install";
        const retryAt = lastAttemptAt === null ? 0 : lastAttemptAt + FLEET_INSTALL_RETRY_MS;
        if (!idle || effects.now() < retryAt) {
          since ??= effects.now();
          setApp(row, { phase: "waiting-idle", count: status?.count ?? null, since });
          // Idle but in cooldown: wait out the cooldown; busy: back off.
          const delay = idle
            ? Math.max(retryAt - effects.now(), 1)
            : fleetIdlePollDelayMs(idleReads++);
          await effects.wait(delay, signal);
          continue;
        }
      }
      let result: FleetRemoteInstallResult;
      try {
        lastAttemptAt = effects.now();
        result = await effects.installRemote(
          row,
          { expectedVersion, interruptRunning: mode === "now" },
          signal,
        );
      } catch (error) {
        return setApp(row, { phase: "failed", reason: errorReason(error) });
      }
      if (result.kind === "committed") break;
      // "now" interrupts on the target; a busy answer there is a refusal, not a wait.
      if (mode === "now") return setApp(row, { phase: "failed", reason: "busy" });
      since ??= effects.now();
      setApp(row, { phase: "waiting-idle", count: result.count, since });
    }
    setApp(row, { phase: "installing" });
    // The wait is not cancelled by the run's signal: the restart is already under way.
    const handoff = await effects
      .waitForHandoff(row, expectedVersion, new AbortController().signal)
      .catch(() => "timeout" as const);
    if (handoff === "reached") setApp(row, { phase: "done" });
    else if (handoff === "not-applied") setApp(row, { phase: "not-applied" });
    else setApp(row, { phase: "installing", handoff: "timeout" });
  };
  const remotes = (async () => {
    for (const step of sequence.remoteInstalls) await installOne(step);
  })();

  await Promise.all([...[...perMachine.values()].flat(), remotes]);

  let persisted = false;
  const persist = (state: FleetRunState) => {
    try {
      input.persist?.(state);
    } catch {
      // Storage full or unavailable: the run itself goes on.
    }
  };

  // Step 4: this app last, and only if no remote is still on its way back.
  const local = sequence.localInstall;
  if (local && appOf(local.row)?.phase === "prepared") {
    const stuck = sequence.remoteInstalls.some((s) => appOf(s.row)?.phase === "installing");
    if (stuck) {
      setApp(local.row, { phase: "blocked" });
    } else if (signal.aborted) {
      setApp(local.row, { phase: "cancelled" });
    } else {
      setApp(local.row, { phase: "installing" });
      persisted = true;
      persist(snapshot());
      let since: number | null = null;
      // The local step waits for idle itself (FEAT-13); mirror its wait on this app's row.
      const onLocalState = (state: LocalUpdateStepState) => {
        if (state.phase === "waiting") {
          since ??= effects.now();
          setApp(local.row, { phase: "waiting-idle", count: state.count, since });
        } else if (appOf(local.row)?.phase !== "installing") {
          setApp(local.row, { phase: "installing" });
        }
      };
      try {
        const result = await effects.installLocal(modeOf(local.row), signal, onLocalState);
        setApp(local.row, result === "later" ? { phase: "later" } : { phase: "installing" });
      } catch (error) {
        setApp(local.row, { phase: "failed", reason: errorReason(error) });
      }
    }
  }

  // Anything that never started (aborted before its turn) reads as cancelled, not pending.
  for (const [id, state] of machines) {
    const providers = Object.fromEntries(
      Object.entries(state.providers).map(([key, value]) => [
        key,
        value === "pending" ? ("cancelled" as const) : value,
      ]),
    );
    const app = state.app?.phase === "pending" ? { phase: "cancelled" as const } : state.app;
    machines.set(id, { ...state, app, providers });
  }
  const final = snapshot();
  input.onState?.(final);
  if (persisted) persist(final);
  return final;
}

// ── Default effects over the per-environment API ────────────────────────────

type RequestApi = Pick<EnvironmentApi, "request">;

export interface FleetRunEffectDeps {
  /** The request API for a row: the local handle for this app, the peer relay otherwise. */
  readonly apiFor: (row: FleetPlanRow) => RequestApi & { retain?: () => () => void };
  /** This app's flavor, sent so the target refuses a cross-channel update (DEV-32). */
  readonly callerFlavor: MaintenanceInventory["flavor"];
  readonly installLocal: FleetRunEffects["installLocal"];
  readonly wait: FleetRunEffects["wait"];
  readonly now?: () => number;
}

const isStatus = Schema.is(ServerDesktopUpdateStatus);
const isUpdateResult = Schema.is(ServerDesktopUpdateResult);
const isInventory = Schema.is(MaintenanceInventory);
const isProviderKind = Schema.is(ProviderKind);

class FleetStepError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function createFleetRunEffects(deps: FleetRunEffectDeps): FleetRunEffects {
  const now = deps.now ?? Date.now;
  const withApi = async <T>(
    row: FleetPlanRow,
    run: (api: RequestApi) => Promise<T>,
  ): Promise<T> => {
    const api = deps.apiFor(row);
    const release = api.retain?.();
    try {
      return await run(api);
    } finally {
      release?.();
    }
  };
  const readStatus = async (api: RequestApi, signal: AbortSignal) => {
    const value = await api.request(
      WS_METHODS.serverDesktopUpdateStatus,
      {},
      { timeoutMs: REQUEST_TIMEOUT_MS, signal },
    );
    if (!isStatus(value)) throw new FleetStepError("invalid_status");
    return value;
  };
  const desktopUpdate = async (
    api: RequestApi,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    const value = await api.request(
      WS_METHODS.serverDesktopUpdate,
      { ...params, callerFlavor: deps.callerFlavor },
      { timeoutMs: REQUEST_TIMEOUT_MS, signal },
    );
    if (!isUpdateResult(value)) throw new FleetStepError("invalid_result");
    return value;
  };

  return {
    wait: deps.wait,
    now,
    installLocal: deps.installLocal,
    prepare: (row, expectedVersion, signal) =>
      withApi(row, async (api) => {
        const started = await desktopUpdate(api, { action: "prepare" }, signal);
        if (!started.accepted) throw new FleetStepError("prepare_refused");
        const deadline = now() + FLEET_PREPARE_TIMEOUT_MS;
        while (!signal.aborted) {
          const state = (await readStatus(api, signal).catch(() => null))?.state;
          if (state?.status === "downloaded") {
            // The target resolves its own version (D-111); a different one is a new plan.
            if (state.downloadedVersion === expectedVersion) return;
            throw new FleetStepError("version_changed");
          }
          if (state?.status === "error") throw new FleetStepError("download_failed");
          if (now() >= deadline) throw new FleetStepError("prepare_timeout");
          await deps.wait(FLEET_POLL_MS, signal);
        }
      }),
    updateProvider: (row, provider, signal) =>
      withApi(row, async (api) => {
        if (!isProviderKind(provider.provider)) throw new FleetStepError("unsupported_provider");
        await api.request(
          WS_METHODS.serverUpdateProvider,
          { provider: provider.provider, instanceId: provider.instanceId },
          { timeoutMs: PROVIDER_UPDATE_TIMEOUT_MS, signal },
        );
      }),
    readRemoteBusy: (row, signal) =>
      withApi(row, async (api) => {
        const status = await readStatus(api, signal);
        return { busy: status.busy, count: status.activeThreadCount ?? null };
      }),
    installRemote: (row, input, signal) =>
      withApi(row, async (api) => {
        const base = {
          action: "install",
          confirmRestart: true,
          expectedVersion: input.expectedVersion,
          ...(input.interruptRunning ? { interruptRunning: true } : {}),
        };
        const first = await desktopUpdate(api, base, signal);
        if (!first.accepted) {
          if (first.status.busy) {
            return { kind: "busy", count: first.status.activeThreadCount ?? null } as const;
          }
          throw new FleetStepError("install_refused");
        }
        if (!first.restartToken) throw new FleetStepError("install_refused");
        // The token proves the target's prepare answer arrived; the target restarts after it.
        const second = await desktopUpdate(
          api,
          { ...base, restartToken: first.restartToken },
          signal,
        );
        if (!second.accepted) throw new FleetStepError("install_refused");
        return { kind: "committed" } as const;
      }),
    waitForHandoff: (row, expectedVersion, signal) =>
      withApi(row, async (api) => {
        // The transport's own reconnect (DEV-30) carries the reads across the restart.
        const deadline = now() + FLEET_HANDOFF_TIMEOUT_MS;
        let dropped = false;
        while (!signal.aborted && now() < deadline) {
          let inventory: MaintenanceInventory | null = null;
          try {
            const value = await api.request(
              WS_METHODS.serverGetMaintenanceInventory,
              {},
              { timeoutMs: REQUEST_TIMEOUT_MS, signal },
            );
            inventory = isInventory(value) ? value : null;
          } catch {
            dropped = true;
          }
          if (inventory) {
            if (inventory.appVersion === expectedVersion) return "reached";
            // Back on the old version after the drop: the boot marker says whether it stuck.
            if (dropped && inventory.notAppliedVersion === expectedVersion) return "not-applied";
          }
          await deps.wait(FLEET_POLL_MS, signal);
        }
        return "timeout";
      }),
  };
}
