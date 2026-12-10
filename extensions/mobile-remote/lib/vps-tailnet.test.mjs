import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { writeVpsConnection } from "./vps-connection.mjs";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import { hash, defaults } from "./store.mjs";
import { adminAddress } from "./admin.mjs";

async function fixture(t, configuredOrigin, peers) {
  const directory = createPrivateFixtureDirectory("synara-vps-tailnet-");
  const canonical = "https://desktop.hub.example.test";
  const statusFile = join(directory, "tailnet.json");
  const callsFile = join(directory, "tailnet-calls.jsonl");
  const fetchesFile = join(directory, "tailnet-fetches.jsonl");
  const hook = join(directory, "tailnet-hook.mjs");
  await writeFile(statusFile, JSON.stringify({ mode: "pending" }));
  await writeFile(
    hook,
    `
import childProcess from "node:child_process";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { readFileSync, appendFileSync } from "node:fs";
const original = childProcess.execFile;
childProcess.execFile = function (command, args, options, callback) {
  if (!String(command).toLowerCase().includes("tailscale")) return original(command, args, options, callback);
  appendFileSync(process.env.TEST_TAILNET_CALLS, JSON.stringify(args) + "\\n");
  const finish = () => {
    const value = JSON.parse(readFileSync(process.env.TEST_TAILNET_STATUS, "utf8"));
    if (value.mode === "pending") return setTimeout(finish, 20);
    if (value.mode === "error") return callback(Object.assign(new Error("offline"), { code: "ECONNREFUSED" }));
    callback(null, JSON.stringify({ BackendState: "Running", Self: { DNSName: value.name, Online: true, UserID: 1 }, User: { 1: { LoginName: "owner@example.test" } }, Peer: value.peers ?? {} }));
  };
  finish();
  return { kill() {} };
};
syncBuiltinESMExports();
// A tailnet computer's companion: confirms the nonce at the requesting origin, like the
// real one, then issues both sessions. Nothing here reaches the network.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (!url.hostname.endsWith(".ts.net") || url.pathname !== "/mobile/api/peer-pair")
    return originalFetch(input, init);
  const body = JSON.parse(init.body);
  const requester = new URL(body.origin);
  const verified = await new Promise((resolve) => {
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port: Number(process.env.SYNARA_MOBILE_PORT),
        path: "/mobile/api/peer-verify",
        method: "POST",
        headers: { Host: requester.host, Origin: requester.origin, "Content-Type": "application/json" },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on("error", () => resolve(0));
    request.end(JSON.stringify({ nonce: body.nonce }));
  });
  appendFileSync(process.env.TEST_TAILNET_FETCHES, JSON.stringify({ url: url.href, origin: body.origin, bridge: body.bridge, verified }) + "\\n");
  return verified === 200
    ? new Response("{}", { status: 200, headers: [["Set-Cookie", "synara-mobile=renewed-phone; Path=/"], ["Set-Cookie", "synara-bridge=renewed-bridge; Path=/mobile/peer"]] })
    : new Response("{}", { status: 403 });
};
const interval = globalThis.setInterval;
globalThis.setInterval = (callback, delay, ...args) => interval(callback, delay === 60000 ? 30 : delay, ...args);
`,
  );
  writeVpsConnection(directory, {
    version: 1,
    publicOrigin: canonical,
    tunnelUrl: "https://hub.example.test/tunnel",
    fingerprint: Buffer.alloc(32, 1).toString("base64"),
    auth: `fixture:${"s".repeat(32)}`,
    reversePort: 62001,
  });
  const token = "existing-phone-token";
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      version: 1,
      devices: [
        {
          id: "old-phone",
          tokenHash: hash(token),
          expiresAt: Date.now() + 86400_000,
          preferences: defaults,
        },
      ],
      outbox: [],
      checkpoint: null,
      ...(peers ? { peers } : {}),
    }),
    { mode: 0o600 },
  );
  const upstream = http.createServer((request, response) => {
    if (request.url.startsWith("/ws/negotiate")) {
      response.writeHead(503).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
  const websocket = new WebSocketServer({ noServer: true });
  upstream.on("upgrade", (request, socket, head) =>
    websocket.handleUpgrade(request, socket, head, (ws) =>
      ws.on("message", (data) => ws.send(data)),
    ),
  );
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const reservation = http.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../server.mjs", import.meta.url))],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
        TEST_TAILNET_STATUS: statusFile,
        TEST_TAILNET_CALLS: callsFile,
        TEST_TAILNET_FETCHES: fetchesFile,
        SYNARA_MOBILE_HOME: directory,
        SYNARA_MOBILE_PORT: String(port),
        SYNARA_MOBILE_HUB: "0",
        SYNARA_MOBILE_HUB_PEERS: "",
        SYNARA_MOBILE_ORIGIN: configuredOrigin ?? canonical,
        SYNARA_MOBILE_CHISEL_PATH: join(directory, "missing-chisel"),
        SYNARA_MOBILE_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  t.after(async () => {
    child.kill("SIGTERM");
    if (child.exitCode === null) await once(child, "exit");
    for (const ws of websocket.clients) ws.terminate();
    websocket.close();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const request = (host, origin = `https://${host}`, extra = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: extra.path ?? "/mobile/api/status",
          method: extra.method ?? "GET",
          headers: {
            Host: host,
            Cookie: `synara-mobile=${token}`,
            ...(origin ? { Origin: origin } : {}),
            ...extra.headers,
          },
        },
        (response) => {
          let raw = "";
          response.on("data", (data) => (raw += data));
          response.on("end", () => resolve({ status: response.statusCode, raw }));
        },
      );
      req.on("error", reject);
      req.setTimeout(2000, () => req.destroy(new Error("Request timeout")));
      req.end(extra.body);
    });
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (child.exitCode !== null) assert.fail(output);
      try {
        if (await check()) return;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`Companion did not reach expected state: ${output}`);
  };
  await waitFor(async () => (await request(new URL(canonical).host)).status === 200);
  const admin = async (path, method = "POST", payload = {}) => {
    const { adminToken } = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: adminAddress(directory),
          path,
          method,
          headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : {},
        },
        (response) => {
          let raw = "";
          response.on("data", (chunk) => (raw += chunk));
          response.on("end", () => resolve({ status: response.statusCode, ...JSON.parse(raw) }));
        },
      );
      req.on("error", reject);
      req.end(method === "GET" ? undefined : JSON.stringify(payload));
    });
  };
  const pairing = () => admin("/pair");
  return {
    directory,
    canonical,
    port,
    token,
    request,
    waitFor,
    pairing,
    admin,
    setTailnet: async (value) => {
      await writeFile(statusFile + ".tmp", JSON.stringify(value));
      await rename(statusFile + ".tmp", statusFile);
    },
    fetches: async () =>
      (await readFile(fetchesFile, "utf8").catch(() => ""))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    calls: async () =>
      (await readFile(callsFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

test(
  "VPS keeps verified direct Tailscale cookies, HTTP and WebSockets without changing Serve",
  { timeout: 15_000 },
  async (t) => {
    const value = await fixture(t, "https://machine.tailnet.ts.net:9443");
    const host = "machine.tailnet.ts.net:9443";
    assert.equal(
      (await value.request(host)).status,
      403,
      "pending local discovery cannot grant an alias",
    );
    assert.equal(
      (await value.request(new URL(value.canonical).host)).status,
      200,
      "VPS starts before Tailscale responds",
    );
    await value.setTailnet({ name: "machine.tailnet.ts.net." });
    await value.waitFor(async () => (await value.request(host)).status === 200);
    assert.equal(JSON.parse((await value.request(host)).raw).paired, true);
    assert.equal((await value.request(host, `https://${host}`, { path: "/private" })).status, 200);
    assert.equal(
      (
        await value.request(host, `https://${host}`, {
          path: "/mobile/api/preferences",
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(defaults),
        })
      ).status,
      200,
    );
    assert.equal((await value.request(host, value.canonical)).status, 403);
    assert.equal(
      (await value.request(new URL(value.canonical).host, `https://${host}`)).status,
      403,
    );
    assert.equal(
      (
        await value.request(
          "attacker.tailnet.ts.net:9443",
          "https://attacker.tailnet.ts.net:9443",
          { headers: { "X-Forwarded-Host": host, "Tailscale-User-Login": "owner@example.test" } },
        )
      ).status,
      403,
    );
    assert.equal(
      (await value.request("machine.tailnet.ts.net:8443")).status,
      403,
      "the explicit port is authoritative",
    );
    assert.equal(
      new URL((await value.pairing()).url).origin,
      value.canonical,
      "new hub pairing keeps the canonical VPS origin",
    );
    const ws = new WebSocket(`ws://127.0.0.1:${value.port}/ws`, {
      headers: { Host: host, Origin: `https://${host}`, Cookie: `synara-mobile=${value.token}` },
    });
    await once(ws, "open");
    const reply = once(ws, "message");
    ws.send("direct tailnet");
    assert.equal(String((await reply)[0]), "direct tailnet");
    ws.close();
    await once(ws, "close");
    await value.setTailnet({ mode: "error" });
    await value.waitFor(async () => (await value.request(host)).status === 403);
    assert.equal((await value.request(new URL(value.canonical).host)).status, 200);
    assert.ok(
      (await value.calls()).every((args) => JSON.stringify(args) === '["status","--json"]'),
    );
  },
);

test(
  "VPS derives the default alias only from the current machine, never a configured foreign hostname",
  { timeout: 15_000 },
  async (t) => {
    const value = await fixture(t, "https://somebody-else.tailnet.ts.net:9443");
    await value.setTailnet({ name: "machine.tailnet.ts.net" });
    await value.waitFor(
      async () => (await value.request("machine.tailnet.ts.net:8443")).status === 200,
    );
    assert.equal((await value.request("somebody-else.tailnet.ts.net:9443")).status, 403);
    await value.setTailnet({ name: "replacement.tailnet.ts.net" });
    await value.waitFor(
      async () => (await value.request("replacement.tailnet.ts.net:8443")).status === 200,
    );
    assert.equal((await value.request("machine.tailnet.ts.net:8443")).status, 403);
    await value.setTailnet({ name: "attacker.example.test" });
    await value.waitFor(
      async () => (await value.request("replacement.tailnet.ts.net:8443")).status === 403,
    );
    assert.equal((await value.request(new URL(value.canonical).host)).status, 200);
  },
);

test("owner opts a computer into the hub bridge only with a configured hub", async (t) => {
  const peer = {
    id: "studio",
    name: "Studio",
    origin: "https://studio.tailnet.example.test",
    bridgeToken: "b".repeat(43),
  };
  const value = await fixture(t, undefined, [peer]);
  const listed = async () => (await value.admin("/peers", "GET")).peers[0].hubBridge;
  const saved = async () =>
    JSON.parse(await readFile(join(value.directory, "state.json"), "utf8")).peers[0].hubBridge;
  assert.equal((await value.admin("/peers", "GET")).hubBridgeAvailable, true);
  assert.equal(await listed(), false, "off by default");
  assert.equal(
    (await value.admin("/peers/hub-bridge", "POST", { id: "studio", enabled: "yes" })).status,
    400,
  );
  assert.equal(
    (await value.admin("/peers/hub-bridge", "POST", { id: "nope", enabled: true })).status,
    404,
  );
  const enabled = await value.admin("/peers/hub-bridge", "POST", { id: "studio", enabled: true });
  assert.deepEqual(enabled, { status: 200, id: "studio", hubBridge: true });
  assert.equal(await listed(), true);
  assert.deepEqual(await saved(), {
    enabled: true,
    hubOrigin: "https://hub.example.test",
    computerOrigin: peer.origin,
  });
  await value.admin("/peers/hub-bridge", "POST", { id: "studio", enabled: false });
  assert.equal(await listed(), false);
  assert.equal(await saved(), undefined, "turning it off removes the record");
});

test("the owner sees which computers were paired before the bridge credential", async (t) => {
  const peers = [
    { id: "legacy", name: "PC", origin: "https://legacy.example.test", token: "t".repeat(43) },
    {
      id: "current",
      name: "Studio",
      origin: "https://studio.example.test",
      token: "u".repeat(43),
      bridgeToken: "b".repeat(43),
      expiresAt: 4_102_444_800_000,
    },
  ];
  const value = await fixture(t, undefined, peers);
  const listed = (await value.admin("/peers", "GET")).peers;
  assert.deepEqual(
    listed.map(({ id, bridge, expiresAt }) => ({ id, bridge, expiresAt })),
    [
      { id: "legacy", bridge: false, expiresAt: null },
      { id: "current", bridge: true, expiresAt: 4_102_444_800_000 },
    ],
  );
  assert.ok(!JSON.stringify(listed).includes("b".repeat(43)), "the credential never leaves");
});

test(
  "a VPS computer renews a legacy tailnet peer from its own MagicDNS name only",
  { timeout: 15_000 },
  async (t) => {
    const legacy = {
      id: "legacy",
      name: "PC-4060",
      origin: "https://pc-4060.tailnet.ts.net:8443",
      token: "t".repeat(43),
    };
    const elsewhere = {
      id: "elsewhere",
      name: "Elsewhere",
      origin: "https://elsewhere.example.test",
      token: "u".repeat(43),
    };
    const value = await fixture(t, undefined, [legacy, elsewhere]);
    await value.setTailnet({
      name: "machine.tailnet.ts.net",
      peers: {
        pc: {
          DNSName: "pc-4060.tailnet.ts.net.",
          HostName: "PC-4060",
          Online: true,
          UserID: 1,
          OS: "windows",
        },
        stranger: {
          DNSName: "stranger.tailnet.ts.net.",
          HostName: "Stranger",
          Online: true,
          UserID: 1,
          OS: "macOS",
        },
      },
    });
    await value.waitFor(
      async () => (await value.request("machine.tailnet.ts.net:8443")).status === 200,
    );
    const refused = await value.admin("/peers/renew", "POST", { id: "elsewhere" });
    assert.equal(refused.status, 409, "a non-tailnet origin still needs an owner code");
    const renewed = await value.admin("/peers/renew", "POST", { id: "legacy" });
    assert.deepEqual(renewed, { status: 202, pending: true });
    await value.waitFor(async () =>
      (await value.admin("/peers", "GET")).peers.some(
        (peer) => peer.id === "legacy" && peer.bridge,
      ),
    );
    const fetches = await value.fetches();
    assert.deepEqual(fetches, [
      {
        url: "https://pc-4060.tailnet.ts.net:8443/mobile/api/peer-pair",
        origin: "https://machine.tailnet.ts.net:8443",
        bridge: true,
        verified: 200,
      },
    ]);
    const saved = JSON.parse(await readFile(join(value.directory, "state.json"), "utf8"));
    const peer = saved.peers.find((entry) => entry.id === "legacy");
    assert.equal(peer.renew, undefined);
    assert.equal(saved.peers.length, 2, "an unknown tailnet computer is never paired");
  },
);
