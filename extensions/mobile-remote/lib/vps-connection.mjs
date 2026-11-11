import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assertPrivateWindowsPath, ensurePrivateWindowsPath } from "./windows.mjs";

const CONFIG_FILE = "vps-connection.json";
const MAX_CONFIG_BYTES = 16_384;
const fields = new Set([
  "version",
  "publicOrigin",
  "tunnelUrl",
  "fingerprint",
  "auth",
  "reversePort",
]);

function secureUrl(value, field, originOnly) {
  let url;
  try {
    if (typeof value !== "string" || value.length > 2048) throw new Error();
    url = new URL(value);
  } catch {
    throw new Error(`Invalid VPS ${field}`);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (originOnly && url.pathname !== "/")
  )
    throw new Error(`VPS ${field} must be an HTTPS ${originOnly ? "origin" : "URL"}`);
  return originOnly ? url.origin : url.href;
}

export function validateVpsConnection(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    input.version !== 1 ||
    Object.keys(input).some((key) => !fields.has(key))
  )
    throw new Error("Invalid VPS connection format");
  const publicOrigin = secureUrl(input.publicOrigin, "publicOrigin", true);
  const tunnelUrl = secureUrl(input.tunnelUrl, "tunnelUrl", false);
  if (
    typeof input.fingerprint !== "string" ||
    !/^[A-Za-z0-9+/]{43}=$/.test(input.fingerprint) ||
    Buffer.from(input.fingerprint, "base64").toString("base64") !== input.fingerprint
  )
    throw new Error("VPS fingerprint must be a complete SHA256 base64 fingerprint");
  if (
    typeof input.auth !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{32,256}$/.test(input.auth)
  )
    throw new Error("VPS authentication must contain a host ID and a private token");
  if (!Number.isInteger(input.reversePort) || input.reversePort < 1024 || input.reversePort > 65535)
    throw new Error("VPS reversePort must be between 1024 and 65535");
  return {
    version: 1,
    publicOrigin,
    tunnelUrl,
    fingerprint: input.fingerprint,
    auth: input.auth,
    reversePort: input.reversePort,
  };
}

export function parseVpsConnection(raw) {
  if (Buffer.byteLength(raw, "utf8") > MAX_CONFIG_BYTES)
    throw new Error("VPS configuration is too large");
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error("Invalid VPS connection JSON");
  }
  return validateVpsConnection(input);
}

function inspectPrivatePath(path, directory) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile()))
    throw new Error("VPS configuration requires a private regular file and directory");
  if (process.platform === "win32") assertPrivateWindowsPath(path);
  else if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
    throw new Error("VPS configuration must be private to the current user");
}

export function readVpsConnection(directory) {
  const path = join(directory, CONFIG_FILE);
  if (!existsSync(path)) return null;
  inspectPrivatePath(directory, true);
  inspectPrivatePath(path, false);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (fstatSync(fd).size > MAX_CONFIG_BYTES) throw new Error("VPS configuration is too large");
    return parseVpsConnection(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

export function writeVpsConnection(directory, input) {
  const configuration = validateVpsConnection(input);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (process.platform !== "win32" && stat.uid !== process.getuid())
  )
    throw new Error("VPS configuration requires a directory owned by the current user");
  if (process.platform === "win32") ensurePrivateWindowsPath(directory);
  else chmodSync(directory, 0o700);
  inspectPrivatePath(directory, true);
  const path = join(directory, CONFIG_FILE);
  if (existsSync(path)) inspectPrivatePath(path, false);
  const temporary = join(directory, `${CONFIG_FILE}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(configuration) + "\n");
    } finally {
      closeSync(fd);
    }
    if (process.platform === "win32") ensurePrivateWindowsPath(temporary);
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
  return configuration;
}

export function readVpsImport(source) {
  const fd = source === "-" ? 0 : openSync(source, "r");
  try {
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytes = readSync(fd, buffer, length, buffer.length - length, null);
      if (!bytes) break;
      length += bytes;
    }
    if (length > MAX_CONFIG_BYTES) throw new Error("VPS configuration is too large");
    return parseVpsConnection(buffer.subarray(0, length).toString("utf8"));
  } finally {
    if (source !== "-") closeSync(fd);
  }
}
