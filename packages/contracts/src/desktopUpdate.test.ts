import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { MaintenanceInventory, ServerDesktopUpdateStatus } from "./desktopUpdate";
import { WS_METHODS } from "./ws";

const decode = Schema.decodeUnknownSync(ServerDesktopUpdateStatus);
const base = { supported: true, state: null, busy: false, message: null };

describe("ServerDesktopUpdateStatus", () => {
  it("decodes a status without activeThreadCount (older senders)", () => {
    expect(decode(base)).toEqual(base);
  });

  it("decodes activeThreadCount and rejects negative counts", () => {
    expect(decode({ ...base, busy: true, activeThreadCount: 2 }).activeThreadCount).toBe(2);
    expect(() => decode({ ...base, activeThreadCount: -1 })).toThrow();
  });
});

describe("MaintenanceInventory", () => {
  const decodeInventory = Schema.decodeUnknownSync(MaintenanceInventory);
  const inventory = {
    flavor: "production",
    appVersion: "1.0.51",
    platform: "darwin",
    updateCapability: "desktop-ipc",
    desktopUpdate: null,
    activeThreadCount: 0,
    providers: [
      {
        provider: "codex",
        instanceId: "codex",
        currentVersion: "0.1.0",
        latestVersion: null,
        oneClick: true,
      },
    ],
    updating: false,
  };

  it("decodes a payload without the optional keys", () => {
    expect(decodeInventory(inventory)).toEqual(inventory);
  });

  it("decodes the optional keys and rejects an unknown platform", () => {
    const full = {
      ...inventory,
      unsupportedReason: "Updates are managed by the package manager.",
      continuesThreads: true,
      notAppliedVersion: "1.0.52",
      providers: [{ ...inventory.providers[0], oneClick: false, manualReason: "Unknown install" }],
    };
    expect(decodeInventory(full)).toEqual(full);
    expect(() => decodeInventory({ ...inventory, platform: "freebsd" })).toThrow();
  });
});

describe("WS_METHODS", () => {
  it("exposes server.getMaintenanceInventory", () => {
    expect(WS_METHODS.serverGetMaintenanceInventory).toBe("server.getMaintenanceInventory");
  });
});
