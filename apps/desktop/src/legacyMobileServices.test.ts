import { describe, expect, it, vi } from "vitest";

import {
  type LegacyServiceCommandResult,
  type LegacyServiceHost,
  packagedAppRoot,
  retireLegacyMobileService,
} from "./legacyMobileServices";

const HOME = "/Users/owner";
const APP = "/Applications/Synara.app";
const LOCK = `${HOME}/.synara-mobile/server.lock`;
const LEGACY_SCRIPT = `${HOME}/Library/Application Support/SynaraVpsCompanion/server.mjs`;
const AGENTS = `${HOME}/Library/LaunchAgents`;

function launchctlPrint(label: string, pid: number | null, script: string): string {
  return [
    `gui/501/${label} = {`,
    `\tactive count = 1`,
    `\tpath = ${AGENTS}/${label}.plist`,
    `\tstate = running`,
    `\tprogram = /usr/local/bin/node`,
    `\targuments = {`,
    `\t\t/usr/local/bin/node`,
    `\t\t${script}`,
    `\t}`,
    ...(pid === null ? [] : [`\tpid = ${pid}`]),
    `}`,
  ].join("\n");
}

interface FakeOptions {
  readonly platform?: NodeJS.Platform;
  readonly jobs?: Record<string, string>;
  readonly files?: Record<string, string>;
  readonly windowsTask?: string;
  readonly failBootout?: boolean;
}

const ok = (stdout = ""): LegacyServiceCommandResult => ({ code: 0, stdout, stderr: "" });

function fakeHost(options: FakeOptions = {}) {
  const files = new Map(Object.entries(options.files ?? {}));
  const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
  const host: LegacyServiceHost = {
    platform: options.platform ?? "darwin",
    uid: 501,
    homeDirectory: HOME,
    run: vi.fn(async (command: string, args: ReadonlyArray<string>) => {
      calls.push({ command, args });
      if (command === "/bin/launchctl") {
        const [verb, target] = args;
        const label = target!.slice("gui/501/".length);
        if (verb === "print") {
          const job = options.jobs?.[label];
          return job
            ? ok(job)
            : { code: 113, stdout: "", stderr: `Could not find service "${label}"` };
        }
        if (verb === "bootout")
          return options.failBootout ? { code: 5, stdout: "", stderr: "Boot-out failed" } : ok();
      }
      const script = args.at(-1) ?? "";
      if (script.includes("ConvertTo-Json")) return ok(options.windowsTask ?? "null");
      if (script.includes("Disable-ScheduledTask")) return ok();
      return { code: 1, stdout: "", stderr: "unexpected command" };
    }),
    readText: vi.fn(async (path: string) => files.get(path) ?? null),
    exists: vi.fn(async (path: string) => files.has(path)),
    rename: vi.fn(async (from: string, to: string) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    }),
  };
  return { host, files, calls };
}

const lock = (pid: number, entryPath?: string) =>
  JSON.stringify({ version: 1, pid, ...(entryPath ? { entryPath } : {}), token: "t" });

const windowsTask = (script: string, state = "Running") =>
  JSON.stringify({
    state,
    actions: [{ execute: "C:\\node\\node.exe", arguments: `"${script}" run` }],
  });

describe("retiring a legacy phone companion", () => {
  it("boots out the legacy VPS LaunchAgent that holds the lock and keeps its plist", async () => {
    const plist = `${AGENTS}/com.synara.vps.companion.plist`;
    const { host, files, calls } = fakeHost({
      jobs: { "com.synara.vps.companion": launchctlPrint("x", 4242, LEGACY_SCRIPT) },
      files: { [LOCK]: "4242", [plist]: "<plist/>", [LEGACY_SCRIPT]: "old companion" },
    });
    const log = vi.fn();
    const retired = await retireLegacyMobileService({
      holderPid: 4242,
      appRoot: APP,
      lockPath: LOCK,
      host,
      log,
    });
    expect(retired).toEqual(["com.synara.vps.companion"]);
    expect(calls.filter((call) => call.args[0] === "bootout")).toEqual([
      { command: "/bin/launchctl", args: ["bootout", "gui/501/com.synara.vps.companion"] },
    ]);
    expect(files.has(plist)).toBe(false);
    expect(files.get(`${plist}.disabled-by-synara`)).toBe("<plist/>");
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(
        /retired legacy LaunchAgent com\.synara\.vps\.companion .*no multi-device bridge/,
      ),
    );
  });

  it("never overwrites an earlier retired plist", async () => {
    const plist = `${AGENTS}/com.synara.vps.companion.plist`;
    const { host, files } = fakeHost({
      jobs: { "com.synara.vps.companion": launchctlPrint("x", 4242, LEGACY_SCRIPT) },
      files: {
        [plist]: "<new/>",
        [`${plist}.disabled-by-synara`]: "<old/>",
        [LEGACY_SCRIPT]: "server.on('/mobile/bridge')",
      },
    });
    await retireLegacyMobileService({
      holderPid: 4242,
      appRoot: APP,
      lockPath: LOCK,
      host,
      log: vi.fn(),
    });
    expect(files.get(`${plist}.disabled-by-synara`)).toBe("<old/>");
    expect([...files.values()]).toContain("<new/>");
    expect(files.has(plist)).toBe(false);
  });

  it("matches the holder by the lock's entry path when the job PID is a wrapper", async () => {
    const { host } = fakeHost({
      jobs: { "com.synara.mobile.companion": launchctlPrint("x", 77, LEGACY_SCRIPT) },
      files: { [LOCK]: lock(4242, LEGACY_SCRIPT) },
    });
    const retired = await retireLegacyMobileService({
      holderPid: 4242,
      appRoot: APP,
      lockPath: LOCK,
      host,
      log: vi.fn(),
    });
    expect(retired).toEqual(["com.synara.mobile.companion"]);
  });

  it("leaves a historical label that runs from inside the app bundle", async () => {
    const bundled = `${APP}/Contents/Resources/mobile-remote/server.mjs`;
    const { host, calls } = fakeHost({
      jobs: { "com.synara.mobile.companion": launchctlPrint("x", 4242, bundled) },
    });
    const log = vi.fn();
    const retired = await retireLegacyMobileService({
      holderPid: 4242,
      appRoot: APP,
      lockPath: LOCK,
      host,
      log,
    });
    expect(retired).toEqual([]);
    expect(calls.some((call) => call.args[0] === "bootout")).toBe(false);
    expect(host.rename).not.toHaveBeenCalled();
  });

  it("never touches a known label that is not the holder, nor any other process", async () => {
    const { host, calls } = fakeHost({
      jobs: { "com.synara.vps.companion": launchctlPrint("x", 999, LEGACY_SCRIPT) },
      files: { [LOCK]: lock(4242, "/somewhere/else/server.mjs") },
    });
    const log = vi.fn();
    const retired = await retireLegacyMobileService({
      holderPid: 4242,
      appRoot: APP,
      lockPath: LOCK,
      host,
      log,
    });
    expect(retired).toEqual([]);
    expect(calls.every((call) => call.args[0] === "print")).toBe(true);
    expect(calls.map((call) => call.args[1])).toEqual([
      "gui/501/com.synara.vps.companion",
      "gui/501/com.synara.mobile.companion",
      "gui/501/com.synara.mobile.backend",
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("not a known legacy service"));
  });

  it("keeps the plist in place when bootout fails", async () => {
    const plist = `${AGENTS}/com.synara.vps.companion.plist`;
    const { host, files } = fakeHost({
      jobs: { "com.synara.vps.companion": launchctlPrint("x", 4242, LEGACY_SCRIPT) },
      files: { [plist]: "<plist/>" },
      failBootout: true,
    });
    const retired = await retireLegacyMobileService({
      holderPid: 4242,
      appRoot: APP,
      lockPath: LOCK,
      host,
      log: vi.fn(),
    });
    expect(retired).toEqual([]);
    expect(files.has(plist)).toBe(true);
  });

  describe("on Windows", () => {
    const appRoot = "C:\\Users\\owner\\AppData\\Local\\Programs\\Synara";
    const checkout = "C:\\src\\synara\\extensions\\mobile-remote";
    const lockPath = "C:\\Users\\owner\\.synara-mobile\\server.lock";

    it("disables and stops the task that runs a checkout's companion holding the lock", async () => {
      const { host, calls } = fakeHost({
        platform: "win32",
        windowsTask: windowsTask(`${checkout}\\service.mjs`),
        files: { [lockPath]: lock(4242, `${checkout.toUpperCase()}\\server.mjs`) },
      });
      const log = vi.fn();
      const retired = await retireLegacyMobileService({
        holderPid: 4242,
        appRoot,
        lockPath,
        host,
        log,
      });
      expect(retired).toEqual(["Synara Mobile Remote"]);
      const scripts = calls.map((call) => call.args.at(-1) ?? "");
      expect(scripts).toHaveLength(2);
      expect(scripts[1]).toContain("Disable-ScheduledTask");
      expect(scripts[1]).toContain("TaskName -eq 'Synara Mobile Remote'");
      expect(scripts.join("\n")).not.toMatch(/taskkill|Stop-Process|Unregister/);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("disabled and stopped legacy task"));
    });

    it("accepts an old PID-only lock only while the task runs", async () => {
      const running = fakeHost({
        platform: "win32",
        windowsTask: windowsTask(`${checkout}\\service.mjs`),
        files: { [lockPath]: "4242" },
      });
      expect(
        await retireLegacyMobileService({
          holderPid: 4242,
          appRoot,
          lockPath,
          host: running.host,
          log: vi.fn(),
        }),
      ).toEqual(["Synara Mobile Remote"]);
      const ready = fakeHost({
        platform: "win32",
        windowsTask: windowsTask(`${checkout}\\service.mjs`, "Ready"),
        files: { [lockPath]: "4242" },
      });
      expect(
        await retireLegacyMobileService({
          holderPid: 4242,
          appRoot,
          lockPath,
          host: ready.host,
          log: vi.fn(),
        }),
      ).toEqual([]);
      expect(ready.calls).toHaveLength(1);
    });

    it("leaves the task alone when it runs from the installed app or another holder has the lock", async () => {
      for (const options of [
        {
          windowsTask: windowsTask(`${appRoot}\\resources\\mobile-remote\\service.mjs`),
          files: { [lockPath]: lock(4242, `${appRoot}\\resources\\mobile-remote\\server.mjs`) },
        },
        {
          windowsTask: windowsTask(`${checkout}\\service.mjs`),
          files: { [lockPath]: lock(4242, "C:\\other\\server.mjs") },
        },
        { windowsTask: "null", files: { [lockPath]: lock(4242) } },
      ]) {
        const { host, calls } = fakeHost({ platform: "win32", ...options });
        expect(
          await retireLegacyMobileService({
            holderPid: 4242,
            appRoot,
            lockPath,
            host,
            log: vi.fn(),
          }),
        ).toEqual([]);
        expect(calls).toHaveLength(1);
      }
    });
  });

  it("does nothing on Linux", async () => {
    const { host, calls } = fakeHost({ platform: "linux" });
    expect(
      await retireLegacyMobileService({
        holderPid: 1,
        appRoot: "/opt/Synara",
        lockPath: LOCK,
        host,
        log: vi.fn(),
      }),
    ).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("derives the installed app root from the resources path", () => {
    expect(packagedAppRoot(`${APP}/Contents/Resources`, "darwin")).toBe(APP);
    expect(packagedAppRoot("/opt/Synara/resources", "linux")).toBe("/opt/Synara");
  });
});
