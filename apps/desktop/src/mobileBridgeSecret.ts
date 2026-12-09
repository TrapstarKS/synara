import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Path from "node:path";
import {
  isOwnerPrivateWindowsRuntimeAcl,
  protectWindowsRuntimeDirectory,
  readWindowsRuntimeAcl,
  type WindowsRuntimeAclSnapshot,
} from "@synara/shared/windowsRuntimeAcl";

export interface MobileBridgeSecretFile {
  readonly path: string;
  readonly dispose: () => void;
}

export interface MobileBridgeSecretFileOptions {
  readonly platform?: NodeJS.Platform;
  readonly protectDirectory?: (directory: string) => Promise<void>;
  readonly readAcl?: (path: string) => Promise<WindowsRuntimeAclSnapshot>;
}

/**
 * Writes a fresh per-launch secret for the local mobile bridge into an owner-private
 * file. Child processes receive only the path: an inherited environment leaks to every
 * grandchild, a private file does not.
 */
export async function createMobileBridgeSecretFile(
  directory: string,
  options: MobileBridgeSecretFileOptions = {},
): Promise<MobileBridgeSecretFile> {
  const platform = options.platform ?? process.platform;
  await FS.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await FS.promises.lstat(directory);
  if (!stat.isDirectory()) {
    throw new Error("Mobile bridge secret directory is not a directory");
  }
  if (platform === "win32") {
    // Narrow the directory before the secret exists; the file inherits its DACL.
    await (options.protectDirectory ?? protectWindowsRuntimeDirectory)(directory);
    const acl = await (options.readAcl ?? readWindowsRuntimeAcl)(directory);
    if (!isOwnerPrivateWindowsRuntimeAcl(acl)) {
      throw new Error("Mobile bridge secret directory is not private");
    }
  } else {
    if (process.getuid && stat.uid !== process.getuid()) {
      throw new Error("Mobile bridge secret directory belongs to another user");
    }
    await FS.promises.chmod(directory, 0o700);
  }
  const path = Path.join(directory, "secret");
  await FS.promises.rm(path, { force: true });
  await FS.promises.writeFile(path, `${Crypto.randomBytes(32).toString("base64url")}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return { path, dispose: () => FS.rmSync(path, { force: true }) };
}
