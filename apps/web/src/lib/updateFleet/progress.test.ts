import { describe, expect, it } from "vitest";

import {
  FLEET_SLOW_MACHINE_MS,
  fleetElapsedMinutes,
  nextFleetPhaseStarts,
  selectFleetProgress,
} from "./progress";
import type { FleetAppRunStatus, FleetMachineRunState, FleetRunState } from "./run";

function machine(
  machineId: string,
  app: FleetAppRunStatus | null,
  opts: { local?: boolean; providers?: FleetMachineRunState["providers"] } = {},
): FleetMachineRunState {
  return { machineId, isLocal: opts.local ?? false, app, providers: opts.providers ?? {} };
}

const run = (...machines: FleetMachineRunState[]): FleetRunState => ({ machines });

describe("selectFleetProgress", () => {
  it("counts X of N over finished machines, providers included", () => {
    const state = run(
      machine("a", { phase: "done" }),
      machine("b", null, { providers: { codex: "done", claude: "running" } }),
      machine("c", { phase: "preparing" }),
      machine("local", { phase: "pending" }, { local: true }),
    );
    const progress = selectFleetProgress({
      state,
      starts: nextFleetPhaseStarts({}, state, 0),
      now: 0,
    });
    expect(progress).toMatchObject({ total: 4, finished: 1, settled: false, failed: [] });
  });

  it("lists every failure with its reason so Retry can target them", () => {
    const state = run(
      machine("a", { phase: "failed", reason: "prepare:download_failed" }),
      machine("b", { phase: "not-applied" }),
      machine("c", { phase: "installing", handoff: "timeout" }),
      machine("d", { phase: "done" }, { providers: { codex: "failed" } }),
      machine("local", { phase: "blocked" }, { local: true }),
      machine("e", { phase: "done" }),
    );
    const progress = selectFleetProgress({ state, starts: {}, now: 0 });
    expect(progress.failed).toEqual([
      { machineId: "a", reason: "prepare:download_failed" },
      { machineId: "b", reason: "not-applied" },
      { machineId: "c", reason: "handoff-timeout" },
      { machineId: "d", reason: "provider" },
      { machineId: "local", reason: "blocked" },
    ]);
    expect(progress).toMatchObject({ total: 6, finished: 6, settled: true });
  });

  it("does not count later or cancelled as failures", () => {
    const state = run(
      machine("a", { phase: "cancelled" }, { providers: { codex: "cancelled" } }),
      machine("local", { phase: "later" }, { local: true }),
    );
    const progress = selectFleetProgress({ state, starts: {}, now: 0 });
    expect(progress).toMatchObject({ finished: 2, settled: true, failed: [] });
  });

  it("flags a machine on one step for more than 3 min, slowest first", () => {
    let starts = nextFleetPhaseStarts(
      {},
      run(machine("a", { phase: "preparing" }), machine("b", { phase: "preparing" })),
      0,
    );
    // "b" moves on at 2 min; its clock restarts.
    const state = run(machine("a", { phase: "preparing" }), machine("b", { phase: "installing" }));
    starts = nextFleetPhaseStarts(starts, state, 2 * 60_000);

    expect(selectFleetProgress({ state, starts, now: FLEET_SLOW_MACHINE_MS }).slow).toEqual([]);
    const later = 6 * 60_000;
    expect(selectFleetProgress({ state, starts, now: later }).slow).toEqual([
      { machineId: "a", elapsedMs: later },
      { machineId: "b", elapsedMs: later - 2 * 60_000 },
    ]);
  });

  it("keeps the step start while the same state repeats", () => {
    const state = run(machine("a", null, { providers: { codex: "running" } }));
    const first = nextFleetPhaseStarts({}, state, 0);
    expect(nextFleetPhaseStarts(first, state, 90_000).a).toBe(first.a);
  });

  it("never flags waiting-idle or a finished machine as slow", () => {
    const state = run(
      machine("a", { phase: "waiting-idle", count: 2, since: 0 }),
      machine("b", { phase: "done" }),
    );
    const starts = nextFleetPhaseStarts({}, state, 0);
    expect(selectFleetProgress({ state, starts, now: 60 * 60_000 }).slow).toEqual([]);
  });

  it("ignores a stale start recorded for an earlier step", () => {
    const starts = nextFleetPhaseStarts({}, run(machine("a", { phase: "preparing" })), 0);
    const state = run(machine("a", { phase: "prepared" }));
    expect(selectFleetProgress({ state, starts, now: 60 * 60_000 }).slow).toEqual([]);
  });

  it("reports this app waiting for running threads so Update now can be offered", () => {
    const installing = run(machine("local", { phase: "installing" }, { local: true }));
    const starts = nextFleetPhaseStarts({}, installing, 0);
    const waiting = selectFleetProgress({
      state: installing,
      starts,
      now: 60 * 60_000,
      local: { phase: "waiting", count: 3 },
    });
    expect(waiting.waitingForThreads).toEqual({ count: 3 });
    expect(waiting.settled).toBe(false);
    expect(waiting.slow).toEqual([]);
    expect(
      selectFleetProgress({ state: installing, starts, now: 0, local: { phase: "installing" } })
        .waitingForThreads,
    ).toBeNull();
  });

  it("shows the local countdown only while this app's install step runs", () => {
    const installing = run(
      machine("a", { phase: "done" }),
      machine("local", { phase: "installing" }, { local: true }),
    );
    const starts = nextFleetPhaseStarts({}, installing, 0);
    const now = 10 * 60_000;
    const counting = selectFleetProgress({
      state: installing,
      starts,
      now,
      local: { phase: "countdown", remainingMs: 4_200 },
    });
    expect(counting.countdown).toEqual({ remainingSeconds: 5 });
    // The countdown is not slowness.
    expect(counting.slow).toEqual([]);

    expect(
      selectFleetProgress({ state: installing, starts, now, local: { phase: "installing" } })
        .countdown,
    ).toBeNull();
    const later = run(
      machine("a", { phase: "done" }),
      machine("local", { phase: "later" }, { local: true }),
    );
    expect(
      selectFleetProgress({
        state: later,
        starts,
        now,
        local: { phase: "countdown", remainingMs: 1_000 },
      }).countdown,
    ).toBeNull();
  });
});

describe("fleetElapsedMinutes", () => {
  it("rounds down to whole minutes", () => {
    expect(fleetElapsedMinutes(3 * 60_000 + 59_000)).toBe(3);
    expect(fleetElapsedMinutes(10_000)).toBe(1);
  });
});
