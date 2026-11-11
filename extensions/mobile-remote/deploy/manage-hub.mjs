import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const [command, name, portArg] = process.argv.slice(2);
const root = resolve(process.env.SYNARA_HUB_CONFIG_DIR || "/etc/synara-hub");
const domain = process.env.SYNARA_HUB_ORIGIN || "https://synara.traphub.xyz";
const origin = new URL(domain);
if (
  origin.protocol !== "https:" ||
  origin.pathname !== "/" ||
  origin.username ||
  origin.password ||
  origin.search ||
  origin.hash
) {
  throw new Error("SYNARA_HUB_ORIGIN must be an HTTPS origin");
}
if (process.getuid?.() !== 0) throw new Error("Run this operator command as root");
mkdirSync(root, { recursive: true, mode: 0o700 });
const registryPath = join(root, "hosts.json");
const hosts = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, "utf8")) : {};
const writePrivate = (path, value, mode = 0o600) => {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, value, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
};
if (command === "list") {
  console.log(
    JSON.stringify(
      Object.entries(hosts).map(([host, value]) => ({ host, reversePort: value.reversePort })),
      null,
      2,
    ),
  );
  process.exit(0);
}
if (!["add", "revoke", "sync"].includes(command))
  throw new Error("Usage: manage-hub.mjs add NAME PORT | revoke NAME | list | sync");
if (command !== "sync" && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(name || ""))
  throw new Error("Invalid host name");
if (command === "add") {
  if (hosts[name]) throw new Error("Host already exists; revoke it before issuing a new identity");
  const reversePort = Number(portArg);
  if (!Number.isInteger(reversePort) || reversePort < 62000 || reversePort > 62999)
    throw new Error("Use a dedicated loopback port from 62000 to 62999");
  if (Object.values(hosts).some((host) => host.reversePort === reversePort))
    throw new Error("Port already assigned");
  const fingerprint = readFileSync(join(root, "fingerprint"), "utf8").trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(fingerprint))
    throw new Error("Missing verified Chisel fingerprint");
  hosts[name] = {
    version: 1,
    publicOrigin: `https://${name}.${origin.hostname}`,
    tunnelUrl: `${origin.origin}/tunnel`,
    fingerprint,
    auth: `${name}:${randomBytes(32).toString("base64url")}`,
    reversePort,
  };
} else if (command === "revoke") {
  if (!hosts[name]) throw new Error("Unknown host");
  delete hosts[name];
}
const mappings = {};
const authentication = {};
for (const host of Object.values(hosts)) {
  if (!Number.isInteger(host.reversePort) || host.reversePort < 62000 || host.reversePort > 62999)
    throw new Error("Invalid stored port");
  mappings[host.publicOrigin] = `http://127.0.0.1:${host.reversePort}`;
  authentication[host.auth] = [`^R:127\\.0\\.0\\.1:${host.reversePort}$`];
}
writePrivate(registryPath, JSON.stringify(hosts, null, 2) + "\n");
writePrivate("/var/lib/synara-tunnel/users.json", JSON.stringify(authentication) + "\n", 0o640);
execFileSync("chown", ["root:synara-tunnel", "/var/lib/synara-tunnel/users.json"]);
const environment =
  [
    "SYNARA_MOBILE_HUB=1",
    `SYNARA_MOBILE_ORIGIN=${origin.origin}`,
    "SYNARA_MOBILE_HOME=/var/lib/synara-hub/state",
    "SYNARA_MOBILE_PORT=8788",
    "SYNARA_MOBILE_TRUSTED_PROXY_HOPS=1",
    `SYNARA_MOBILE_HUB_PEERS='${JSON.stringify(mappings)}'`,
  ].join("\n") + "\n";
writePrivate(join(root, "hub.env"), environment, 0o640);
execFileSync("chown", ["root:synara-hub", join(root, "hub.env")]);
if (command === "add") {
  const directory = join(root, "connector-configs");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writePrivate(join(directory, `${name}.json`), JSON.stringify(hosts[name], null, 2) + "\n");
  console.log(`Private connector configuration saved to ${join(directory, `${name}.json`)}`);
}
// A restart also closes established tunnels whose credentials were revoked.
execFileSync("systemctl", ["try-restart", "synara-hub.service", "synara-tunnel.service"]);
console.log(
  command === "revoke"
    ? "Host revoked; active gateway connections closed"
    : "Hub configuration applied",
);
