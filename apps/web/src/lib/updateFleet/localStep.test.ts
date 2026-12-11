import type { ServerDesktopUpdateStatus } from "@synara/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LOCAL_UPDATE_COUNTDOWN_MS,
  type LocalUpdateMode,
  type LocalUpdateStepState,
  runLocalUpdateLast,
} from "./localStep";

const idle = { busy: false, activeThreadCount: 0 } as ServerDesktopUpdateStatus;
const busy = (n: number) => ({ busy: true, activeThreadCount: n }) as ServerDesktopUpdateStatus;

function setup(
  mode: LocalUpdateMode,
  statuses: Array<ServerDesktopUpdateStatus | null>,
  onWait?: (ms: number, controller: AbortController) => void,
) {
  const controller = new AbortController();
  const states: LocalUpdateStepState[] = [];
  const install = vi.fn();
  const restartWithResume = vi.fn(async (run: () => void) => run());
  const readStatus = vi.fn(async () => (statuses.length > 1 ? statuses.shift()! : statuses[0]!));
  const run = runLocalUpdateLast({
    mode,
    signal: controller.signal,
    effects: {
      install,
      readStatus,
      restartWithResume,
      wait: async (ms) => onWait?.(ms, controller),
      onState: (state) => states.push(state),
    },
  });
  return { run, install, restartWithResume, readStatus, states };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runLocalUpdateLast", () => {
  it("now: counts down 5 s, then installs through the resume path", async () => {
    const t = setup("now", [busy(2)]);
    await expect(t.run).resolves.toBe("installed");
    expect(t.states.filter((s) => s.phase === "countdown").map((s) => s.remainingMs)).toEqual([
      5000, 4000, 3000, 2000, 1000,
    ]);
    expect(t.states.at(-1)).toEqual({ phase: "installing" });
    expect(t.restartWithResume).toHaveBeenCalledWith(t.install);
    expect(t.install).toHaveBeenCalledTimes(1);
    expect(t.readStatus).not.toHaveBeenCalled();
  });

  it.each<LocalUpdateMode>(["now", "when-idle"])(
    "%s: Later during the countdown never installs",
    async (mode) => {
      let ticks = 0;
      const t = setup(mode, [idle], (_ms, controller) => {
        if (++ticks === 2) controller.abort();
      });
      await expect(t.run).resolves.toBe("later");
      expect(t.install).not.toHaveBeenCalled();
      expect(t.restartWithResume).not.toHaveBeenCalled();
      expect(t.states.some((s) => s.phase === "installing")).toBe(false);
    },
  );

  it("when-idle: waits for an idle answer, then installs without the resume path", async () => {
    const t = setup("when-idle", [busy(3), busy(1), idle]);
    await expect(t.run).resolves.toBe("installed");
    expect(t.states.filter((s) => s.phase === "waiting")).toEqual([
      { phase: "waiting", count: 3 },
      { phase: "waiting", count: 1 },
    ]);
    expect(t.install).toHaveBeenCalledTimes(1);
    expect(t.restartWithResume).not.toHaveBeenCalled();
  });

  it("when-idle: Update now while threads keep running restarts through the resume path", async () => {
    const controller = new AbortController();
    const installNow = new AbortController();
    const states: LocalUpdateStepState[] = [];
    const install = vi.fn();
    const restartWithResume = vi.fn(async (run: () => void) => run());
    let waits = 0;
    const run = runLocalUpdateLast({
      mode: "when-idle",
      signal: controller.signal,
      installNow: installNow.signal,
      effects: {
        install,
        // Threads never finish: without Update now this would wait forever.
        readStatus: async () => busy(4),
        restartWithResume,
        wait: async () => {
          waits += 1;
          if (waits === 3) installNow.abort();
        },
        onState: (state) => states.push(state),
      },
    });
    await expect(run).resolves.toBe("installed");
    expect(states.filter((s) => s.phase === "waiting").length).toBeGreaterThan(0);
    expect(states.at(-1)).toEqual({ phase: "installing" });
    expect(restartWithResume).toHaveBeenCalledWith(install);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("when-idle: an unreadable status keeps waiting until Later", async () => {
    let waits = 0;
    const t = setup("when-idle", [null], (_ms, controller) => {
      if (++waits === 3) controller.abort();
    });
    await expect(t.run).resolves.toBe("later");
    expect(t.states).toEqual(Array(3).fill({ phase: "waiting", count: null }));
    expect(t.install).not.toHaveBeenCalled();
  });

  it("when-idle: work that starts during the countdown goes back to waiting", async () => {
    const t = setup("when-idle", [idle, busy(1), busy(1), idle, idle]);
    await expect(t.run).resolves.toBe("installed");
    const phases = t.states.map((s) => s.phase);
    expect(phases.filter((p) => p === "countdown")).toHaveLength(
      2 * (LOCAL_UPDATE_COUNTDOWN_MS / 1000),
    );
    expect(phases).toContain("waiting");
    expect(t.install).toHaveBeenCalledTimes(1);
  });
});
