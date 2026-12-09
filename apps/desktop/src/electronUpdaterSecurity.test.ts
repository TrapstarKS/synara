// FILE: electronUpdaterSecurity.test.ts
// Purpose: Verifies the Windows updater hardening stays shell-free.
// Layer: Desktop update runtime tests

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import {
  buildPowerShellExecArgs,
  buildUpdateSignaturePayload,
  buildPowerShellExecutablePath,
  hardenElectronUpdater,
  resolveUpdateSignatureUrl,
  resolveWindowsUpdatePublisherNames,
  verifyWindowsUpdateCodeSignature,
} from "./electronUpdaterSecurity";

const tempDir = FS.mkdtempSync(Path.join(OS.tmpdir(), "synara-updater-ed25519-"));
afterAll(() => FS.rmSync(tempDir, { recursive: true, force: true }));

const keyPair = generateKeyPairSync("ed25519");
const otherKeyPair = generateKeyPairSync("ed25519");
const rawPublicKey = (key: typeof keyPair.publicKey) =>
  Buffer.from(key.export({ format: "jwk" }).x as string, "base64url").toString("base64");

const installerPath = Path.join(tempDir, "SynaraSetup.exe");
FS.writeFileSync(installerPath, "fake installer bytes");
const installerSha512 = createHash("sha512").update("fake installer bytes").digest("hex");
const signInstaller = (flavor: string, privateKey = keyPair.privateKey) =>
  sign(null, buildUpdateSignaturePayload(flavor, installerSha512), privateKey).toString("base64");

const feed = {
  info: { version: "9.9.9" },
  provider: {
    resolveFiles: () => [{ url: new URL("https://feed.example/beta/SynaraSetup.exe") }],
  },
};

function hardenUnsigned(fetchSignature: (url: URL) => Promise<string | null>, publicKey?: string) {
  const updater = {
    verifyUpdateCodeSignature: vi.fn(async () => "old verifier"),
    verifySignature: vi.fn(async (_file: string): Promise<string | null> => null),
    updateInfoAndProvider: feed,
  };
  hardenElectronUpdater({ BaseUpdater: class {} }, updater, "win32", [], {
    publicKey: publicKey ?? rawPublicKey(keyPair.publicKey),
    flavor: "beta",
    fetchSignature,
  });
  return updater;
}

describe("electronUpdaterSecurity", () => {
  it("uses the absolute Windows PowerShell executable", () => {
    expect(buildPowerShellExecutablePath({ SystemRoot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  it("runs PowerShell with arguments instead of a shell command", () => {
    const args = buildPowerShellExecArgs("Get-AuthenticodeSignature test.exe");

    expect(args).toContain("-NoProfile");
    expect(args).toContain("-NonInteractive");
    expect(args).toContain("-Command");
    expect(args.join(" ")).toContain("Get-AuthenticodeSignature test.exe");
    expect(args.join(" ")).not.toContain("cmd.exe");
  });

  it("uses only embedded full publisher DNs and never feed-controlled names", () => {
    expect(
      resolveWindowsUpdatePublisherNames(
        ["CN=Feed Controlled, O=Unexpected"],
        [" CN=Synara, O=Acme Tools ", "CN=Only", ""],
      ),
    ).toEqual(["CN=Synara, O=Acme Tools"]);
    expect(resolveWindowsUpdatePublisherNames(["CN=Feed Controlled, O=Unexpected"], null)).toEqual([
      "CN=Feed Controlled, O=Unexpected",
    ]);
  });

  it("validates a matching full distinguished name through the injected execFile seam", async () => {
    const execFile = vi.fn((file, args, options, callback) => {
      callback(
        null,
        JSON.stringify({
          Status: 0,
          Path: "C:\\Users\\test\\AppData\\Local\\Temp\\SynaraSetup.exe",
          SignerCertificate: {
            Subject: "CN=Synara, O=Acme Tools",
          },
        }),
        "",
      );
    });

    const result = await verifyWindowsUpdateCodeSignature(
      ["CN=Synara, O=Acme Tools"],
      "C:\\Users\\test\\AppData\\Local\\Temp\\SynaraSetup.exe",
      { info: vi.fn(), warn: vi.fn() },
      {
        env: { SystemRoot: "C:\\Windows" },
        execFile,
      },
    );

    expect(result).toBeNull();
    expect(execFile).toHaveBeenCalledWith(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      expect.arrayContaining(["-NoProfile", "-NonInteractive", "-Command"]),
      expect.objectContaining({
        encoding: "utf8",
        timeout: 20_000,
        env: expect.objectContaining({ PSModulePath: "" }),
      }),
      expect.any(Function),
    );
  });

  it("rejects a CN-only publisher allowlist", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const result = await verifyWindowsUpdateCodeSignature(
      ["CN=Synara"],
      "C:\\Temp\\SynaraSetup.exe",
      logger,
      {
        env: { SystemRoot: "C:\\Windows" },
        execFile: vi.fn((_file, _args, _options, callback) => {
          callback(
            null,
            JSON.stringify({
              Status: 0,
              Path: "C:\\Temp\\SynaraSetup.exe",
              SignerCertificate: { Subject: "CN=Synara, O=Acme Tools" },
            }),
            "",
          );
        }),
      },
    );

    expect(result).toContain("publisherNames: CN=Synara");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("signed with incorrect certificate"),
    );
  });

  it("fails closed when PowerShell cannot verify the signature", async () => {
    const result = await verifyWindowsUpdateCodeSignature(
      ["CN=Synara, O=Acme Tools"],
      "C:\\Temp\\SynaraSetup.exe",
      { info: vi.fn(), warn: vi.fn() },
      {
        env: { SystemRoot: "C:\\Windows" },
        execFile: vi.fn((_file, _args, _options, callback) => {
          callback(Object.assign(new Error("PowerShell unavailable"), { code: "ENOENT" }), "", "");
        }),
      },
    );

    expect(result).toContain("signature verification could not be completed");
    expect(result).toContain("PowerShell unavailable");
  });

  it("fails closed when signature output is malformed", async () => {
    const result = await verifyWindowsUpdateCodeSignature(
      ["CN=Synara, O=Acme Tools"],
      "C:\\Temp\\SynaraSetup.exe",
      { info: vi.fn(), warn: vi.fn() },
      {
        env: { SystemRoot: "C:\\Windows" },
        execFile: vi.fn((_file, _args, _options, callback) => {
          callback(null, "not-json", "");
        }),
      },
    );

    expect(result).toContain("signature verification could not be completed");
  });

  it("fails closed when signature output omits the signed file path", async () => {
    const result = await verifyWindowsUpdateCodeSignature(
      ["CN=Synara, O=Acme Tools"],
      "C:\\Temp\\SynaraSetup.exe",
      { info: vi.fn(), warn: vi.fn() },
      {
        env: { SystemRoot: "C:\\Windows" },
        execFile: vi.fn((_file, _args, _options, callback) => {
          callback(
            null,
            JSON.stringify({
              Status: 0,
              SignerCertificate: { Subject: "CN=Synara, O=Acme Tools" },
            }),
            "",
          );
        }),
      },
    );

    expect(result).toContain("signature verification could not be completed");
    expect(result).toContain("no signed file path");
  });

  it("returns a mismatch summary for an unexpected publisher", async () => {
    const result = await verifyWindowsUpdateCodeSignature(
      ["CN=Synara, O=Acme Tools"],
      "C:\\Temp\\SynaraSetup.exe",
      { info: vi.fn(), warn: vi.fn() },
      {
        env: { SystemRoot: "C:\\Windows" },
        execFile: vi.fn((_file, _args, _options, callback) => {
          callback(
            null,
            JSON.stringify({
              Status: 0,
              Path: "C:\\Temp\\SynaraSetup.exe",
              SignerCertificate: { Subject: "CN=Someone Else, O=Acme Tools" },
            }),
            "",
          );
        }),
      },
    );

    expect(result).toContain("publisherNames: CN=Synara, O=Acme Tools");
    expect(result).toContain("Someone Else");
  });

  it("patches electron-updater BaseUpdater spawnSyncLog only on Windows", () => {
    class FakeBaseUpdater {}
    const updaterModule = { BaseUpdater: FakeBaseUpdater };
    const prototype = FakeBaseUpdater.prototype as {
      spawnSyncLog?: (cmd: string, args?: string[]) => string;
      __synaraSpawnSyncLogPatched?: boolean;
    };

    hardenElectronUpdater(updaterModule, {}, "darwin");
    expect("spawnSyncLog" in prototype).toBe(false);

    hardenElectronUpdater(updaterModule, {}, "win32");
    const instance = {
      _logger: { info: vi.fn(), error: vi.fn() },
    };
    const output = prototype.spawnSyncLog?.call(instance, process.execPath, ["--version"]);

    expect(output).toMatch(/^v\d+\.\d+\.\d+/);
    expect(prototype.__synaraSpawnSyncLogPatched).toBe(true);
  });

  it("replaces the NSIS signature verifier on Windows", async () => {
    const updater = {
      verifyUpdateCodeSignature: vi.fn(async () => "old verifier"),
    };
    const oldVerifier = updater.verifyUpdateCodeSignature;

    hardenElectronUpdater({ BaseUpdater: class {} }, updater, "win32");

    expect(updater.verifyUpdateCodeSignature).not.toBe(oldVerifier);
    expect(oldVerifier).not.toHaveBeenCalled();
  });

  it("falls back to feed publisher DNs when no embedded override is supplied", async () => {
    const updater = {
      verifyUpdateCodeSignature: vi.fn(
        async (_publisherNames: string[], _updateFile: string) => "old verifier",
      ),
    };

    hardenElectronUpdater({ BaseUpdater: class {} }, updater, "win32");

    const result = await updater.verifyUpdateCodeSignature(
      ["CN=Feed Publisher, O=Acme Tools"],
      "C:\\Temp\\SynaraSetup.exe",
    );
    expect(result).not.toContain("no valid embedded publisher subject DN");
    expect(result).toContain("signature verification could not be completed");
  });

  it("fails closed before invoking the verifier when the packaged publisher pin is absent", async () => {
    const updater = {
      verifyUpdateCodeSignature: vi.fn(
        async (_publisherNames: string[], _updateFile: string) => "old verifier",
      ),
    };

    hardenElectronUpdater({ BaseUpdater: class {} }, updater, "win32", []);

    await expect(
      updater.verifyUpdateCodeSignature(
        ["CN=Feed Controlled, O=Unexpected"],
        "C:\\Temp\\SynaraSetup.exe",
      ),
    ).resolves.toContain("no valid embedded publisher subject DN");
  });

  it("accepts an unsigned-build installer with a valid ed25519 signature for its flavor", async () => {
    const fetchSignature = vi.fn(async () => `${signInstaller("beta")}\n`);
    const updater = hardenUnsigned(fetchSignature);

    await expect(updater.verifySignature(installerPath)).resolves.toBeNull();
    expect(fetchSignature).toHaveBeenCalledWith(
      new URL("https://feed.example/beta/SynaraSetup.exe.sig"),
      undefined,
    );
  });

  it.each([
    ["a signature from another flavor", async () => signInstaller("production")],
    ["a signature from another key", async () => signInstaller("beta", otherKeyPair.privateKey)],
    ["a missing signature file", async () => null],
    ["a malformed signature file", async () => "not-a-signature"],
    [
      "a failed signature fetch",
      async () => {
        throw new Error("HTTP 500");
      },
    ],
  ])("fails closed on %s", async (_label, fetchSignature) => {
    const updater = hardenUnsigned(fetchSignature);

    await expect(updater.verifySignature(installerPath)).resolves.toContain(
      "ed25519 verification blocked",
    );
  });

  it("fails closed when the build has no embedded update signing key", async () => {
    const fetchSignature = vi.fn(async () => signInstaller("beta"));
    const updater = hardenUnsigned(fetchSignature, "");

    await expect(updater.verifySignature(installerPath)).resolves.toContain(
      "no valid embedded update signing public key",
    );
    expect(fetchSignature).not.toHaveBeenCalled();

    const noOptions = { verifySignature: vi.fn(), verifyUpdateCodeSignature: vi.fn() };
    hardenElectronUpdater({ BaseUpdater: class {} }, noOptions, "win32", []);
    await expect(noOptions.verifySignature(installerPath)).resolves.toContain(
      "no valid embedded update signing public key",
    );
  });

  it("keeps the Authenticode path when a publisher DN is embedded", () => {
    const originalVerifySignature = vi.fn();
    const updater = {
      verifySignature: originalVerifySignature,
      verifyUpdateCodeSignature: vi.fn(),
    };

    hardenElectronUpdater({ BaseUpdater: class {} }, updater, "win32", ["CN=Synara, O=Acme"], {
      publicKey: rawPublicKey(keyPair.publicKey),
      flavor: "beta",
    });

    expect(updater.verifySignature).toBe(originalVerifySignature);
  });

  it("resolves the signature URL next to the feed installer", () => {
    expect(resolveUpdateSignatureUrl(feed)?.href).toBe(
      "https://feed.example/beta/SynaraSetup.exe.sig",
    );
    expect(resolveUpdateSignatureUrl(null)).toBeNull();
  });
});
