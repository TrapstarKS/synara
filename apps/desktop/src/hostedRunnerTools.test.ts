import { execFileSync } from "node:child_process";
import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hostedRunnerAccountEnvironment,
  hostedRunnerXcrunScript,
  prepareHostedRunnerTools,
} from "./hostedRunnerTools";
import { hostedRunnerEnvironment } from "./hostedWorkspaceRunner";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => FS.rm(directory, { recursive: true, force: true })),
  );
});

async function fixture() {
  const directory = await FS.mkdtemp(Path.join(OS.tmpdir(), "synara-runner-tools-"));
  directories.push(directory);
  return directory;
}

describe("hosted runner account environment", () => {
  it("uses the native macOS account without forcing a custom Claude Keychain namespace", () => {
    const environment = hostedRunnerEnvironment("/isolated", {});
    const result = hostedRunnerAccountEnvironment(
      environment,
      { HOME: "/inherited", ANTHROPIC_API_KEY: "private", OPENAI_API_KEY: "private" },
      "/Users/person",
      "darwin",
    );
    expect(result.HOME).toBe("/Users/person");
    expect(result.USERPROFILE).toBe("/Users/person");
    expect(result.APPDATA).toBeUndefined();
    expect(result.LOCALAPPDATA).toBeUndefined();
    expect(result.CODEX_HOME).toBeUndefined();
    expect(result.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(result.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
    expect(result.ANTHROPIC_API_KEY).toBeUndefined();
    expect(result.OPENAI_API_KEY).toBeUndefined();
    expect(result.SYNARA_HOME).toBe(environment.SYNARA_HOME);
    expect(environment.HOME).toBe("/isolated");
  });

  it("preserves only explicitly configured account directories", () => {
    const result = hostedRunnerAccountEnvironment(
      { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/isolated/secure" },
      { CODEX_HOME: "/accounts/codex", CLAUDE_CONFIG_DIR: "/accounts/claude" },
      "/Users/person",
      "darwin",
    );
    expect(result.CODEX_HOME).toBe("/accounts/codex");
    expect(result.CLAUDE_CONFIG_DIR).toBe("/accounts/claude");
    expect(result.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
  });

  it("restores Windows account paths case-insensitively without duplicate environment keys", () => {
    const result = hostedRunnerAccountEnvironment(
      { Home: "isolated", UserProfile: "isolated", AppData: "isolated", codex_home: "isolated" },
      {
        AppData: "D:\\Roaming",
        localappdata: "E:\\Local",
        Codex_Home: "D:\\Codex",
        Claude_Config_Dir: "D:\\Claude",
        claude_securestorage_config_dir: "D:\\Secure",
      },
      "C:\\Users\\person",
      "win32",
    );
    expect(result).toEqual({
      HOME: "C:\\Users\\person",
      USERPROFILE: "C:\\Users\\person",
      APPDATA: "D:\\Roaming",
      LOCALAPPDATA: "E:\\Local",
      CODEX_HOME: "D:\\Codex",
      CLAUDE_CONFIG_DIR: "D:\\Claude",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "D:\\Secure",
    });
  });

  it("uses native Windows AppData defaults and removes blank account overrides", () => {
    const result = hostedRunnerAccountEnvironment(
      {
        APPDATA: "isolated",
        LOCALAPPDATA: "isolated",
        CODEX_HOME: "isolated",
        CLAUDE_CONFIG_DIR: "isolated",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "isolated",
      },
      { APPDATA: " ", CLAUDE_CONFIG_DIR: " " },
      "C:\\Users\\person",
      "win32",
    );
    expect(result).toEqual({
      HOME: "C:\\Users\\person",
      USERPROFILE: "C:\\Users\\person",
      APPDATA: "C:\\Users\\person\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\person\\AppData\\Local",
    });
  });
});

describe("hosted runner tools", () => {
  it("changes HOME only for the exact xcodebuild subcommand and preserves arguments and provider homes", async () => {
    const directory = await fixture();
    const nativeHome = Path.join(directory, "native owner's $(touch nope)");
    const xcrun = Path.join(directory, "xcrun");
    const fakeXcrun = Path.join(directory, "fake-xcrun");
    await FS.writeFile(
      fakeXcrun,
      '#!/bin/sh\nprintf "%s\\n" "$HOME" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR" "$@"\n',
      { mode: 0o700 },
    );
    const script = hostedRunnerXcrunScript(nativeHome);
    expect(script).toContain('exec /usr/bin/xcrun "$@"');
    await FS.writeFile(xcrun, script.replace("/usr/bin/xcrun", fakeXcrun), { mode: 0o700 });
    const environment = hostedRunnerEnvironment(Path.join(directory, "isolated"), {
      PATH: "/usr/bin:/bin",
    });
    const run = (args: string[]) =>
      execFileSync(xcrun, args, { env: environment, encoding: "utf8" }).trim().split("\n");
    expect(run(["xcodebuild", "-project", "project with ' quote"])).toEqual([
      nativeHome,
      environment.CODEX_HOME,
      environment.CLAUDE_CONFIG_DIR,
      "xcodebuild",
      "-project",
      "project with ' quote",
    ]);
    for (const args of [["simctl", "list"], ["--find", "xcodebuild"], ["xcodebuild-extra"], []]) {
      expect(run(args)).toEqual([
        environment.HOME,
        environment.CODEX_HOME,
        environment.CLAUDE_CONFIG_DIR,
        ...args,
      ]);
    }
  });

  it("leaves non-mac environments and files unchanged", async () => {
    const directory = await fixture();
    const environment = hostedRunnerEnvironment(Path.join(directory, "profile"), {
      PATH: "/usr/bin:/bin",
    });
    for (const platform of ["linux", "win32"] as const) {
      expect(await prepareHostedRunnerTools(directory, environment, platform)).toBe(environment);
      expect(await FS.readdir(directory)).toEqual([]);
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "retains wrapper priority after macOS login-shell PATH hydration",
    async () => {
      const directory = Path.join(await fixture(), "runner owner's home");
      const profile = Path.join(directory, "profile");
      await FS.mkdir(profile, { recursive: true });
      await FS.writeFile(Path.join(profile, ".zprofile"), "existing user profile\n");
      const environment = hostedRunnerEnvironment(profile, {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: "/personal",
        CODEX_HOME: "/personal/.codex",
        ANTHROPIC_API_KEY: "private",
        OPENAI_API_KEY: "private",
        ZDOTDIR: "/personal/shell",
      });
      const prepared = await prepareHostedRunnerTools(directory, environment);
      const tools = Path.join(directory, "tool-bin");
      const lines = execFileSync(
        "/bin/zsh",
        [
          "-ilc",
          'printf "%s\\n" "$PATH" "$(command -v xcrun)" "$HOME" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR"',
        ],
        {
          env: prepared,
          encoding: "utf8",
        },
      )
        .trim()
        .split("\n");
      expect(lines[0]?.split(Path.delimiter)[0]).toBe(tools);
      expect(lines[1]).toBe(Path.join(tools, "xcrun"));
      expect(lines.slice(2)).toEqual([
        profile,
        Path.join(profile, ".codex"),
        Path.join(profile, ".claude"),
      ]);
      expect(prepared.ANTHROPIC_API_KEY).toBeUndefined();
      expect(prepared.OPENAI_API_KEY).toBeUndefined();
      expect(await FS.readFile(Path.join(profile, ".zprofile"), "utf8")).toBe(
        "existing user profile\n",
      );
      expect((await FS.stat(tools)).mode & 0o777).toBe(0o700);
      expect((await FS.stat(Path.join(tools, "xcrun"))).mode & 0o777).toBe(0o700);
      expect((await FS.stat(Path.join(prepared.ZDOTDIR!, ".zprofile"))).mode & 0o777).toBe(0o600);
    },
  );
});
