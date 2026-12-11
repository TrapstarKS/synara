// Purpose: Fleet update progress selector (UPD-29): what the progress capsule shows while a fleet
//   update runs: "X of N", machines slower than 3 min, "N failed" with Retry, and the local
//   5 s countdown with "Later" (UPD-21 state).
// Layer: Web logic only. Pure: the caller owns the clock and keeps the phase-start map between
//   run states. Machine state read back from other machines only moves its own row.
import type { LocalUpdateStepState } from "./localStep";
import type { FleetMachineRunState, FleetRunState } from "./run";

/** A machine still on one step after this long reads as slow, with its elapsed time. */
export const FLEET_SLOW_MACHINE_MS = 3 * 60_000;

/** When each machine entered its current step; keyed by machine id. */
export interface FleetPhaseStarts {
  readonly [machineId: string]: { readonly signature: string; readonly at: number };
}

export interface FleetProgressFailure {
  readonly machineId: string;
  readonly reason: string;
}

export interface FleetProgressSlowMachine {
  readonly machineId: string;
  readonly elapsedMs: number;
}

export interface FleetProgress {
  /** Machines in the run (rows of the plan). */
  readonly total: number;
  /** Machines whose every step reached an end state. */
  readonly finished: number;
  /** True once every machine reached an end state. */
  readonly settled: boolean;
  readonly failed: readonly FleetProgressFailure[];
  /** Unfinished machines on one step for longer than FLEET_SLOW_MACHINE_MS, slowest first. */
  readonly slow: readonly FleetProgressSlowMachine[];
  /** This app's restart countdown; "Later" stops it and keeps the download. */
  readonly countdown: { readonly remainingSeconds: number } | null;
  /** This app is waiting for its running threads to finish before it restarts. */
  readonly waitingForThreads: { readonly count: number | null } | null;
}

function machineSignature(machine: FleetMachineRunState): string {
  const providers = Object.keys(machine.providers)
    .toSorted()
    .map((key) => `${key}=${machine.providers[key]}`)
    .join(",");
  return `${machine.app?.phase ?? "-"}|${providers}`;
}

/** Records when each machine entered its current step; unchanged machines keep their time. */
export function nextFleetPhaseStarts(
  previous: FleetPhaseStarts,
  state: FleetRunState,
  now: number,
): FleetPhaseStarts {
  const next: Record<string, { signature: string; at: number }> = {};
  for (const machine of state.machines) {
    const signature = machineSignature(machine);
    const prior = previous[machine.machineId];
    next[machine.machineId] = prior?.signature === signature ? prior : { signature, at: now };
  }
  return next;
}

function appFailure(machine: FleetMachineRunState): string | null {
  const app = machine.app;
  if (!app) return null;
  switch (app.phase) {
    case "failed":
      return app.reason;
    case "not-applied":
      return "not-applied";
    case "blocked":
      return "blocked";
    case "installing":
      return app.handoff === "timeout" ? "handoff-timeout" : null;
    default:
      return null;
  }
}

function isAppFinished(machine: FleetMachineRunState): boolean {
  const app = machine.app;
  if (!app) return true;
  switch (app.phase) {
    case "done":
    case "not-applied":
    case "failed":
    case "blocked":
    case "later":
    case "cancelled":
      return true;
    case "installing":
      // A remote that never came back is over for this run; this app's own install restarts it.
      return app.handoff === "timeout";
    default:
      return false;
  }
}

function isMachineFinished(machine: FleetMachineRunState): boolean {
  if (!isAppFinished(machine)) return false;
  return Object.values(machine.providers).every(
    (status) => status === "done" || status === "failed" || status === "cancelled",
  );
}

export function selectFleetProgress(input: {
  readonly state: FleetRunState;
  readonly starts: FleetPhaseStarts;
  readonly now: number;
  readonly local?: LocalUpdateStepState | null;
}): FleetProgress {
  const { state, starts, now } = input;
  const local = input.local ?? null;
  const failed: FleetProgressFailure[] = [];
  const slow: FleetProgressSlowMachine[] = [];
  let finished = 0;
  let localRestarting = false;
  for (const machine of state.machines) {
    const appReason = appFailure(machine);
    const providerFailed = Object.values(machine.providers).some((status) => status === "failed");
    if (appReason !== null) failed.push({ machineId: machine.machineId, reason: appReason });
    else if (providerFailed) failed.push({ machineId: machine.machineId, reason: "provider" });

    if (isMachineFinished(machine)) {
      finished += 1;
      continue;
    }
    if (machine.isLocal && machine.app?.phase === "installing") {
      localRestarting = true;
      // The local step shows its own countdown or idle wait; it is not slowness.
      if (local !== null) continue;
    }
    // Waiting for idle has its own "waiting N for X min" line (UPD-26); it is not slowness.
    if (machine.app?.phase === "waiting-idle") continue;
    const start = starts[machine.machineId];
    if (!start || start.signature !== machineSignature(machine)) continue;
    const elapsedMs = now - start.at;
    if (elapsedMs > FLEET_SLOW_MACHINE_MS) slow.push({ machineId: machine.machineId, elapsedMs });
  }
  slow.sort((a, b) => b.elapsedMs - a.elapsedMs);

  const countdown =
    local?.phase === "countdown" && localRestarting
      ? { remainingSeconds: Math.max(1, Math.ceil(local.remainingMs / 1_000)) }
      : null;
  const total = state.machines.length;
  return {
    total,
    finished,
    settled: finished === total,
    failed,
    slow,
    countdown,
    waitingForThreads:
      local?.phase === "waiting" && localRestarting ? { count: local.count } : null,
  };
}

/** Elapsed time for the slow line, in whole minutes. */
export function fleetElapsedMinutes(elapsedMs: number): number {
  return Math.max(1, Math.floor(elapsedMs / 60_000));
}
