import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMobileBridgeSecretFile } from "./mobileBridgeSecret";

const privateAcl = {
  currentSid: "S-1-5-21-owner",
  ownerSid: "S-1-5-21-owner",
  hasDacl: true,
  isReparsePoint: false,
  rules: [{ sid: "S-1-5-21-owner", type: "Allow" }],
};

describe("createMobileBridgeSecretFile", () => {
  let root: string;

  beforeEach(() => {
    root = FS.mkdtempSync(Path.join(OS.tmpdir(), "mobile-bridge-secret-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    FS.rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "writes a fresh owner-only secret per launch and removes it on dispose",
    async () => {
      const directory = Path.join(root, "mobile-bridge");
      const first = await createMobileBridgeSecretFile(directory);
      const firstSecret = FS.readFileSync(first.path, "utf8").trim();
      expect(firstSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(FS.statSync(first.path).mode & 0o777).toBe(0o600);
      expect(FS.statSync(directory).mode & 0o777).toBe(0o700);

      const second = await createMobileBridgeSecretFile(directory);
      expect(second.path).toBe(first.path);
      expect(FS.readFileSync(second.path, "utf8").trim()).not.toBe(firstSecret);

      second.dispose();
      expect(FS.existsSync(second.path)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")("tightens a pre-existing open directory", async () => {
    const directory = Path.join(root, "mobile-bridge");
    FS.mkdirSync(directory, { mode: 0o755 });
    FS.chmodSync(directory, 0o755);
    await createMobileBridgeSecretFile(directory);
    expect(FS.statSync(directory).mode & 0o777).toBe(0o700);
  });

  it("refuses a symlinked directory", async () => {
    const target = Path.join(root, "elsewhere");
    FS.mkdirSync(target);
    const directory = Path.join(root, "mobile-bridge");
    FS.symlinkSync(target, directory, "dir");
    await expect(createMobileBridgeSecretFile(directory)).rejects.toThrow("not a directory");
    expect(FS.readdirSync(target)).toEqual([]);
  });

  it("narrows the Windows ACL before writing the secret", async () => {
    const directory = Path.join(root, "mobile-bridge");
    const calls: string[] = [];
    const file = await createMobileBridgeSecretFile(directory, {
      platform: "win32",
      protectDirectory: async (path) => {
        calls.push(`protect:${path}`);
        expect(FS.readdirSync(directory)).toEqual([]);
      },
      readAcl: async (path) => {
        calls.push(`read:${path}`);
        return privateAcl;
      },
    });
    expect(calls).toEqual([`protect:${directory}`, `read:${directory}`]);
    expect(FS.existsSync(file.path)).toBe(true);
  });

  it("writes no secret when the Windows directory stays shared", async () => {
    const directory = Path.join(root, "mobile-bridge");
    await expect(
      createMobileBridgeSecretFile(directory, {
        platform: "win32",
        protectDirectory: async () => undefined,
        readAcl: async () => ({
          ...privateAcl,
          rules: [...privateAcl.rules, { sid: "S-1-5-32-545", type: "Allow" }],
        }),
      }),
    ).rejects.toThrow("not private");
    expect(FS.readdirSync(directory)).toEqual([]);
  });
});
