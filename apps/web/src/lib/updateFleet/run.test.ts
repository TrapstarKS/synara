import { WS_METHODS, type MaintenanceInventory } from "@synara/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FleetPlan, FleetPlanRow } from "./plan";
import {
  FLEET_HANDOFF_TIMEOUT_MS,
  FLEET_INSTALL_RETRY_MS,
  buildFleetRunSequence,
  createFleetRunEffects,
  runFleetUpdate,
  type FleetRunEffects,
} from "./run";

type Provider = FleetPlanRow["providers"][number];

const provider = (instanceId: string): Provider =>
  ({
    provider: "codex",
    instanceId,
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    oneClick: true,
  }) as Provider;

function row(
  id: string,
  opts: { local?: boolean; target?: string | null; providers?: string[] } = {},
): FleetPlanRow {
  const target = opts.target === undefined ? "2.0.0" : opts.target;
  return {
    machine: { id, label: id, reachability: "online" },
    isLocal: opts.local ?? false,
    appTargetVersion: target,
    providers: (opts.providers ?? []).map(provider),
    restarts: target !== null,
    restartsLast: opts.local ?? false,
  };
}

function plan(rows: FleetPlanRow[]): FleetPlan {
  return {
    rows,
    skipped: [],
    restartingMachines: 0,
    runningThreads: 0,
    resumableThreads: 0,
    providerUpdateCount: 0,
  };
}

/** Effects that log every call; each can be overridden per test. */
function effects(overrides: Partial<FleetRunEffects> = {}) {
  const log: string[] = [];
  let clock = 0;
  const base: FleetRunEffects = {
    prepare: async (r) => void log.push(`prepare:${r.machine.id}`),
    updateProvider: async (r, p) => void log.push(`provider:${r.machine.id}:${p.instanceId}`),
    readRemoteBusy: async () => ({ busy: false, count: 0 }),
    installRemote: async (r) => {
      log.push(`install:${r.machine.id}`);
      return { kind: "committed" };
    },
    waitForHandoff: async (r) => {
      log.push(`handoff:${r.machine.id}`);
      return "reached";
    },
    installLocal: async () => {
      log.push("local");
      return "installed";
    },
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { log, effects: { ...base, ...overrides } };
}

const run = (rows: FleetPlanRow[], fx: FleetRunEffects, mode: "when-idle" | "now" = "now") =>
  runFleetUpdate({ plan: plan(rows), mode, signal: new AbortController().signal, effects: fx });

const appOf = (state: Awaited<ReturnType<typeof runFleetUpdate>>, id: string) =>
  state.machines.find((m) => m.machineId === id)?.app;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildFleetRunSequence", () => {
  it("puts prepares and providers in parallel, remotes in order and this app last", () => {
    const sequence = buildFleetRunSequence(
      plan([
        row("a", { providers: ["a1"] }),
        row("b", { target: null, providers: ["b1"] }),
        row("c"),
        row("me", { local: true, providers: ["m1"] }),
      ]),
    );
    expect(sequence.parallel.map((s) => `${s.kind}:${s.row.machine.id}`)).toEqual([
      "prepare:a",
      "provider:a",
      "provider:b",
      "prepare:c",
      "prepare:me",
      "provider:me",
    ]);
    expect(sequence.remoteInstalls.map((s) => s.row.machine.id)).toEqual(["a", "c"]);
    expect(sequence.localInstall?.row.machine.id).toBe("me");
  });

  it("has no local install when this app only updates providers", () => {
    const sequence = buildFleetRunSequence(plan([row("me", { local: true, target: null })]));
    expect(sequence.localInstall).toBeNull();
    expect(sequence.remoteInstalls).toEqual([]);
  });
});

describe("runFleetUpdate", () => {
  it("installs a remote only after its own providers, one remote at a time, this app last", async () => {
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => (releaseProvider = resolve));
    let inFlight = 0;
    let maxInFlight = 0;
    const t = effects({
      updateProvider: async (r, p) => {
        if (p.instanceId === "a1") await providerGate;
        t.log.push(`provider:${r.machine.id}:${p.instanceId}`);
      },
      installRemote: async (r) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        t.log.push(`install:${r.machine.id}`);
        await Promise.resolve();
        inFlight -= 1;
        return { kind: "committed" };
      },
    });
    const done = run(
      [row("a", { providers: ["a1"] }), row("b"), row("me", { local: true })],
      t.effects,
    );
    await vi.waitFor(() => expect(t.log).toContain("prepare:b"));
    expect(t.log).not.toContain("install:a");
    releaseProvider();
    const state = await done;

    expect(t.log.indexOf("install:a")).toBeGreaterThan(t.log.indexOf("provider:a:a1"));
    expect(t.log.indexOf("install:b")).toBeGreaterThan(t.log.indexOf("handoff:a"));
    expect(t.log.at(-1)).toBe("local");
    expect(maxInFlight).toBe(1);
    expect(appOf(state, "a")).toEqual({ phase: "done" });
    expect(appOf(state, "b")).toEqual({ phase: "done" });
  });

  it("isolates failures: a failed prepare or install never stops the other machines", async () => {
    const t = effects({
      prepare: async (r) => {
        if (r.machine.id === "a") throw Object.assign(new Error("x"), { code: "download_failed" });
      },
      installRemote: async (r) => {
        t.log.push(`install:${r.machine.id}`);
        if (r.machine.id === "b") throw Object.assign(new Error("x"), { code: "flavor_mismatch" });
        return { kind: "committed" };
      },
      updateProvider: async () => {
        throw new Error("provider broke");
      },
    });
    const state = await run(
      [row("a"), row("b"), row("c", { providers: ["c1"] }), row("me", { local: true })],
      t.effects,
    );
    expect(t.log).not.toContain("install:a");
    expect(appOf(state, "a")).toEqual({ phase: "failed", reason: "prepare:download_failed" });
    expect(appOf(state, "b")).toEqual({ phase: "failed", reason: "flavor_mismatch" });
    expect(appOf(state, "c")).toEqual({ phase: "done" });
    expect(state.machines.find((m) => m.machineId === "c")?.providers).toEqual({ c1: "failed" });
    expect(t.log).toContain("install:c");
    expect(t.log.at(-1)).toBe("local");
  });

  it("does not restart this app while a remote is still installing", async () => {
    const t = effects({
      waitForHandoff: async (r) => (r.machine.id === "a" ? "timeout" : "reached"),
    });
    const state = await run([row("a"), row("b"), row("me", { local: true })], t.effects);
    expect(appOf(state, "a")).toEqual({ phase: "installing", handoff: "timeout" });
    expect(appOf(state, "b")).toEqual({ phase: "done" });
    expect(appOf(state, "me")).toEqual({ phase: "blocked" });
    expect(t.log).not.toContain("local");
  });

  it("records a version that did not stick and still runs this app", async () => {
    const t = effects({ waitForHandoff: async () => "not-applied" });
    const state = await run([row("a"), row("me", { local: true })], t.effects);
    expect(appOf(state, "a")).toEqual({ phase: "not-applied" });
    expect(t.log.at(-1)).toBe("local");
  });

  it("when idle: waits on free status reads and spaces install attempts by the cooldown", async () => {
    const busy = [true, false, false, false];
    const attempts: number[] = [];
    const t = effects({
      readRemoteBusy: async () => ({ busy: busy.shift() ?? false, count: 2 }),
      installRemote: async (_r, input) => {
        attempts.push(t.effects.now());
        expect(input.interruptRunning).toBe(false);
        return attempts.length === 1 ? { kind: "busy", count: 1 } : { kind: "committed" };
      },
    });
    const states: string[] = [];
    const state = await runFleetUpdate({
      plan: plan([row("a")]),
      mode: "when-idle",
      signal: new AbortController().signal,
      effects: t.effects,
      onState: (s) => states.push(s.machines[0]!.app!.phase),
    });
    expect(appOf(state, "a")).toEqual({ phase: "done" });
    expect(attempts).toHaveLength(2);
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(FLEET_INSTALL_RETRY_MS);
    expect(states).toContain("waiting-idle");
  });

  it("now: asks the target to interrupt, and a busy answer is a failure, not a wait", async () => {
    const t = effects({
      installRemote: async (_r, input) => {
        expect(input.interruptRunning).toBe(true);
        return { kind: "busy", count: 3 };
      },
    });
    const state = await run([row("a"), row("me", { local: true })], t.effects, "now");
    expect(appOf(state, "a")).toEqual({ phase: "failed", reason: "busy" });
    expect(t.log.at(-1)).toBe("local");
  });

  it("reports Later from the local step and keeps provider-only machines out of installs", async () => {
    const t = effects({ installLocal: async () => "later" });
    const state = await run(
      [row("a", { target: null, providers: ["a1"] }), row("me", { local: true })],
      t.effects,
    );
    expect(appOf(state, "a")).toBeNull();
    expect(t.log).not.toContain("install:a");
    expect(appOf(state, "me")).toEqual({ phase: "later" });
  });

  it("aborting stops steps that have not started and never installs", async () => {
    const controller = new AbortController();
    const t = effects({
      prepare: async () => {
        controller.abort();
      },
    });
    const state = await runFleetUpdate({
      plan: plan([row("a"), row("me", { local: true, providers: ["m1"] })]),
      mode: "now",
      signal: controller.signal,
      effects: t.effects,
    });
    expect(t.log.filter((l) => l.startsWith("install") || l === "local")).toEqual([]);
    expect(appOf(state, "a")).toEqual({ phase: "cancelled" });
    expect(appOf(state, "me")).toEqual({ phase: "cancelled" });
  });
});

const wire = (status: string, downloadedVersion: string | null) => ({
  supported: true,
  busy: false,
  message: null,
  state: {
    enabled: true,
    status,
    currentVersion: "1.0.0",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "2.0.0",
    downloadedVersion,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    installFailureCount: 0,
    flavor: "production",
    releaseUrl: null,
  },
});

describe("createFleetRunEffects", () => {
  const inventory = (appVersion: string, extra: Partial<MaintenanceInventory> = {}) =>
    ({
      flavor: "production",
      appVersion,
      platform: "darwin",
      updateCapability: "desktop-ipc",
      desktopUpdate: null,
      activeThreadCount: 0,
      providers: [],
      updating: false,
      ...extra,
    }) satisfies MaintenanceInventory;

  function setup(request: (method: string, params: unknown) => unknown) {
    let clock = 0;
    const calls: Array<{ method: string; params: unknown }> = [];
    const release = vi.fn();
    const fx = createFleetRunEffects({
      apiFor: () => ({
        request: (async (method: string, params: unknown) => {
          calls.push({ method, params });
          return request(method, params);
        }) as never,
        retain: () => release,
      }),
      callerFlavor: "production",
      installLocal: async () => "installed",
      wait: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    return { fx, calls, release };
  }
  const signal = new AbortController().signal;

  it("install sends the restart token back on a second call", async () => {
    const status = { supported: true, state: null, busy: false, message: null };
    const t = setup((_m, params) => {
      const p = params as { restartToken?: string };
      return p.restartToken
        ? { accepted: true, status }
        : { accepted: true, status, restartToken: "tok" };
    });
    await expect(
      t.fx.installRemote(row("a"), { expectedVersion: "2.0.0", interruptRunning: false }, signal),
    ).resolves.toEqual({ kind: "committed" });
    expect(t.calls.map((c) => c.params)).toEqual([
      {
        action: "install",
        confirmRestart: true,
        expectedVersion: "2.0.0",
        callerFlavor: "production",
      },
      {
        action: "install",
        confirmRestart: true,
        expectedVersion: "2.0.0",
        restartToken: "tok",
        callerFlavor: "production",
      },
    ]);
    expect(t.release).toHaveBeenCalledOnce();
  });

  it("install reports busy without a second call", async () => {
    const t = setup(() => ({
      accepted: false,
      status: { supported: true, state: null, busy: true, activeThreadCount: 2, message: null },
    }));
    await expect(
      t.fx.installRemote(row("a"), { expectedVersion: "2.0.0", interruptRunning: false }, signal),
    ).resolves.toEqual({ kind: "busy", count: 2 });
    expect(t.calls).toHaveLength(1);
  });

  it("handoff: waits through the drop until the target version answers", async () => {
    const answers: Array<() => unknown> = [
      () => inventory("1.0.0"),
      () => {
        throw new Error("socket closed");
      },
      () => inventory("2.0.0"),
    ];
    const t = setup((method) => {
      expect(method).toBe(WS_METHODS.serverGetMaintenanceInventory);
      return answers.shift()!();
    });
    await expect(t.fx.waitForHandoff(row("a"), "2.0.0", signal)).resolves.toBe("reached");
  });

  it("handoff: back on the old version with the not-applied marker", async () => {
    const answers: Array<() => unknown> = [
      () => {
        throw new Error("socket closed");
      },
      () => inventory("1.0.0", { notAppliedVersion: "2.0.0" }),
    ];
    const t = setup(() => answers.shift()!());
    await expect(t.fx.waitForHandoff(row("a"), "2.0.0", signal)).resolves.toBe("not-applied");
  });

  it("handoff: gives up after the bound", async () => {
    const t = setup(() => {
      throw new Error("offline");
    });
    await expect(t.fx.waitForHandoff(row("a"), "2.0.0", signal)).resolves.toBe("timeout");
    expect(t.calls.length).toBeGreaterThan(1);
    expect(t.calls.length).toBeLessThanOrEqual(FLEET_HANDOFF_TIMEOUT_MS / 5_000 + 1);
  });

  it("prepare resolves only when the expected version is downloaded", async () => {
    const statuses = [wire("downloading", null), wire("downloaded", "2.0.0")];
    const t = setup((method) =>
      method === WS_METHODS.serverDesktopUpdate
        ? { accepted: true, status: wire("checking", null) }
        : statuses.shift(),
    );
    await expect(t.fx.prepare(row("a"), "2.0.0", signal)).resolves.toBeUndefined();
    expect(t.calls[0]).toEqual({
      method: WS_METHODS.serverDesktopUpdate,
      params: { action: "prepare", callerFlavor: "production" },
    });
  });

  it("provider update sends only the known kind and instance", async () => {
    const t = setup(() => ({}));
    await t.fx.updateProvider(row("a"), provider("codex-main"), signal);
    expect(t.calls).toEqual([
      {
        method: WS_METHODS.serverUpdateProvider,
        params: { provider: "codex", instanceId: "codex-main" },
      },
    ]);
    await expect(
      t.fx.updateProvider(row("a"), { ...provider("x"), provider: "evil" as never }, signal),
    ).rejects.toThrow("unsupported_provider");
  });
});
