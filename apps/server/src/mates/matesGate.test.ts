import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@synara/contracts";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as proRegistry from "../proEntitlementRegistry";
import {
  emitProEntitlementChange,
  registerProEntitlement,
  type ProEntitlement,
  type ProEntitlementSource,
} from "../proEntitlementRegistry";

const state = vi.hoisted(() => ({ flavor: "production" as string, groups: true, local: false }));

vi.mock("../betaFeatureGate", () => ({
  get SERVER_DESKTOP_FLAVOR() {
    return state.flavor;
  },
  isServerBetaFeatureEnabled: () => true,
  isLocalDesktopBuild: () => state.local,
}));

vi.mock("../projectAgent/groupsBetaGate", () => ({
  isServerGroupsEnabled: () => state.groups,
}));

// The shared Pro decision, spied through: every read the gate makes is counted.
vi.mock("../proEntitlementRegistry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../proEntitlementRegistry")>();
  return {
    ...actual,
    currentProEntitlement: vi.fn(actual.currentProEntitlement),
    settledProEntitlement: vi.fn(actual.settledProEntitlement),
    onProEntitlementChange: vi.fn(actual.onProEntitlementChange),
  };
});

import {
  altoRefusal,
  checkServerAltoAccess,
  checkServerAltoDecision,
  isServerMatesEnabled,
  onServerAltoAccessRevoked,
  requiresServerAlto,
  requiresServerAltoForChatRecaps,
  syncServerMatesSetting,
} from "./matesGate";

/** A settings service as the gate sees it, holding `mates.enabled`. */
function settingsWith(enabled: boolean) {
  const start = vi.fn();
  return {
    start,
    service: {
      start: Effect.sync(() => start()),
      getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, mates: { enabled } }),
    },
  };
}

const load = (enabled: boolean) =>
  Effect.runPromise(syncServerMatesSetting(settingsWith(enabled).service));

describe("fork Mates gate (mates.enabled)", () => {
  beforeEach(async () => {
    state.flavor = "production";
    state.groups = true;
    await load(false);
    vi.mocked(proRegistry.currentProEntitlement).mockClear();
    vi.mocked(proRegistry.settledProEntitlement).mockClear();
    vi.mocked(proRegistry.onProEntitlementChange).mockClear();
  });
  afterEach(async () => {
    await load(false);
  });

  it("is off until the settings load, then on with the default settings", async () => {
    vi.resetModules();
    const fresh = await import("./matesGate");
    expect(fresh.isServerMatesEnabled()).toBe(false);
    expect(DEFAULT_SERVER_SETTINGS.mates.enabled).toBe(true);
    await Effect.runPromise(
      fresh.syncServerMatesSetting({
        start: Effect.void,
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
    );
    expect(fresh.isServerMatesEnabled()).toBe(true);
  });

  it("starts the settings, then follows mates.enabled", async () => {
    const on = settingsWith(true);
    expect(await Effect.runPromise(syncServerMatesSetting(on.service))).toBe(true);
    expect(on.start).toHaveBeenCalledTimes(1);
    expect(isServerMatesEnabled()).toBe(true);
    await load(false);
    expect(isServerMatesEnabled()).toBe(false);
  });

  it("needs Hubs as well", async () => {
    await load(true);
    state.groups = false;
    expect(isServerMatesEnabled()).toBe(false);
  });

  it("leaves Mates off when the settings cannot be read", async () => {
    await load(true);
    const failure = new ServerSettingsError({ settingsPath: "settings.json", detail: "broken" });
    const enabled = await Effect.runPromise(
      syncServerMatesSetting({ start: Effect.fail(failure), getSettings: Effect.fail(failure) }),
    );
    expect(enabled).toBe(false);
    expect(isServerMatesEnabled()).toBe(false);
  });

  it.each(["production", "unknown", "remote", "canary", "development", "cua"])(
    "turns on by config alone on the %s flavor (desktop or headless), never asking for Alto",
    async (flavor) => {
      state.flavor = flavor;
      await load(true);
      expect(isServerMatesEnabled()).toBe(true);
      expect(requiresServerAlto()).toBe(false);
    },
  );

  it("fork gate does not call the Account API", async () => {
    let reads = 0;
    registerProEntitlement({
      current: () => {
        reads += 1;
        return { pro: false, reason: "not-subscribed", validUntil: null };
      },
      refresh: async () => {
        reads += 1;
      },
      signedOut: () => undefined,
      observe: () => undefined,
      settled: async () => {
        reads += 1;
      },
    });
    try {
      for (const flavor of ["production", "unknown", "remote"]) {
        state.flavor = flavor;
        await load(true);
        expect(isServerMatesEnabled()).toBe(true);
        expect(requiresServerAlto()).toBe(false);
        await load(false);
        expect(isServerMatesEnabled()).toBe(false);
      }
      expect(reads).toBe(0);
      expect(proRegistry.currentProEntitlement).not.toHaveBeenCalled();
      expect(proRegistry.settledProEntitlement).not.toHaveBeenCalled();
      expect(proRegistry.onProEntitlementChange).not.toHaveBeenCalled();
    } finally {
      registerProEntitlement(undefined);
    }
  });
});

const PRO: ProEntitlement = { pro: true, reason: "pro", validUntil: "2026-12-31T00:00:00.000Z" };
const LOCKED: ProEntitlement = { pro: false, reason: "not-subscribed", validUntil: null };

function fakeMonitor(initial: ProEntitlement) {
  let decision = initial;
  let inFlight: Promise<void> | undefined;
  const set = (next: ProEntitlement) => {
    decision = next;
    emitProEntitlementChange();
  };
  const source: ProEntitlementSource = {
    current: () => decision,
    refresh: async () => undefined,
    signedOut: () => set({ pro: false, reason: "signed-out", validUntil: null }),
    observe: () => undefined,
    settled: () => inFlight ?? Promise.resolve(),
  };
  registerProEntitlement(source);
  return {
    source,
    set,
    read(next: ProEntitlement): () => void {
      let land: (() => void) | undefined;
      inFlight = new Promise<void>((resolve) => {
        land = () => {
          inFlight = undefined;
          set(next);
          resolve();
        };
      });
      return () => land?.();
    },
  };
}

describe("chat recap access", () => {
  beforeEach(() => {
    state.flavor = "production";
  });
  afterEach(() => {
    registerProEntitlement(undefined);
  });

  it("allows local desktop recaps without granting account access", () => {
    try {
      state.local = true;
      expect(requiresServerAltoForChatRecaps()).toBe(false);
      expect(proRegistry.currentProEntitlement().pro).toBe(false);
    } finally {
      state.local = false;
    }
  });

  it.each(["canary", "development"])("leaves chat recaps free on the %s flavor", (flavor) => {
    state.flavor = flavor;
    expect(requiresServerAltoForChatRecaps()).toBe(false);
  });

  it.each(["production", "unknown", "remote", "beta"])(
    "requires Alto for chat recaps on the %s flavor",
    (flavor) => {
      state.flavor = flavor;
      expect(requiresServerAltoForChatRecaps()).toBe(true);
    },
  );

  it("answers no while no monitor is registered", async () => {
    expect(await checkServerAltoAccess()).toBe(false);
  });

  it("follows the Pro decision, which keeps a confirmed plan through an Account API outage", async () => {
    const monitor = fakeMonitor(PRO);
    expect(await checkServerAltoAccess()).toBe(true);
    monitor.set(LOCKED);
    expect(await checkServerAltoAccess()).toBe(false);
  });

  it("waits for a billing read in flight, so a checkout reaches the next request", async () => {
    const monitor = fakeMonitor(LOCKED);
    const finish = monitor.read(PRO);
    let answered = false;
    const check = checkServerAltoAccess().then((granted) => {
      answered = true;
      return granted;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(answered).toBe(false);
    finish();
    expect(await check).toBe(true);
  });

  it("waits for a billing read in flight, so a cancellation denies the next request", async () => {
    const monitor = fakeMonitor(PRO);
    const finish = monitor.read(LOCKED);
    let answered = false;
    const check = checkServerAltoAccess().then((granted) => {
      answered = true;
      return granted;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(answered).toBe(false);
    finish();
    expect(await check).toBe(false);
  });

  it("a slow verification supersedes an earlier denial, regardless of renewal", async () => {
    const monitor = fakeMonitor(LOCKED);
    const finish = monitor.read(PRO);
    vi.useFakeTimers();
    try {
      const decision = checkServerAltoDecision();
      await vi.advanceTimersByTimeAsync(10000);
      expect(altoRefusal("buy", await decision).code).toBe("billing-pending");
      finish();
      expect(await checkServerAltoAccess()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("only requests payment on confirmed absence", () => {
    expect(altoRefusal("buy", "not-subscribed").code).toBe("subscription-required");
    expect(altoRefusal("buy", "signed-out").code).toBe("sign-in-required");
    expect(altoRefusal("buy", "expired").code).toBe("billing-unavailable");
    expect(altoRefusal("buy", "unverified").code).toBe("billing-unavailable");
  });

  it("tells listeners when access is lost, not when it is granted", () => {
    const monitor = fakeMonitor(PRO);
    const revoked = vi.fn();
    const stop = onServerAltoAccessRevoked(revoked);
    monitor.set(LOCKED);
    expect(revoked).toHaveBeenCalledTimes(1);
    monitor.set(PRO);
    expect(revoked).toHaveBeenCalledTimes(1);
    monitor.source.signedOut();
    expect(revoked).toHaveBeenCalledTimes(2);
    stop();
    monitor.set(PRO);
    monitor.set(LOCKED);
    expect(revoked).toHaveBeenCalledTimes(2);
  });
});
