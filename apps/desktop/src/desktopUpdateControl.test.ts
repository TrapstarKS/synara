// Purpose: Protects updater handoff ordering, client confirmation, and owned-child fencing.
// Layer: Desktop lifecycle boundary tests; no Electron app or installer is launched.
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import type { DesktopUpdateState, ServerDesktopUpdateResult } from "@synara/contracts";
import type { SynaraPackagedDesktopFlavor } from "@synara/shared/desktopIdentity";
import { describe, expect, it, vi } from "vitest";

import { attachDesktopUpdateControl, supportsDesktopUpdateControl } from "./desktopUpdateControl";
import { createInitialDesktopUpdateState } from "./updateMachine";

const SIGNING_KEY = Buffer.alloc(32, 7).toString("base64");
const SHORT_KEY = Buffer.alloc(31, 7).toString("base64");

function fixture(
  options: {
    flavor?: SynaraPackagedDesktopFlavor;
    isPackaged?: boolean;
    platform?: NodeJS.Platform;
    updateSigningPublicKey?: string;
    updaterConfigured?: boolean;
    notAppliedVersion?: string | null;
  } = {},
) {
  const flavor = options.flavor ?? "remote";
  const suffix = flavor === "production" ? "" : `-${flavor}.1`;
  const version = `1.0.1${suffix}`;
  const child = new EventEmitter() as EventEmitter & {
    connected: boolean;
    send: (message: unknown, callback: (error: Error | null) => void) => void;
  };
  child.connected = true;
  const responses: Array<{ id: string; result: ServerDesktopUpdateResult }> = [];
  const callbacks: Array<() => void> = [];
  child.send = (message, callback) => {
    responses.push(message as (typeof responses)[number]);
    callbacks.push(() => callback(null));
  };
  let current = true;
  let installBlockedReason: string | null = null;
  let state: DesktopUpdateState = {
    ...createInitialDesktopUpdateState(
      `1.0.0${suffix}`,
      {
        hostArch: "arm64",
        appArch: "arm64",
        runningUnderArm64Translation: false,
      },
      flavor,
    ),
    enabled: true,
    status: "downloaded",
    downloadedVersion: version,
  };
  const install = vi.fn(async () => undefined);
  const check = vi.fn(async () => {});
  const download = vi.fn(async () => {});
  attachDesktopUpdateControl(child as unknown as ChildProcess, {
    isPackaged: options.isPackaged ?? true,
    platform: options.platform ?? "darwin",
    updateSigningPublicKey: options.updateSigningPublicKey ?? "",
    isCurrentChild: () => current,
    supported: () => options.updaterConfigured ?? true,
    getState: () => state,
    getInstallBlockedReason: () => installBlockedReason,
    getNotAppliedVersion: () => options.notAppliedVersion ?? null,
    check,
    download,
    install,
  });
  let nextId = 0;
  const request = (input: Record<string, unknown>) => {
    child.emit("message", {
      type: "synara:desktop-update:request",
      id: String(++nextId),
      authority: "device-a",
      action: "install",
      expectedVersion: version,
      ...input,
    });
    return responses.at(-1)?.result;
  };
  return {
    child,
    responses,
    callbacks,
    check,
    download,
    install,
    request,
    retire: () => {
      current = false;
    },
    replaceVersion: () => {
      state = { ...state, downloadedVersion: "1.0.2-remote.1" };
    },
    requireRelaunch: () => {
      installBlockedReason = "Restart Synara on the Mac before trying again.";
    },
    resumeDownload: () => {
      state = { ...state, status: "downloading" };
    },
    setState: (patch: Partial<DesktopUpdateState>) => {
      state = { ...state, ...patch };
    },
  };
}

describe("desktop updater control", () => {
  it("reports a boot-time not-applied version only when one exists", () => {
    expect(
      fixture({ notAppliedVersion: "1.0.2-remote.1" }).request({ action: "status" }),
    ).toMatchObject({ accepted: true, status: { notAppliedVersion: "1.0.2-remote.1" } });
    expect(fixture().request({ action: "status" })?.status).not.toHaveProperty("notAppliedVersion");
  });

  it.each(["production", "beta", "remote"] as const)(
    "confirms the %s update and flushes the commit reply before install",
    (flavor) => {
      const f = fixture({ flavor });
      const prepared = f.request({});
      expect(prepared?.accepted).toBe(true);
      expect(prepared?.restartToken).toBeTypeOf("string");
      expect(f.install).not.toHaveBeenCalled();
      f.callbacks.shift()?.();
      f.request({ restartToken: prepared?.restartToken });
      expect(f.install).not.toHaveBeenCalled();
      f.callbacks.shift()?.();
      expect(f.install).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { isPackaged: false },
    { platform: "win32" as const },
    { platform: "win32" as const, updateSigningPublicKey: "not-a-key" },
    { platform: "win32" as const, updateSigningPublicKey: SHORT_KEY },
    { platform: "win32" as const, isPackaged: false, updateSigningPublicKey: SIGNING_KEY },
    { platform: "linux" as const },
    { platform: "linux" as const, updateSigningPublicKey: SIGNING_KEY },
    { updaterConfigured: false },
  ])(
    "refuses checks, downloads and installation when the updater is unavailable: %j",
    (options) => {
      const f = fixture(options);
      for (const action of ["status", "check", "download", "install"]) {
        expect(f.request({ action })).toMatchObject({
          accepted: false,
          status: { supported: false, state: null },
        });
      }
      expect(f.install).not.toHaveBeenCalled();
    },
  );

  it("supports packaged Windows only with a valid embedded update signing key", () => {
    expect(supportsDesktopUpdateControl(true, "win32", SIGNING_KEY)).toBe(true);
    expect(supportsDesktopUpdateControl(true, "win32", ` ${SIGNING_KEY}\n`)).toBe(true);
    expect(supportsDesktopUpdateControl(true, "win32")).toBe(false);
    expect(supportsDesktopUpdateControl(true, "win32", SHORT_KEY)).toBe(false);
    expect(supportsDesktopUpdateControl(false, "win32", SIGNING_KEY)).toBe(false);
    expect(supportsDesktopUpdateControl(true, "darwin")).toBe(true);
  });

  it("serves the install handshake on Windows with an embedded signing key", () => {
    const f = fixture({ platform: "win32", updateSigningPublicKey: SIGNING_KEY });
    expect(f.request({ action: "status" })).toMatchObject({ status: { supported: true } });
    f.callbacks.shift()?.();
    const token = f.request({})?.restartToken;
    expect(token).toEqual(expect.any(String));
    f.callbacks.shift()?.();
    f.request({ restartToken: token });
    f.callbacks.shift()?.();
    expect(f.install).toHaveBeenCalledTimes(1);
  });

  it("binds confirmation to the same device and exact downloaded version", () => {
    const f = fixture();
    const token = f.request({})?.restartToken;
    expect(f.request({ authority: "device-b", restartToken: token })?.accepted).toBe(false);
    expect(f.request({ expectedVersion: "1.0.9-remote.1", restartToken: token })?.accepted).toBe(
      false,
    );
    const freshToken = f.request({})?.restartToken;
    f.replaceVersion();
    expect(f.request({ restartToken: freshToken })?.accepted).toBe(false);
    f.callbacks.forEach((callback) => callback());
    expect(f.install).not.toHaveBeenCalled();
  });

  it("refuses old child messages and fences a child retired while its reply is flushing", () => {
    const f = fixture();
    const token = f.request({})?.restartToken;
    f.callbacks.shift()?.();
    f.request({ restartToken: token });
    f.retire();
    f.callbacks.shift()?.();
    const count = f.responses.length;
    f.request({});
    expect(f.responses).toHaveLength(count);
    expect(f.install).not.toHaveBeenCalled();
  });

  it("consumes the restart token once and ignores malformed IPC", () => {
    const f = fixture();
    const token = f.request({})?.restartToken;
    f.callbacks.shift()?.();
    f.request({ restartToken: token });
    f.request({ restartToken: token });
    expect(f.responses.at(-1)?.result.accepted).toBe(false);
    f.child.emit("message", {
      type: "synara:desktop-update:request",
      id: "bad",
      action: "install",
    });
    f.callbacks.forEach((callback) => callback());
    expect(f.install).toHaveBeenCalledTimes(1);
  });

  it("refuses an updater recovery blocker and a payload that resumes downloading before handoff", () => {
    const blocked = fixture();
    blocked.requireRelaunch();
    expect(blocked.request({})?.status.message).toContain("Restart Synara on the Mac");
    expect(blocked.request({})?.accepted).toBe(false);
    const downloading = fixture();
    const token = downloading.request({})?.restartToken;
    downloading.callbacks.shift()?.();
    downloading.request({ restartToken: token });
    downloading.resumeDownload();
    downloading.callbacks.shift()?.();
    expect(blocked.install).not.toHaveBeenCalled();
    expect(downloading.install).not.toHaveBeenCalled();
  });

  it.each([
    { label: "an equal version", current: "1.0.1-remote.1", downloaded: "1.0.1-remote.1" },
    { label: "a downgrade", current: "1.0.2-remote.1", downloaded: "1.0.1-remote.1" },
    { label: "another channel", current: "1.0.0-remote.1", downloaded: "1.0.1-beta.1" },
  ])("refuses installing $label as not_newer", ({ current, downloaded }) => {
    const f = fixture();
    f.setState({ currentVersion: current, downloadedVersion: downloaded });
    expect(f.request({ expectedVersion: downloaded })).toMatchObject({
      accepted: false,
      refusal: "not_newer",
    });
    expect(f.request({ expectedVersion: downloaded })?.restartToken).toBeUndefined();
    f.callbacks.forEach((callback) => callback());
    expect(f.install).not.toHaveBeenCalled();
  });

  it("refuses a second download or install while an update is in progress", () => {
    const downloading = fixture();
    downloading.resumeDownload();
    for (const action of ["download", "install"]) {
      expect(downloading.request({ action })).toMatchObject({
        accepted: false,
        refusal: "already_updating",
      });
    }
    expect(downloading.request({ action: "check" })?.accepted).toBe(true);

    const committing = fixture();
    const token = committing.request({})?.restartToken;
    committing.callbacks.shift()?.();
    committing.request({ restartToken: token });
    expect(committing.request({ action: "download" })).toMatchObject({
      accepted: false,
      refusal: "already_updating",
    });
  });

  it("keeps the owner's confirmed install free of refusals", () => {
    const f = fixture({ flavor: "production" });
    const prepared = f.request({});
    expect(prepared).toMatchObject({ accepted: true });
    expect(prepared?.refusal).toBeUndefined();
  });

  it("prepares by checking then downloading, without a token or install", async () => {
    const f = fixture();
    f.setState({ status: "idle", downloadedVersion: null });
    f.check.mockImplementationOnce(async () => {
      f.setState({ status: "available", availableVersion: "1.0.1-remote.1", checkedAt: "t1" });
    });
    f.download.mockImplementationOnce(async () => {
      f.setState({ status: "downloaded", downloadedVersion: "1.0.1-remote.1" });
    });
    const prepared = f.request({ action: "prepare", expectedVersion: undefined });
    expect(prepared).toMatchObject({ accepted: true });
    expect(prepared?.restartToken).toBeUndefined();
    await vi.waitFor(() => expect(f.download).toHaveBeenCalledTimes(1));
    expect(f.check).toHaveBeenCalledTimes(1);
    const status = f.request({ action: "status" });
    expect(status?.status.state).toMatchObject({
      status: "downloaded",
      downloadedVersion: "1.0.1-remote.1",
    });
    f.callbacks.forEach((callback) => callback());
    expect(f.install).not.toHaveBeenCalled();
  });

  it("prepare stops after two checks that never report their own result", async () => {
    const f = fixture();
    expect(f.request({ action: "prepare" })?.accepted).toBe(true);
    await vi.waitFor(() => expect(f.check).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(f.check).toHaveBeenCalledTimes(2);
    expect(f.download).not.toHaveBeenCalled();
  });

  it("refuses to install the version that did not apply on the last restart", () => {
    const f = fixture({ notAppliedVersion: "1.0.1-remote.1" });
    expect(f.request({})).toMatchObject({ accepted: false });
    expect(f.request({})?.restartToken).toBeUndefined();
  });

  it("prepare skips the download when nothing is available and refuses while downloading", async () => {
    const f = fixture();
    f.check.mockImplementationOnce(async () => {
      f.setState({ status: "up-to-date", downloadedVersion: null, checkedAt: "t1" });
    });
    expect(f.request({ action: "prepare" })?.accepted).toBe(true);
    await vi.waitFor(() => expect(f.check).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(f.download).not.toHaveBeenCalled();
    f.resumeDownload();
    expect(f.request({ action: "prepare" })).toMatchObject({
      accepted: false,
      refusal: "already_updating",
    });
  });
});
