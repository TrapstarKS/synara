import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, readSync } from "node:fs";
import { adminAddress, mobileDirectory } from "./lib/admin.mjs";
import { assertPrivateWindowsPath } from "./lib/windows.mjs";
import { readVpsConnection, readVpsImport, writeVpsConnection } from "./lib/vps-connection.mjs";
const [command, id, providedExtra] = process.argv.slice(2);
let extra = providedExtra;
const directory = mobileDirectory(process.env, homedir());
if (command === "peer-add" && extra === "-") {
  try {
    const input = Buffer.alloc(4097);
    let length = 0;
    while (length < input.length) {
      const bytes = readSync(0, input, length, input.length - length, null);
      if (!bytes) break;
      length += bytes;
    }
    if (length > 4096) throw new Error();
    extra = input.subarray(0, length).toString("utf8").trim();
    if (!/^https:\/\/\S+$/.test(extra)) throw new Error();
  } catch {
    console.error("Invalid private pairing link on stdin");
    process.exit(1);
  }
}
if (command === "vps-import" || command === "vps-connect" || command === "vps-status") {
  try {
    if (extra || (command !== "vps-status" && !id) || (command === "vps-status" && id))
      throw new Error("Usage: node cli.mjs vps-import <configuration.json|-> | vps-status");
    if (command === "vps-status") {
      const configuration = readVpsConnection(directory);
      console.log(
        JSON.stringify(
          configuration
            ? {
                configured: true,
                publicOrigin: configuration.publicOrigin,
                hubOrigin: new URL(configuration.tunnelUrl).origin,
                reversePort: configuration.reversePort,
              }
            : { configured: false },
          null,
          2,
        ),
      );
    } else {
      const configuration = writeVpsConnection(directory, readVpsImport(id));
      console.log(
        `VPS connection saved for ${configuration.publicOrigin}. Restart Synara to connect.`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
const routes = {
  pair: ["POST", "/pair", {}],
  devices: ["GET", "/devices"],
  revoke: ["POST", "/revoke", { id }],
  // "May update this machine" for a computer's bridge session (see `devices`).
  peers: id
    ? [
        "POST",
        `/maintenance-grant/${id === "grant-maintenance" ? "grant" : "revoke"}`,
        { id: extra },
      ]
    : ["GET", "/peers"],
  "peer-add": ["POST", "/peers", { name: id, link: extra }],
  "peer-remove": ["POST", "/peers/remove", { id }],
  "peer-rename": ["POST", "/peers/rename", { id, name: extra }],
  "device-rename": ["POST", "/devices/rename", { id, name: extra }],
  "peer-renew": ["POST", "/peers/renew", { id }],
  // Reach a computer through this computer's hub when its tailnet fails (DEV-35).
  "peer-hub-bridge": ["POST", "/peers/hub-bridge", { id, enabled: extra === "on" }],
  "peer-requests": id ? ["POST", `/peer-requests/${id}`, { id: extra }] : ["GET", "/peer-requests"],
};
if (
  !routes[command] ||
  (["revoke", "peer-remove", "peer-renew"].includes(command) && !id) ||
  (["peer-add", "peer-rename", "device-rename"].includes(command) && (!id || !extra)) ||
  (command === "peer-hub-bridge" && (!id || !["on", "off"].includes(extra))) ||
  (command === "peer-requests" && id && (!["accept", "decline"].includes(id) || !extra)) ||
  (command === "peers" &&
    id &&
    (!["grant-maintenance", "revoke-maintenance"].includes(id) || !extra))
) {
  console.error(
    "Usage: node cli.mjs pair | devices | revoke <device-id> | peers [grant-maintenance|revoke-maintenance <device-id>] | peer-add <name> <pairing-link> | peer-remove <peer-id> | peer-renew <peer-id> | peer-hub-bridge <peer-id> on|off | peer-rename <peer-id> <name> | device-rename <device-id> <name> | peer-requests [accept|decline <request-id>] | vps-import <configuration.json|-> | vps-status",
  );
  process.exit(1);
}
const [method, path, payload] = routes[command];
let adminToken;
if (process.platform === "win32") {
  assertPrivateWindowsPath(directory);
  const path = join(directory, "state.json");
  assertPrivateWindowsPath(path);
  adminToken = JSON.parse(readFileSync(path, "utf8")).adminToken;
  if (!adminToken) throw new Error("Start the mobile companion before pairing");
}
const request = http.request(
  {
    socketPath: adminAddress(directory),
    path,
    method,
    headers: {
      "Content-Type": "application/json",
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
  },
  (response) => {
    let raw = "";
    response.on("data", (chunk) => (raw += chunk));
    response.on("end", () => {
      if (response.statusCode !== 200) {
        console.error(raw);
        process.exitCode = 1;
        return;
      }
      const data = JSON.parse(raw);
      console.log(command === "pair" ? data.url : JSON.stringify(data, null, 2));
    });
  },
);
request.on("error", (error) => {
  console.error(`Mobile service unavailable: ${error.message}`);
  process.exitCode = 1;
});
request.setTimeout(15_000, () => request.destroy(new Error("Timed out")));
request.end(payload && JSON.stringify(payload));
