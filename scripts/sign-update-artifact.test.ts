import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildUpdateSignaturePayload as desktopPayload,
  verifyWindowsUpdateEd25519Signature,
} from "../apps/desktop/src/electronUpdaterSecurity.ts";
import {
  buildUpdateSignaturePayload,
  loadUpdateSigningKey,
  rawPublicKeyBase64,
  signUpdateArtifact,
} from "./sign-update-artifact.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sign-update-artifact-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Throwaway key generated per test; never a real release key.
function testKey() {
  const pem = generateKeyPairSync("ed25519")
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
  const key = loadUpdateSigningKey({ SYNARA_UPDATE_SIGNING_PRIVATE_KEY: pem });
  return { pem, key, publicKey: rawPublicKeyBase64(key) };
}

function fixtureInstaller(): string {
  const path = join(dir, "Synara-Setup-9.9.9.exe");
  writeFileSync(path, "fixture installer bytes");
  return path;
}

async function verify(installer: string, publicKey: string, flavor: string) {
  const signature = readFileSync(`${installer}.sig`, "utf8");
  return verifyWindowsUpdateEd25519Signature(
    installer,
    new URL("https://feed.test/Synara-Setup-9.9.9.exe.sig"),
    { publicKey, flavor, fetchSignature: async () => signature },
  );
}

describe("sign-update-artifact", () => {
  it("signs the same payload bytes the desktop verifier checks", () => {
    expect(buildUpdateSignaturePayload("beta", "AB")).toEqual(desktopPayload("beta", "AB"));
  });

  it("produces a signature the desktop verifier accepts", async () => {
    const { key, publicKey } = testKey();
    const installer = fixtureInstaller();
    expect(signUpdateArtifact(installer, "production", key)).toBe(`${installer}.sig`);
    await expect(verify(installer, publicKey, "production")).resolves.toBeNull();
  });

  it("is rejected for another flavor, another key or a changed installer", async () => {
    const { key, publicKey } = testKey();
    const installer = fixtureInstaller();
    signUpdateArtifact(installer, "production", key);
    await expect(verify(installer, publicKey, "beta")).resolves.toMatch(/blocked/);
    await expect(verify(installer, testKey().publicKey, "production")).resolves.toMatch(/blocked/);
    writeFileSync(installer, "tampered");
    await expect(verify(installer, publicKey, "production")).resolves.toMatch(/blocked/);
  });

  it("fails clearly without a key and never echoes key material", () => {
    expect(() => loadUpdateSigningKey({})).toThrow(/No update signing key/);
    const bogus =
      "-----BEGIN PRIVATE KEY-----\nc2VjcmV0LWtleS1tYXRlcmlhbA==\n-----END PRIVATE KEY-----";
    expect(() => loadUpdateSigningKey({ SYNARA_UPDATE_SIGNING_PRIVATE_KEY: bogus })).toThrow(
      /^The update signing key is not a PEM private key\.$/,
    );
  });

  it("rejects non-ed25519 keys and a key file inside the repo", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();
    expect(() => loadUpdateSigningKey({ SYNARA_UPDATE_SIGNING_PRIVATE_KEY: rsa })).toThrow(
      /must be ed25519/,
    );
    expect(() =>
      loadUpdateSigningKey({ SYNARA_UPDATE_SIGNING_PRIVATE_KEY_FILE: "scripts/package.json" }),
    ).toThrow(/outside the repository/);
  });

  it("loads the key from a file and checks it against the embedded public key", () => {
    const { pem, publicKey } = testKey();
    const keyFile = join(dir, "update-signing.pem");
    writeFileSync(keyFile, pem);
    expect(
      rawPublicKeyBase64(
        loadUpdateSigningKey({
          SYNARA_UPDATE_SIGNING_PRIVATE_KEY_FILE: keyFile,
          SYNARA_UPDATE_SIGNING_PUBLIC_KEY: publicKey,
        }),
      ),
    ).toBe(publicKey);
    expect(() =>
      loadUpdateSigningKey({
        SYNARA_UPDATE_SIGNING_PRIVATE_KEY: pem,
        SYNARA_UPDATE_SIGNING_PUBLIC_KEY: testKey().publicKey,
      }),
    ).toThrow(/does not match/);
  });
});
