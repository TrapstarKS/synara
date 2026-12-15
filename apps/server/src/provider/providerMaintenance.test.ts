import { describe, it, assert } from "@effect/vitest";
import { join, win32 } from "node:path";

import { Effect, FileSystem, Stream } from "effect";

import {
  createProviderVersionAdvisory,
  deriveNpmGlobalPrefix,
  isCodexStandaloneCommandPath,
  makeProviderMaintenanceCapabilities,
  resolvePackageManagedProviderMaintenance,
  resolveProviderMaintenanceCapabilitiesEffect,
  withOpenCodeMaintenanceVersion,
  type PackageManagedProviderMaintenanceDefinition,
} from "./providerMaintenance";

const CODEX_DEFINITION = {
  provider: "codex",
  binaryName: "codex",
  npmPackageName: "@openai/codex",
  homebrew: { name: "codex", kind: "cask" },
  nativeUpdate: {
    executable: "codex",
    args: () => ["update"],
    lockKey: "codex-native",
    strategy: "matching-path",
    isCommandPath: isCodexStandaloneCommandPath,
  },
} as const satisfies PackageManagedProviderMaintenanceDefinition;

const OPENCODE_DEFINITION = {
  provider: "opencode",
  binaryName: "opencode",
  npmPackageName: "opencode-ai",
  homebrew: { name: "anomalyco/tap/opencode", kind: "formula" },
  latestVersionSource: { kind: "npm", name: "opencode-ai" },
  nativeUpdate: {
    executable: "opencode",
    args: (installSource) =>
      installSource === "unknown" || installSource === "native"
        ? ["upgrade"]
        : ["upgrade", "--method", installSource],
    lockKey: "opencode-native",
    strategy: "always",
    excludedInstallSources: ["homebrew"],
  },
} as const satisfies PackageManagedProviderMaintenanceDefinition;

it("keeps OpenCode V2 package updates on the V2 distribution", () => {
  const definition = withOpenCodeMaintenanceVersion(OPENCODE_DEFINITION, "2.0.25");
  const brew = resolvePackageManagedProviderMaintenance(definition, {
    binaryPath: "opencode",
    realCommandPath: "/opt/homebrew/Cellar/opencode-v2/2.0.25/bin/opencode",
  });
  assert.deepStrictEqual(brew.update?.args, ["upgrade", "anomalyco/tap/opencode-v2"]);
  assert.deepStrictEqual(brew.latestVersionSource, { kind: "npm", name: "@opencode/cli" });
  const npm = resolvePackageManagedProviderMaintenance(definition, {
    binaryPath: "opencode",
    realCommandPath: "/usr/local/lib/node_modules/@opencode/cli/bin/opencode",
  });
  assert.deepStrictEqual(npm.update?.args, ["upgrade", "--method", "npm"]);
  assert.equal(npm.packageName, "@opencode/cli");
  assert.equal(withOpenCodeMaintenanceVersion(OPENCODE_DEFINITION, "1.18.35"), OPENCODE_DEFINITION);
});

const CLAUDE_DEFINITION = {
  provider: "claudeAgent",
  binaryName: "claude",
  npmPackageName: "@anthropic-ai/claude-code",
  homebrew: {
    name: "claude-code",
    kind: "cask",
    variants: [
      {
        name: "claude-code@latest",
        kind: "cask",
        isCommandPath: (commandPath: string) =>
          commandPath.toLowerCase().includes("/caskroom/claude-code@latest/"),
      },
    ],
  },
  nativeUpdate: {
    executable: "claude",
    args: () => ["update"],
    lockKey: "claude-native",
    strategy: "matching-path",
    latestVersionSource: null,
    isCommandPath: (commandPath: string) =>
      commandPath.toLowerCase().includes("/.local/share/claude/"),
  },
} as const satisfies PackageManagedProviderMaintenanceDefinition;

/** The trailing name of a probed path, whichever separator the host joined it with. */
function fileNameOf(probedPath: string): string {
  return probedPath.slice(Math.max(probedPath.lastIndexOf("/"), probedPath.lastIndexOf("\\")) + 1);
}

describe("providerMaintenance", () => {
  it("pins the npm global prefix that owns the detected binary", () => {
    // npm's global prefix follows the node that runs it, so without --prefix a
    // second node install (e.g. nvm) would receive the update while Synara
    // keeps checking the copy it originally detected.
    assert.strictEqual(
      deriveNpmGlobalPrefix("/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js"),
      "/opt/homebrew",
    );
    assert.strictEqual(
      deriveNpmGlobalPrefix(
        "C:\\Users\\Test User\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
      ),
      "C:\\Users\\Test User\\AppData\\Roaming\\npm",
    );
    // Project-local node_modules paths are not global installs; no prefix.
    assert.strictEqual(deriveNpmGlobalPrefix("/repo/node_modules/.bin/codex"), null);
  });

  it("quotes update command arguments containing spaces", () => {
    const capabilities = resolvePackageManagedProviderMaintenance(CODEX_DEFINITION, {
      binaryPath: "codex",
      realCommandPath:
        "C:\\Users\\Test User\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
    });

    assert.strictEqual(
      capabilities.update?.command,
      'npm install -g --prefix "C:\\Users\\Test User\\AppData\\Roaming\\npm" @openai/codex@latest',
    );
  });

  it("does not upgrade global packages for local or unrelated npm shims", () => {
    for (const realCommandPath of [
      "/repo/node_modules/.bin/codex",
      "/usr/lib/node_modules/unrelated/bin/codex",
      "local/lib/node_modules/@openai/codex/bin/codex.js",
    ]) {
      assert.strictEqual(
        resolvePackageManagedProviderMaintenance(CODEX_DEFINITION, {
          binaryPath: "codex",
          realCommandPath,
        }).update,
        null,
      );
    }
  });

  it("uses codex update only for verified standalone releases in the active Codex home", () => {
    const home = "/Users/test/.codex";
    const releases = home + "/packages/standalone/releases";
    const target = releases + "/0.169.0-aarch64-apple-darwin/bin/codex";
    const options = { binaryPath: "codex", env: { HOME: "/Users/test" }, realCommandPath: target };
    const capabilities = resolvePackageManagedProviderMaintenance(CODEX_DEFINITION, options);
    assert.equal(capabilities.update?.command, "codex update");
    assert.deepStrictEqual(capabilities.latestVersionSource, {
      kind: "npm",
      name: "@openai/codex",
    });
    assert.isTrue(
      isCodexStandaloneCommandPath(releases + "/0.169.0-x86_64-unknown-linux-musl/codex", {
        CODEX_HOME: home,
      }),
    );
    assert.isTrue(
      isCodexStandaloneCommandPath(
        "C:\\Users\\Test\\.codex\\packages\\standalone\\releases\\0.169.0-x86_64-pc-windows-msvc\\bin\\codex.exe",
        { USERPROFILE: "C:\\Users\\test" },
      ),
    );
    for (const invalid of [
      { env: { CODEX_HOME: "/other" } },
      { binaryPath: target, realCommandPath: null },
      { realCommandPath: target.replace("0.169.0", "0.125.0") },
      { realCommandPath: target + ".wrapper" },
      { realCommandPath: target.replace("/bin/", "/../bin/") },
    ]) {
      assert.strictEqual(
        resolvePackageManagedProviderMaintenance(CODEX_DEFINITION, {
          ...options,
          ...invalid,
        }).update,
        null,
      );
    }
  });

  it("does not guess an update command for unclassified binaries", () => {
    const capabilities = resolvePackageManagedProviderMaintenance(CODEX_DEFINITION, {
      binaryPath: "/custom/bin/codex",
      realCommandPath: "/custom/bin/codex",
    });

    assert.strictEqual(capabilities.update, null);
  });

  it("resolves Homebrew cask update commands", () => {
    const capabilities = resolvePackageManagedProviderMaintenance(CODEX_DEFINITION, {
      binaryPath: "/opt/homebrew/bin/codex",
      realCommandPath: "/opt/homebrew/Caskroom/codex/0.130.0/codex",
    });

    assert.deepStrictEqual(capabilities.update, {
      command: "brew upgrade --cask codex",
      executable: "brew",
      args: ["upgrade", "--cask", "codex"],
      lockKey: "homebrew",
    });
    assert.strictEqual(capabilities.packageName, null);
  });

  it("uses provider-native update commands with detected install method", () => {
    const capabilities = resolvePackageManagedProviderMaintenance(OPENCODE_DEFINITION, {
      binaryPath: "opencode",
      realCommandPath: "/Users/test/.local/share/pnpm/opencode",
    });

    assert.deepStrictEqual(capabilities.update, {
      command: "opencode upgrade --method pnpm",
      executable: "opencode",
      args: ["upgrade", "--method", "pnpm"],
      lockKey: "opencode-native",
    });
    assert.deepStrictEqual(capabilities.latestVersionSource, {
      kind: "npm",
      name: "opencode-ai",
    });
  });

  it("uses Homebrew updates but keeps npm latest metadata for tapped OpenCode installs", () => {
    const capabilities = resolvePackageManagedProviderMaintenance(OPENCODE_DEFINITION, {
      binaryPath: "opencode",
      realCommandPath: "/opt/homebrew/Cellar/opencode/1.14.46/bin/opencode",
    });

    assert.deepStrictEqual(capabilities.update, {
      command: "brew upgrade anomalyco/tap/opencode",
      executable: "brew",
      args: ["upgrade", "anomalyco/tap/opencode"],
      lockKey: "homebrew",
    });
    assert.deepStrictEqual(capabilities.latestVersionSource, {
      kind: "npm",
      name: "opencode-ai",
    });
  });

  describe("resolveProviderMaintenanceCapabilitiesEffect", () => {
    function runWithVirtualFileSystem(
      presentPaths: ReadonlySet<string>,
      options: Parameters<typeof resolveProviderMaintenanceCapabilitiesEffect>[1],
    ) {
      const probed: string[] = [];
      const layer = FileSystem.layerNoop({
        exists: (probedPath: string) =>
          Effect.sync(() => {
            probed.push(probedPath);
            return presentPaths.has(probedPath);
          }),
        realPath: (probedPath: string) => Effect.succeed(probedPath),
      });
      return Effect.runPromise(
        resolveProviderMaintenanceCapabilitiesEffect(CODEX_DEFINITION, options).pipe(
          Effect.provide(layer),
          Effect.map((capabilities) => ({ capabilities, probed })),
        ),
      );
    }

    it("walks PATH in order and reports the first directory that holds the binary", async () => {
      const { capabilities, probed } = await runWithVirtualFileSystem(
        new Set([join("/second", "codex")]),
        {
          binaryPath: "codex",
          platform: "darwin",
          env: { PATH: "/first:/second:/third" },
        },
      );

      assert.deepStrictEqual(probed, [join("/first", "codex"), join("/second", "codex")]);
      // Resolution stops at the hit, so /third is never touched, and the detected directory is
      // the PATH entry rather than anything derived from the command name.
      assert.strictEqual(capabilities.update, null);
    });

    it("skips the retired Codex symlink and selects the same npm installation as launch", async () => {
      const layer = FileSystem.layerNoop({
        exists: () => Effect.succeed(true),
        realPath: (path) =>
          Effect.succeed(
            path.startsWith("/old")
              ? "/old/codex-luna-max-fast"
              : "/node/lib/node_modules/@openai/codex/bin/codex.js",
          ),
      });
      const maintenance = await Effect.runPromise(
        resolveProviderMaintenanceCapabilitiesEffect(CODEX_DEFINITION, {
          platform: "darwin",
          env: { PATH: "/old:/node/bin" },
        }).pipe(Effect.provide(layer)),
      );
      assert.strictEqual(maintenance.update?.lockKey, "npm-global:/node");
      assert.strictEqual(maintenance.update?.pathPrepend, "/node/bin");
    });

    it("matches Windows launch precedence instead of stopping at the extensionless npm shim", async () => {
      const { probed } = await runWithVirtualFileSystem(new Set(), {
        binaryPath: "codex",
        platform: "win32",
        env: { PATH: "C:\\bin", PATHEXT: ".EXE;.CMD" },
      });

      // Candidates are joined with the host separator, so compare file names rather than paths.
      assert.deepStrictEqual(probed.map(fileNameOf), [
        "codex.EXE",
        "codex.exe",
        "codex.CMD",
        "codex.cmd",
      ]);
    });

    it("pins npm updates to a verified Windows shim's prefix for Codex and Claude", async () => {
      const appData = "C:\\Users\\Test User\\AppData\\Roaming";
      const prefix = win32.join(appData, "npm");
      for (const [definition, target] of [
        [CODEX_DEFINITION, "bin\\codex.js"],
        [CLAUDE_DEFINITION, "cli.js"],
        [CLAUDE_DEFINITION, "bin\\claude.exe"],
      ] as const) {
        const command = definition.binaryName;
        const relative = win32.join("node_modules", definition.npmPackageName, target);
        const shim = win32.join(prefix, command + ".cmd");
        const invocation = target.endsWith(".exe") ? "" : 'endLocal & "%_prog%"  ';
        const script = `@ECHO off\r\nSET dp0=%~dp0\r\n${invocation}"%dp0%\\${relative}"   %*\r\n`;
        const layer = FileSystem.layerNoop({
          exists: (path) =>
            Effect.succeed(
              path === join(prefix, command + ".cmd") ||
                path === shim ||
                path === win32.join(prefix, relative),
            ),
          realPath: () => Effect.succeed(shim),
          stream: () => Stream.succeed(new TextEncoder().encode(script)),
        });
        for (const binaryPath of [command, shim]) {
          const capabilities = await Effect.runPromise(
            resolveProviderMaintenanceCapabilitiesEffect(definition, {
              platform: "win32",
              binaryPath,
              env: { Path: prefix, APPDATA: appData },
            }).pipe(Effect.provide(layer)),
          );
          assert.deepStrictEqual(capabilities.update?.args, [
            "install",
            "-g",
            "--prefix",
            prefix,
            definition.npmPackageName + "@latest",
          ]);
          assert.strictEqual(capabilities.update?.lockKey, "npm-global:" + prefix);
          assert.strictEqual(capabilities.update?.pathPrepend, prefix);
        }
      }
    });

    it("ignores unverifiable Windows wrappers and missing npm targets", async () => {
      const prefix = "C:\\tools";
      const shim = win32.join(prefix, "codex.cmd");
      const script =
        'SET dp0=%~dp0\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*';
      for (const [body, found, configured] of [
        [script, false, prefix],
        [script, true, "C:\\other"],
        [script.replace("codex.js", "other.js"), true, prefix],
        [script + " && echo other", true, prefix],
        [" ".repeat(17000) + script, true, prefix],
      ] as const) {
        const layer = FileSystem.layerNoop({
          exists: (path) => Effect.succeed(path === shim || found),
          realPath: () => Effect.succeed(shim),
          stream: () => Stream.succeed(new TextEncoder().encode(body)),
        });
        const capabilities = await Effect.runPromise(
          resolveProviderMaintenanceCapabilitiesEffect(CODEX_DEFINITION, {
            platform: "win32",
            binaryPath: shim,
            env: { NPM_CONFIG_PREFIX: configured },
          }).pipe(Effect.provide(layer)),
        );
        assert.strictEqual(capabilities.update, null);
      }
    });

    it("prefers .BAT over .CMD, matching Windows' own PATHEXT precedence", async () => {
      // The list this replaced was ["", ".exe", ".cmd", ".bat"], which resolved this pair the
      // wrong way round whenever both shims existed.
      const { probed } = await runWithVirtualFileSystem(new Set(), {
        binaryPath: "codex",
        platform: "win32",
        env: { PATH: "C:\\bin" },
      });

      const batIndex = probed.findIndex((entry) => entry.endsWith("codex.BAT"));
      const cmdIndex = probed.findIndex((entry) => entry.endsWith("codex.CMD"));
      assert.ok(batIndex >= 0 && cmdIndex >= 0);
      assert.ok(batIndex < cmdIndex);
    });

    it("does not search PATH when a binary path already names a location", async () => {
      const { probed } = await runWithVirtualFileSystem(new Set(), {
        binaryPath: "/opt/homebrew/bin/codex",
        platform: "darwin",
        env: { PATH: "/first" },
      });

      assert.deepStrictEqual(probed, []);
    });

    it("resolves explicit Homebrew symlinks before selecting a cask variant", async () => {
      const layer = FileSystem.layerNoop({
        realPath: () => Effect.succeed("/opt/homebrew/Caskroom/claude-code@latest/2.1.100/claude"),
      });

      const capabilities = await Effect.runPromise(
        resolveProviderMaintenanceCapabilitiesEffect(CLAUDE_DEFINITION, {
          binaryPath: "/opt/homebrew/bin/claude",
          platform: "darwin",
        }).pipe(Effect.provide(layer)),
      );

      assert.deepStrictEqual(capabilities.update, {
        command: "brew upgrade --cask claude-code@latest",
        executable: "brew",
        args: ["upgrade", "--cask", "claude-code@latest"],
        lockKey: "homebrew",
      });
      assert.deepStrictEqual(capabilities.latestVersionSource, {
        kind: "homebrew",
        name: "claude-code@latest",
        homebrewKind: "cask",
      });
    });

    it("probes the native POSIX defaults when the supplied environment has no PATH", async () => {
      // Do not fall back to process.env: Node itself uses /usr/bin:/bin when PATH is absent.
      const { probed } = await runWithVirtualFileSystem(new Set(), {
        binaryPath: "codex",
        platform: "darwin",
        env: { HOME: "/home/test" },
      });

      assert.deepStrictEqual(probed, ["/usr/bin/codex", "/bin/codex"]);
    });
  });

  it("marks older semver versions as behind latest", () => {
    const advisory = createProviderVersionAdvisory({
      provider: "codex",
      currentVersion: "0.129.0",
      latestVersion: "0.130.0",
    });

    assert.strictEqual(advisory.status, "behind_latest");
    assert.strictEqual(advisory.currentVersion, "0.129.0");
    assert.strictEqual(advisory.latestVersion, "0.130.0");
    assert.strictEqual(advisory.latestVersionKnowable, true);
  });

  it("reports an unknowable latest version for self-updating providers", () => {
    // `cursor-agent update` exists, but no registry publishes its version, so the
    // advisory can never reach "current" — callers must not read that as "outdated".
    const advisory = createProviderVersionAdvisory({
      provider: "cursor",
      currentVersion: "2026.07.09-c59fd9a",
      maintenanceCapabilities: makeProviderMaintenanceCapabilities({
        provider: "cursor",
        packageName: null,
        updateExecutable: "cursor-agent",
        updateArgs: ["update"],
        updateLockKey: "cursor-agent",
      }),
    });

    assert.strictEqual(advisory.status, "unknown");
    assert.strictEqual(advisory.latestVersion, null);
    assert.strictEqual(advisory.latestVersionKnowable, false);
    assert.strictEqual(advisory.canUpdate, true);
  });
});
