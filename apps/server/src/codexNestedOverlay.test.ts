import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildCodexMcpConfigToml } from "./agentGateway/mcpInjection";
import {
  buildCodexProcessEnv,
  buildCodexProcessLaunchContext,
  prepareCodexAuthTracking,
  readCodexAuthFingerprintAsync,
  readCodexPreparedAuthTrackingFingerprint,
  resolveCodexProcessSourceEnvironment,
  type CodexProcessEnvInput,
} from "./codexProcessEnv";
import {
  prepareProviderContinuationIdentity,
  providerContinuationIdentity,
} from "./provider/continuationIdentity";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(withAuth = true) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "synara-nested-codex-")));
  roots.push(root);
  const sourceHome = path.join(root, "home");
  const parentRuntime = path.join(root, "parent");
  const childRuntime = path.join(root, "child");
  fs.mkdirSync(sourceHome);
  const sourceConfig = 'profile = "work"\n[profiles.work]\nmodel = "gpt-5.6-sol"\n';
  fs.writeFileSync(path.join(sourceHome, "config.toml"), sourceConfig);
  if (withAuth) {
    fs.writeFileSync(path.join(sourceHome, "auth.json"), '{"OPENAI_API_KEY":"dummy-default"}');
  }
  const parentEnv = await buildCodexProcessEnv({
    env: { CODEX_HOME: sourceHome, SYNARA_HOME: parentRuntime },
    platform: "win32",
    appendConfigToml: buildCodexMcpConfigToml("http://127.0.0.1:61240/mcp"),
  });
  const parentOverlay = parentEnv.CODEX_HOME!;
  const parentConfig = fs.readFileSync(path.join(parentOverlay, "config.toml"), "utf8");
  const input: CodexProcessEnvInput = {
    env: { ...parentEnv, SYNARA_HOME: childRuntime },
    platform: "win32",
    appendConfigToml: buildCodexMcpConfigToml("http://127.0.0.1:64449/mcp"),
  };
  return {
    root,
    sourceHome,
    parentRuntime,
    childRuntime,
    parentOverlay,
    parentConfig,
    sourceConfig,
    input,
  };
}

describe("a nested default Codex source", () => {
  it("uses its own account when launched inside a private Codex import overlay", async () => {
    const f = await fixture();
    // The fork launches the parent natively (no overlay), so nothing created its
    // Synara home; the real Synara state directory always exists.
    fs.mkdirSync(f.parentRuntime, { recursive: true });
    const parentImportHome = path.join(f.parentRuntime, "codex-imports");
    const privateEnv = await buildCodexProcessEnv({
      env: { CODEX_HOME: f.sourceHome, SYNARA_HOME: f.parentRuntime },
      codexImportHome: parentImportHome,
      platform: "win32",
    });
    const inherited = resolveCodexProcessSourceEnvironment({ env: privateEnv });
    expect(inherited.CODEX_HOME).toBeUndefined();
    expect(inherited.CODEX_SQLITE_HOME).toBeUndefined();

    const launch = await buildCodexProcessLaunchContext({
      ...f.input,
      env: { ...privateEnv, SYNARA_HOME: f.childRuntime },
      homePath: f.sourceHome,
    });
    expect(launch.env.CODEX_SQLITE_HOME).toBe(f.sourceHome);
    expect(launch.authTracking.sourceConfigPath).toBe(path.join(f.sourceHome, "config.toml"));
  });

  it("launches natively from the shared source behind a real parent overlay", async () => {
    const f = await fixture();
    const parentIdentity = providerContinuationIdentity("codex", {
      codex: { homePath: f.sourceHome, environment: { SYNARA_HOME: f.parentRuntime } },
    });
    // Interactive launches run on the native source home; no child overlay is built.
    const launch = await buildCodexProcessLaunchContext(f.input);
    expect(launch.env.CODEX_HOME).toBe(f.sourceHome);
    expect(launch.env.CODEX_SQLITE_HOME).toBe(f.sourceHome);
    expect(launch.authTracking.authoritativeAuthFilePath).toBe(
      path.join(f.sourceHome, "auth.json"),
    );
    expect(launch.authTracking.sourceConfigPath).toBe(path.join(f.sourceHome, "config.toml"));
    expect(fs.existsSync(path.join(f.childRuntime, "codex-home-overlay"))).toBe(false);
    expect(fs.readFileSync(path.join(f.parentOverlay, "config.toml"), "utf8")).toBe(f.parentConfig);
    expect(fs.readFileSync(path.join(f.sourceHome, "config.toml"), "utf8")).toBe(f.sourceConfig);
    expect(fs.readFileSync(path.join(f.sourceHome, "auth.json"), "utf8")).toBe(
      '{"OPENAI_API_KEY":"dummy-default"}',
    );
    await expect(readCodexAuthFingerprintAsync(f.input)).resolves.toBe(launch.authFingerprint);

    vi.stubEnv("CODEX_HOME", f.parentOverlay);
    vi.stubEnv("CODEX_SQLITE_HOME", f.sourceHome);
    vi.stubEnv("SYNARA_HOME", f.childRuntime);
    expect(providerContinuationIdentity("codex", undefined)).toBe(parentIdentity);
    await expect(
      prepareProviderContinuationIdentity("codex", undefined, parentIdentity),
    ).resolves.toBe(parentIdentity);
  });

  it("keeps a logged-out parent and source logged out", async () => {
    const f = await fixture(false);
    const launch = await buildCodexProcessLaunchContext(f.input);
    expect(launch.env.CODEX_SQLITE_HOME).toBe(f.sourceHome);
    expect(launch.authFingerprint).toBe('{"storeMode":"file","auth":{"state":"missing"}}');
    expect(fs.existsSync(path.join(launch.env.CODEX_HOME!, "auth.json"))).toBe(false);
  });

  it("revalidates the inherited source without synchronous filesystem work", async () => {
    const f = await fixture();
    const expected = readCodexPreparedAuthTrackingFingerprint(prepareCodexAuthTracking(f.input));
    for (const method of [
      "realpathSync",
      "lstatSync",
      "statSync",
      "openSync",
      "readFileSync",
      "fstatSync",
      "closeSync",
    ] as const) {
      vi.spyOn(fs, method).mockImplementation(() => {
        throw new Error(`blocking ${method}`);
      });
    }
    await expect(readCodexAuthFingerprintAsync(f.input)).resolves.toBe(expected);
  });

  it.each(["home", "shadow", "account", "environment-home", "environment-sqlite"] as const)(
    "does not reinterpret explicit %s selection",
    async (selection) => {
      const f = await fixture();
      const input: CodexProcessEnvInput = {
        ...f.input,
        ...(selection === "home" ? { homePath: f.parentOverlay } : {}),
        ...(selection === "shadow" ? { shadowHomePath: path.join(f.root, "private") } : {}),
        ...(selection === "account" ? { accountId: "work" } : {}),
        ...(selection === "environment-home"
          ? { explicitProviderEnvironment: { CODEX_HOME: f.parentOverlay } }
          : {}),
        ...(selection === "environment-sqlite"
          ? { explicitProviderEnvironment: { CODEX_SQLITE_HOME: f.sourceHome } }
          : {}),
      };
      expect(resolveCodexProcessSourceEnvironment(input).CODEX_HOME).toBe(f.parentOverlay);
    },
  );
});
