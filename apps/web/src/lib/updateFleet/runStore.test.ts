import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));

import type { FleetPlan, FleetPlanRow } from "./plan";
import type { FleetRunEffects } from "./run";
import {
  FLEET_RESULT_CAPSULE_MS,
  dismissFleetRun,
  retryFleetRun,
  startFleetUpdate,
  useUpdateFleetRunStore,
} from "./runStore";

function row(id: string): FleetPlanRow {
  return {
    machine: { id, label: `Label ${id}`, reachability: "online" },
    isLocal: false,
    appTargetVersion: "2.0.0",
    providers: [],
    restarts: true,
    restartsLast: false,
  };
}

const plan: FleetPlan = {
  rows: [row("pc")],
  skipped: [],
  restartingMachines: 1,
  runningThreads: 0,
  resumableThreads: 0,
  providerUpdateCount: 0,
};

function effects(overrides: Partial<FleetRunEffects> = {}): FleetRunEffects {
  return {
    prepare: async () => {},
    updateProvider: async () => {},
    readRemoteBusy: async () => ({ busy: false, count: 0 }),
    installRemote: async () => ({ kind: "committed" }),
    waitForHandoff: async () => "reached",
    installLocal: async () => "installed",
    wait: async () => {},
    now: () => 0,
    ...overrides,
  };
}

const storage = { save: vi.fn(), clear: vi.fn() };

beforeEach(() => {
  useUpdateFleetRunStore.setState(useUpdateFleetRunStore.getInitialState(), true);
});

afterEach(() => {
  dismissFleetRun();
  useUpdateFleetRunStore.setState(useUpdateFleetRunStore.getInitialState(), true);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function settled() {
  // The run's own promise resolves after its final view is published.
  await useUpdateFleetRunStore.getState().session?.controller.done;
  expect(useUpdateFleetRunStore.getState().session?.view.finished).toBe(true);
}

describe("startFleetUpdate", () => {
  it("runs one fleet update at a time and keeps the labels for the capsule", async () => {
    const gate: { release?: () => void } = {};
    const prepare = () =>
      new Promise<void>((resolve) => {
        gate.release = resolve;
      });
    const showToast = vi.fn();
    const fx = effects({ prepare });
    expect(
      startFleetUpdate({
        plan,
        mode: "when-idle",
        flavor: "production",
        effects: fx,
        storage,
        showToast,
      }),
    ).toBe(true);
    const session = useUpdateFleetRunStore.getState().session;
    expect(session?.labels).toEqual({ pc: "Label pc" });
    expect(session?.view.state.machines.map((m) => m.machineId)).toEqual(["pc"]);
    expect(
      startFleetUpdate({
        plan,
        mode: "now",
        flavor: "production",
        effects: fx,
        storage,
        showToast,
      }),
    ).toBe(false);

    gate.release?.();
    await settled();
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it("hides the finished capsule after a while", async () => {
    vi.useFakeTimers();
    startFleetUpdate({
      plan,
      mode: "when-idle",
      flavor: "production",
      effects: effects(),
      storage,
      showToast: vi.fn(),
    });
    await settled();
    vi.advanceTimersByTime(FLEET_RESULT_CAPSULE_MS - 1);
    expect(useUpdateFleetRunStore.getState().session).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(useUpdateFleetRunStore.getState().session).toBeNull();
  });

  it("Retry closes the run and hands its result to the caller", async () => {
    const retry = vi.fn();
    startFleetUpdate({
      plan,
      mode: "when-idle",
      flavor: "production",
      effects: effects({ prepare: async () => Promise.reject(new Error("boom")) }),
      storage,
      showToast: vi.fn(),
      retry,
    });
    await settled();
    retryFleetRun();
    expect(useUpdateFleetRunStore.getState().session).toBeNull();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(retry.mock.calls[0]?.[0].machines[0].app.phase).toBe("failed");
  });
});
