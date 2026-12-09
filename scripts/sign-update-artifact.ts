// Signs a Windows update installer for unsigned builds (D-108): writes
// `<installer>.sig`, the base64 ed25519 signature that
// verifyWindowsUpdateEd25519Signature (apps/desktop/src/electronUpdaterSecurity.ts)
// checks against the public key embedded at build time. Usage:
//   node scripts/sign-update-artifact.ts <installer> <flavor>
// The PKCS#8 PEM private key comes from SYNARA_UPDATE_SIGNING_PRIVATE_KEY or from
// the file named by SYNARA_UPDATE_SIGNING_PRIVATE_KEY_FILE (outside this repo).
// The key is never printed.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Must match buildUpdateSignaturePayload in electronUpdaterSecurity.ts; the test pins them together. */
export function buildUpdateSignaturePayload(flavor: string, sha512Hex: string): Buffer {
  return Buffer.from(
    `synara-windows-update-ed25519-v1\n${flavor}\n${sha512Hex.toLowerCase()}`,
    "utf8",
  );
}

export function loadUpdateSigningKey(env: NodeJS.ProcessEnv = process.env): KeyObject {
  const keyFile = env.SYNARA_UPDATE_SIGNING_PRIVATE_KEY_FILE?.trim();
  let pem = env.SYNARA_UPDATE_SIGNING_PRIVATE_KEY?.trim();
  if (!pem && keyFile) {
    const keyPath = resolve(keyFile);
    const fromRepo = relative(REPO_ROOT, keyPath);
    if (!fromRepo.startsWith("..") && !isAbsolute(fromRepo)) {
      throw new Error("SYNARA_UPDATE_SIGNING_PRIVATE_KEY_FILE must point outside the repository.");
    }
    pem = readFileSync(keyPath, "utf8");
  }
  if (!pem) {
    throw new Error(
      "No update signing key: set SYNARA_UPDATE_SIGNING_PRIVATE_KEY or SYNARA_UPDATE_SIGNING_PRIVATE_KEY_FILE.",
    );
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    // Never echo the parse error: it may quote key material.
    throw new Error("The update signing key is not a PEM private key.");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("The update signing key must be ed25519.");
  }
  // Catch a key/build mismatch before publishing an update no client can verify.
  const expected = env.SYNARA_UPDATE_SIGNING_PUBLIC_KEY?.trim();
  if (expected && rawPublicKeyBase64(key) !== expected) {
    throw new Error("The update signing key does not match SYNARA_UPDATE_SIGNING_PUBLIC_KEY.");
  }
  return key;
}

/** Base64 raw 32-byte public key, the format SYNARA_UPDATE_SIGNING_PUBLIC_KEY embeds. */
export function rawPublicKeyBase64(privateKey: KeyObject): string {
  const x = createPublicKey(privateKey).export({ format: "jwk" }).x;
  return Buffer.from(x ?? "", "base64url").toString("base64");
}

export function signUpdateArtifact(installerPath: string, flavor: string, key: KeyObject): string {
  const sha512Hex = createHash("sha512").update(readFileSync(installerPath)).digest("hex");
  const signaturePath = `${installerPath}.sig`;
  writeFileSync(
    signaturePath,
    `${sign(null, buildUpdateSignaturePayload(flavor, sha512Hex), key).toString("base64")}\n`,
  );
  return signaturePath;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [installer, flavor] = process.argv.slice(2);
  if (!installer || !flavor) {
    console.error("usage: sign-update-artifact.ts <installer> <flavor>");
    process.exit(2);
  }
  try {
    console.log(`Signed ${signUpdateArtifact(installer, flavor, loadUpdateSigningKey())}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
