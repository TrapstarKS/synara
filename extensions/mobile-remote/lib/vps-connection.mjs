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
  "ssh",
]);

function validateSsh(input) {
  const names = new Set(["host", "port", "user", "privateKey", "hostKey"]);
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !names.has(key))
  )
    throw new Error("Invalid VPS SSH configuration");
  if (
    typeof input.host !== "string" ||
    input.host.length > 255 ||
    !/^[a-zA-Z0-9.-]+$/.test(input.host)
  )
    throw new Error("VPS SSH host must be an IPv4 address or DNS hostname");
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
    throw new Error("VPS SSH port must be between 1 and 65535");
  if (typeof input.user !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(input.user))
    throw new Error("Invalid VPS SSH user");
  if (typeof input.privateKey !== "string" || Buffer.byteLength(input.privateKey) > 8192)
    throw new Error("VPS SSH private key must be an OpenSSH PEM of at most 8 KiB");
  const pem =
    /^-----BEGIN OPENSSH PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END OPENSSH PRIVATE KEY-----(?:\r?\n)?$/.exec(
      input.privateKey,
    );
  const encoded = pem?.[1].replace(/[\r\n]/g, "");
  const key = encoded ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
  const magic = Buffer.from("openssh-key-v1\0");
  let offset = magic.length;
  const read = () => {
    if (offset + 4 > key.length) throw new Error("Invalid VPS SSH private key");
    const length = key.readUInt32BE(offset);
    offset += 4;
    if (length > key.length - offset) throw new Error("Invalid VPS SSH private key");
    const value = key.subarray(offset, offset + length);
    offset += length;
    return value;
  };
  if (
    !encoded ||
    key.toString("base64") !== encoded ||
    !key.subarray(0, magic.length).equals(magic)
  )
    throw new Error("Invalid VPS SSH private key");
  if (
    read().toString() !== "none" ||
    read().toString() !== "none" ||
    read().length !== 0 ||
    offset + 4 > key.length ||
    key.readUInt32BE(offset) !== 1
  )
    throw new Error("VPS SSH private key must be unencrypted");
  offset += 4;
  read();
  const privatePart = read();
  if (
    offset !== key.length ||
    privatePart.length < 8 ||
    privatePart.readUInt32BE(0) !== privatePart.readUInt32BE(4)
  )
    throw new Error("Invalid VPS SSH private key");
  const hostKey =
    typeof input.hostKey === "string"
      ? /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})$/.exec(input.hostKey)
      : null;
  const hostBytes = hostKey ? Buffer.from(hostKey[1], "base64") : Buffer.alloc(0);
  if (
    !hostKey ||
    hostBytes.toString("base64") !== hostKey[1] ||
    hostBytes.length !== 51 ||
    hostBytes.readUInt32BE(0) !== 11 ||
    hostBytes.subarray(4, 15).toString() !== "ssh-ed25519" ||
    hostBytes.readUInt32BE(15) !== 32
  )
    throw new Error("VPS SSH host key must be a complete ssh-ed25519 public key");
  return {
    host: input.host,
    port: input.port,
    user: input.user,
    privateKey: input.privateKey.replace(/\r\n/g, "\n").trimEnd() + "\n",
    hostKey: input.hostKey,
  };
}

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
  const configuration = {
    version: 1,
    publicOrigin,
    tunnelUrl,
    fingerprint: input.fingerprint,
    auth: input.auth,
    reversePort: input.reversePort,
    ...(input.ssh === undefined ? {} : { ssh: validateSsh(input.ssh) }),
  };
  if (Buffer.byteLength(JSON.stringify(configuration)) > MAX_CONFIG_BYTES)
    throw new Error("VPS configuration is too large");
  return configuration;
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

function prepareDirectory(directory) {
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
}

function writePrivateFile(directory, name, contents) {
  const path = join(directory, name);
  if (existsSync(path)) inspectPrivatePath(path, false);
  const temporary = join(directory, `${name}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, contents);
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
  inspectPrivatePath(path, false);
  return path;
}

export function writeVpsConnection(directory, input) {
  const configuration = validateVpsConnection(input);
  prepareDirectory(directory);
  writePrivateFile(directory, CONFIG_FILE, JSON.stringify(configuration) + "\n");
  return configuration;
}

export function writeVpsSshFiles(directory, configuration) {
  const { ssh } = validateVpsConnection(configuration);
  if (!ssh) throw new Error("VPS SSH configuration is required");
  prepareDirectory(directory);
  const hostname = ssh.port === 22 ? ssh.host : `[${ssh.host}]:${ssh.port}`;
  return {
    privateKey: writePrivateFile(directory, "vps-ssh-key", ssh.privateKey),
    knownHosts: writePrivateFile(directory, "vps-ssh-known-hosts", `${hostname} ${ssh.hostKey}\n`),
  };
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
