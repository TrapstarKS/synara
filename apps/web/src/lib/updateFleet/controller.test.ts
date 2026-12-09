import { afterEach, describe, expect, it, vi } from "vitest";

import { startFleetRunController, type FleetRunStorage, type FleetRunView } from "./controller";
import type { PersistedFleetRun } from "./persist";
import type { FleetPlan, FleetPlanRow } from "./plan";
import { selectFleetProgress } from "./progress";
import type { FleetRunEffects } from "./run";

function row(id: string, local = false): FleetPlanRow {
  return {
    machine: { id, label: `Label ${id}`, reachability: "online" },
    isLocal: local,
    appTargetVersion: "2.0.0",
    providers: [],
    restarts: true,
    restartsLast: local,
  };
}

function plan(rows: FleetPlanRow[]): FleetPlan {
  return {
    rows,
    skipped: [],
    restartingMachines: rows.length,
    runningThreads: 0,
    resumableThreads: 0,
    providerUpdateCount: 0,
  };
}

function effects(overrides: Partial<FleetRunEffects> = {}): FleetRunEffects {
  let clock = 1_000;
  return {
    prepare: async () => {},
    updateProvider: async () => {},
    readRemoteBusy: async () => ({ busy: false, count: 0 }),
    installRemote: async () => ({ kind: "committed" }),
    waitForHandoff: async () => "reached",
    installLocal: async () => "installed",
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    ...overrides,
  };
}

function storage() {
  const saved: PersistedFleetRun[] = [];
  const cleared: string[] = [];
  const store: FleetRunStorage = {
    save: (record) => void saved.push(record),
    clear: (flavor) => void cleared.push(flavor),
  };
  return { store, saved, cleared };
}

function start(rows: FleetPlanRow[], fx: FleetRunEffects, mode: "when-idle" | "now" = "now") {
  const views: FleetRunView[] = [];
  const showToast = vi.fn();
  const { store, saved, cleared } = storage();
  const controller = startFleetRunController({
    plan: plan(rows),
    mode,
    flavor: "production",
    effects: fx,
    onChange: (view) => views.push(view),
    showToast,
    labelOf: (id) => `Label ${id}`,
    storage: store,
  });
  return { controller, views, showToast, saved, cleared };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("startFleetRunController", () => {
  it("feeds the capsule while running and shows the result toast when the run ends here", async () => {
    const { controller, views, showToast, cleared } = start([row("pc")], effects());
    await controller.done;

    const running = views.find((view) => !view.finished && view.state.machines.length > 0);
    expect(running?.starts.pc).toBeDefined();
    const last = views.at(-1)!;
    expect(last.finished).toBe(true);
    expect(last.result?.machines.map((m) => m.app?.phase)).toEqual(["done"]);
    expect(
      selectFleetProgress({ state: last.state, starts: last.starts, now: 1_000 }),
    ).toMatchObject({ total: 1, finished: 1, settled: true, failed: [] });
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0]?.[0]).toMatchObject({ type: "success" });
    // Delivered here, so the next launch must not show the same result again.
    expect(cleared).toEqual(["production"]);
  });

  it("keeps the saved run and shows no toast while this app restarts", async () => {
    const { controller, views, showToast, saved, cleared } = start(
      [row("pc"), row("local", true)],
      effects(),
    );
    await controller.done;

    expect(views.at(-1)?.finished).toBe(true);
    expect(showToast).not.toHaveBeenCalled();
    expect(cleared).toEqual([]);
    const beforeRestart = saved.at(-1);
    expect(beforeRestart?.mode).toBe("now");
    expect(beforeRestart?.machines.find((m) => m.isLocal)?.app?.phase).toBe("installing");
  });

  it("relays the local countdown and lets Later stop only this app", async () => {
    const fx = effects({
      installLocal: (_mode, signal, onState) =>
        new Promise((resolve) => {
          onState?.({ phase: "countdown", remainingMs: 5_000 });
          signal.addEventListener("abort", () => resolve("later"));
        }),
    });
    const { controller, views, showToast } = start([row("pc"), row("local", true)], fx);
    await vi.waitFor(() => expect(views.some((view) => view.local !== null)).toBe(true));

    const countdownView = views.findLast((view) => view.local !== null)!;
    expect(views.flatMap((view) => (view.local ? [view.local.phase] : []))).toContain("countdown");
    expect(
      selectFleetProgress({
        state: countdownView.state,
        starts: countdownView.starts,
        now: 1_000,
        local: countdownView.local,
      }).countdown,
    ).toEqual({ remainingSeconds: 5 });

    controller.later();
    const final = await controller.done;
    expect(final.machines.map((m) => [m.machineId, m.app?.phase])).toEqual([
      ["pc", "done"],
      ["local", "later"],
    ]);
    expect(showToast.mock.calls[0]?.[0]).toMatchObject({ type: "warning" });
  });

  it("passes the per-machine mode: when-idle never asks to interrupt", async () => {
    const installRemote = vi.fn<FleetRunEffects["installRemote"]>(async () => ({
      kind: "committed",
    }));
    const { controller } = start([row("pc")], effects({ installRemote }), "when-idle");
    await controller.done;
    expect(installRemote.mock.calls[0]?.[1]).toMatchObject({ interruptRunning: false });

    const now = vi.fn<FleetRunEffects["installRemote"]>(async () => ({ kind: "committed" }));
    await start([row("pc")], effects({ installRemote: now }), "now").controller.done;
    expect(now.mock.calls[0]?.[1]).toMatchObject({ interruptRunning: true });
  });

  it("cancel stops the steps that have not started", async () => {
    const gate: { release?: () => void } = {};
    const fx = effects({
      prepare: () =>
        new Promise<void>((resolve) => {
          gate.release = resolve;
        }),
    });
    const { controller, showToast } = start([row("pc")], fx);
    controller.cancel();
    gate.release?.();
    const final = await controller.done;
    expect(final.machines[0]?.app?.phase).toBe("cancelled");
    expect(showToast.mock.calls[0]?.[0]).toMatchObject({ type: "error" });
  });
});
